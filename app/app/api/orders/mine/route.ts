import { NextResponse } from "next/server";
import { paymentCredentialOf } from "@lucid-evolution/lucid";
import { registry } from "../../../lib/registry";
import { readOrderBook } from "../../../lib/orderbook";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * One wallet's orders, as both sides of a trade.
 *
 * Query: ?address=addr_test1...
 *
 * Read from the chain like the public book, then narrowed to this wallet.
 * A settled order has no datum left to name its participants, so it is
 * matched by the transactions this wallet paid for instead — which is how
 * a buyer's history survives the UTxO being spent.
 *
 * `merchantAddress` is included because the buyer needs it to build
 * `ConfirmAndRelease`: the datum names the merchant by key hash only.
 * Handing it over is safe — the validator checks the payout against that
 * key hash, so a wrong address fails validation rather than misdirecting
 * the escrow.
 */
export async function GET(req: Request) {
  const address = new URL(req.url).searchParams.get("address");
  if (!address)
    return NextResponse.json({ error: "address required" }, { status: 400 });

  let pkh: string;
  try {
    pkh = paymentCredentialOf(address).hash;
  } catch {
    return NextResponse.json({ error: "not a usable address" }, { status: 400 });
  }

  try {
    const orders = await readOrderBook();
    const nudges = new Map(
      (await registry.all()).map((m) => [
        m.orderId,
        { merchantPaid: m.merchantPaid ?? null, payeeName: m.payeeName ?? null },
      ]),
    );

    // Match on the key hashes the history resolved, not only the datum's.
    //
    // A settled order has no datum left, so `user` and `merchant` are empty
    // on it — and matching only those lost a wallet's whole completed
    // history, which is exactly what reading the chain was meant to fix.
    // `userPkhFromPlace` and `merchantPkhFromAccept` come from who paid for
    // each party's own transaction and survive the UTxO being spent.
    const mine = orders.filter(
      (o) => o.userPkhFromPlace === pkh || o.merchantPkhFromAccept === pkh,
    );

    return NextResponse.json({
      orders: mine.map((o) => {
        const extra = nudges.get(o.orderId);
        return {
          ...o,
          kind: o.settled ? ("settled" as const) : ("active" as const),
          payeeName: extra?.payeeName ?? null,
          merchantPaid: extra?.merchantPaid ?? null,
          placeTxHash: o.txs.place ?? null,
          acceptTxHash: o.txs.accept ?? null,
          buyerConfirmedTxHash: o.txs.confirmRelease ?? null,
          completeTxHash: o.txs.complete ?? o.txs.confirmRelease ?? null,
          buyerConfirmed: o.txs.confirmRelease ? 1 : null,
        };
      }),
    });
  } catch (e) {
    return NextResponse.json(
      { error: String(e instanceof Error ? e.message : e) },
      { status: 503 },
    );
  }
}
