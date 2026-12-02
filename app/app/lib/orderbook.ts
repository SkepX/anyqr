import "server-only";
import {
  groupByOrder,
  reconstructOrder,
  type OrderOutcome,
  type OrderTxs,
} from "@qrpay/sdk";
import type { WireOrder } from "./wire";
import { Data } from "@lucid-evolution/lucid";
import { OrderDatum } from "@qrpay/sdk";
import { datumLeftAt, pkhOf, taggedTxs, type TaggedTx } from "./chain";
import { readOnly, serverConfig, toWireOrder } from "./server";

/**
 * The order book, read from the chain.
 *
 * The architecture always said the book was "the escrow's open UTxO set:
 * merchants read it and self-select, no backend". It was not. A public blob
 * store held the shop's address, the merchant's address and every
 * transaction hash, and the app treated that store as the source of truth —
 * so an order's history was whatever a sequence of lambda writes had left
 * behind, and a lost write meant a lost order.
 *
 * Everything here comes from two places that cannot disagree with the
 * chain, because they are the chain:
 *
 *   - the UTxOs at the escrow address, whose datums carry the order;
 *   - the tagged transaction history at that address, which says which step
 *     each transaction was and which order it belonged to.
 *
 * The CIP-20 tag is what makes the second half possible. Before it, a
 * script spend was an opaque state transition; now every transaction names
 * its own step and order, so a trade's history reassembles itself.
 *
 * WHAT IS STILL OFF CHAIN, and why it is allowed to be:
 *
 *   `merchantPaid` — a merchant saying "I have sent the cash" BEFORE any
 *   transaction exists. There is no on-chain equivalent by definition; it
 *   is a nudge that moves the buyer's screen along a few seconds early. If
 *   it is lost, the flow still completes on chain exactly as it would have.
 *
 *   `payeeName` — cosmetic, and belongs inside the encrypted payload beside
 *   the address rather than in a shared store.
 *
 * Neither is a source of truth, which is the distinction that matters.
 */

export type { OrderTxs, OrderOutcome } from "@qrpay/sdk";

export interface ChainOrder extends WireOrder {
  /** Transaction hash per step, from the tagged history. */
  txs: OrderTxs;
  /** The merchant's bech32 address, recovered from who paid the accept. */
  merchantAddress: string | null;
  /** The buyer's bech32 address, recovered from who paid the place. */
  userAddress: string | null;
  /** Block time of the place transaction, in ms. */
  placedAt: number | null;
  /** True when the order holds no UTxO: settled, cancelled or refunded. */
  settled: boolean;
  /** How it ended, when it has. */
  outcome: OrderOutcome | null;
  /**
   * The merchant's key hash, from whoever paid the accept.
   *
   * A settled order has no datum left, so `merchant` is null on it — but
   * the accept transaction still records who took it. This is how a
   * merchant's completed orders stay attributable to them.
   */
  merchantPkhFromAccept: string | null;
  /**
   * The buyer's key hash, from whoever paid the place transaction.
   *
   * Same reason as the merchant's: a settled order has no datum, so `user`
   * is empty on it. Without this a buyer's completed orders are
   * unattributable and their history disappears — which is the failure the
   * off-chain registry used to paper over.
   */
  userPkhFromPlace: string | null;
}

/**
 * Read the book.
 *
 * `max` bounds the history walk. Live orders always come from the UTxO set
 * and are never truncated by it; the bound only limits how far back settled
 * orders are reconstructed.
 */
export async function readOrderBook(max = 300): Promise<ChainOrder[]> {
  const scriptAddress = serverConfig().scriptAddress;
  const client = await readOnly();

  const [live, tagged] = await Promise.all([
    client.listOrders(),
    taggedTxs(scriptAddress, max),
  ]);
  const history = groupByOrder(tagged);

  // The reconstruction itself lives in the SDK, tested without a chain: it
  // decides what a trade's history looks like, including which address a
  // payout can be built against.
  const build = (
    wire: WireOrder,
    events: TaggedTx[],
    settled: boolean,
  ): ChainOrder => {
    const h = reconstructOrder(events, {
      merchantPkh: wire.merchant,
      userPkh: wire.user || null,
      settled,
      pkhOf,
    });
    // On a settled order the datum is gone, so there is no key hash to
    // match the accept's payers against. Fall back to the sole payer of
    // the accept, which reconstructOrder resolves when it is unambiguous.
    // On a settled order there is no datum to match payers against, so
    // fall back to the sole payer of the relevant transaction, which
    // reconstructOrder resolves when it is unambiguous.
    const loose = reconstructOrder(events, {
      merchantPkh: null,
      userPkh: null,
      settled,
      pkhOf,
    });
    const merchantAddress = h.merchantAddress ?? loose.merchantAddress;
    const userAddress = h.userAddress ?? loose.userAddress;
    return {
      ...wire,
      ...h,
      merchantAddress,
      userAddress,
      merchantPkhFromAccept: merchantAddress
        ? pkhOf(merchantAddress)
        : wire.merchant,
      userPkhFromPlace: userAddress ? pkhOf(userAddress) : wire.user || null,
      settled,
    };
  };

  const orders: ChainOrder[] = [];
  const liveIds = new Set<string>();

  if (live.isOk()) {
    for (const o of live.value) {
      const wire = toWireOrder(o);
      liveIds.add(wire.orderId);
      orders.push(build(wire, history.get(wire.orderId) ?? [], false));
    }
  }

  // Orders whose UTxO is gone: reconstruct what we can from the history
  // alone. The current datum is gone, so the amounts come from the place
  // transaction's own record of itself — the datum it left at the escrow,
  // which never changes. Until this read it, every settled order showed
  // ₹0: the merchant's routed and earned totals dropped to $0.00 as each
  // trade completed, and the buyer's history lost the amounts.
  const settledIds = [...history.keys()].filter((id) => !liveIds.has(id));
  const placed = new Map(
    await Promise.all(
      settledIds.map(async (orderId) => {
        const place = history.get(orderId)!.find((e) => e.step === "place");
        const cbor = place ? await datumLeftAt(place.txHash, scriptAddress) : null;
        try {
          return [orderId, cbor ? Data.from(cbor, OrderDatum) : null] as const;
        } catch (e) {
          console.warn(`[orderbook] place datum of ${orderId.slice(0, 8)} unreadable:`, String(e).slice(0, 160));
          return [orderId, null] as const;
        }
      }),
    ),
  );
  for (const orderId of settledIds) {
    const events = history.get(orderId)!;
    const d = placed.get(orderId) ?? null;
    const skeleton: WireOrder = {
      orderId,
      txHash: events[0]?.txHash ?? "",
      outputIndex: 0,
      user: d?.user ?? "",
      merchant: null,
      merchantPubkey: "",
      usdcAmount: d ? d.usdc_amount.toString() : "0",
      fiatCurrency: d ? Buffer.from(d.fiat_currency, "hex").toString("utf8") : "",
      fiatAmount: d ? d.fiat_amount.toString() : "0",
      encryptedPaymentAddr: "",
      status: "Settled",
      acceptDeadline: 0,
      completeDeadline: 0,
      disputeDeadline: 0,
      // A settled order's datum is gone; nothing remains to resolve.
      resolvers: [],
      resolverThreshold: 0,
      resolveDeadline: 0,
      stablecoin: d ? { policyId: d.usdc_policy, assetName: d.usdc_name } : { policyId: "", assetName: "" },
      feeBps: d ? Number(d.fee_bps) : undefined,
    };
    orders.push(build(skeleton, events, true));
  }

  // Newest first, with orders that have no place time last rather than
  // sorted to the front by a zero.
  return orders.sort((a, b) => (b.placedAt ?? 0) - (a.placedAt ?? 0));
}
