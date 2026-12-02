import { NextResponse } from "next/server";
import { readOrderBook } from "../../../lib/orderbook";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Everything this merchant has settled, for their earnings tally.
 *
 * Query: ?pkh=<merchant payment key hash hex>
 *
 * Read from the chain. This used to merge live UTxOs with registry entries,
 * which meant a merchant's earnings depended on a blob store remembering
 * them — and a clobbered write made completed orders vanish from the tally.
 * A settled order has no datum left to name its merchant, so it is matched
 * by the address that paid for its accept.
 */
export async function GET(req: Request) {
  const pkh = new URL(req.url).searchParams.get("pkh");
  if (!pkh)
    return NextResponse.json({ error: "pkh required" }, { status: 400 });

  try {
    const orders = await readOrderBook();
    // Live orders name their merchant in the datum; settled ones have no
    // datum left, so the accept transaction's payer identifies them.
    const all = orders.filter((o) => o.merchantPkhFromAccept === pkh);

    return NextResponse.json({
      orders: all.map((o) => ({
        orderId: o.orderId,
        status: o.status,
        outcome: o.outcome,
        fiatAmount: o.fiatAmount,
        fiatCurrency: o.fiatCurrency,
        usdcAmount: o.usdcAmount,
        placeTxHash: o.txs.place ?? null,
        acceptTxHash: o.txs.accept ?? null,
        buyerConfirmedTxHash: o.txs.confirmRelease ?? null,
        completeTxHash: o.txs.complete ?? o.txs.confirmRelease ?? null,
      })),
    });
  } catch (e) {
    return NextResponse.json(
      { error: String(e instanceof Error ? e.message : e) },
      { status: 503 },
    );
  }
}
