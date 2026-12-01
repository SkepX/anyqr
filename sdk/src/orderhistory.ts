/**
 * Reassembling a trade from its transactions.
 *
 * An order's history used to live in an off-chain store: a sequence of
 * writes recording "the accept tx was this hash, the merchant's address was
 * that". That made the store the source of truth, so a lost or clobbered
 * write meant a lost order.
 *
 * It does not need to be. Every anyqr transaction carries a CIP-20 tag
 * naming its step and its order, so a trade's history is derivable from the
 * chain alone — which is what the architecture always claimed. This module
 * is that derivation, kept pure so it can be tested without a chain.
 */
import type { FlowStep } from "./tag.js";

/** One tagged transaction, reduced to what the reconstruction needs. */
export interface OrderEvent {
  txHash: string;
  step: FlowStep | null;
  /** Unix seconds, as the chain reports block times. */
  blockTime: number;
  /** Addresses that funded it. */
  payers: string[];
}

/** The transaction hash of each step a trade reached. */
export interface OrderTxs {
  place?: string;
  accept?: string;
  setAddr?: string;
  markPaid?: string;
  confirmRelease?: string;
  complete?: string;
  cancel?: string;
  refund?: string;
  dispute?: string;
  resolve?: string;
  /** A dispute nobody resolved, refunded to the buyer after 48 hours. */
  timeoutRefund?: string;
}

export type OrderOutcome =
  | "released"
  | "completed"
  | "cancelled"
  | "refunded"
  | "resolved"
  /** Distinct from "refunded": that is a no-show merchant, this is a
   *  dispute that ran out of time. They end the same way for the buyer
   *  and mean very different things about the trade. */
  | "timed-out";

export interface OrderHistory {
  txs: OrderTxs;
  /** How the order ended, or null while it is still live. */
  outcome: OrderOutcome | null;
  /** Milliseconds, from the place transaction's block time. */
  placedAt: number | null;
  /** The merchant's address, when an accept identifies it. */
  merchantAddress: string | null;
  /**
   * The buyer's address, from whoever paid the place transaction.
   *
   * Needed for the same reason as the merchant's: the datum names both
   * parties by payment key hash, and paying an address rebuilt from a hash
   * produces an enterprise address the recipient's wallet does not track.
   */
  userAddress: string | null;
}

const STEP_TO_KEY: Record<FlowStep, keyof OrderTxs | null> = {
  place: "place",
  accept: "accept",
  "set-addr": "setAddr",
  "mark-paid": "markPaid",
  "confirm-release": "confirmRelease",
  complete: "complete",
  cancel: "cancel",
  refund: "refund",
  dispute: "dispute",
  resolve: "resolve",
  "timeout-refund": "timeoutRefund",
  // Neither an identity anchor nor a rate quote belongs to an order.
  identity: null,
  quote: null,
};

/**
 * Which terminal step ended an order.
 *
 * Ordered by how the escrow actually left the script, not by preference:
 * `confirm-release` and `complete` are both payouts to the merchant and
 * only one can have happened, but a release that was retried after a
 * dispute could leave both a dispute and a resolve, and the resolve is what
 * ended it.
 */
function outcomeOf(txs: OrderTxs): OrderOutcome | null {
  if (txs.resolve) return "resolved";
  if (txs.timeoutRefund) return "timed-out";
  if (txs.confirmRelease) return "released";
  if (txs.complete) return "completed";
  if (txs.refund) return "refunded";
  if (txs.cancel) return "cancelled";
  return null;
}

/**
 * Reconstruct one order's history from its transactions.
 *
 * `merchantPkh` lets the merchant's address be recovered: whoever paid for
 * the accept IS the merchant, so the address the datum does not carry is
 * derivable from who signed. Pass null to skip it.
 *
 * `settled` is the caller's: it is true when the order holds no UTxO, which
 * only the chain's current state can say.
 */
export function reconstructOrder(
  events: readonly OrderEvent[],
  opts: {
    merchantPkh?: string | null;
    userPkh?: string | null;
    settled: boolean;
    pkhOf: (address: string) => string | null;
  },
): OrderHistory {
  // Oldest first, so the first occurrence of a step is the one that landed.
  const ordered = [...events].sort((a, b) => a.blockTime - b.blockTime);

  const txs: OrderTxs = {};
  for (const e of ordered) {
    const key = e.step ? STEP_TO_KEY[e.step] : null;
    // First occurrence wins. A step resubmitted after a failed attempt
    // would otherwise overwrite the hash that actually took effect.
    if (key && !txs[key]) txs[key] = e.txHash;
  }

  const place = ordered.find((e) => e.step === "place");
  const accept = ordered.find((e) => e.step === "accept");

  const payerMatching = (
    event: OrderEvent | undefined,
    pkh: string | null | undefined,
  ): string | null => {
    if (!event) return null;
    if (pkh) return event.payers.find((a) => opts.pkhOf(a) === pkh) ?? null;
    // With no key hash to match, one payer is unambiguous and several are
    // not — guessing could point a payout at the wrong wallet.
    return event.payers.length === 1 ? event.payers[0] : null;
  };

  return {
    txs,
    outcome: opts.settled ? outcomeOf(txs) : null,
    placedAt: place ? place.blockTime * 1000 : null,
    merchantAddress: payerMatching(accept, opts.merchantPkh),
    userAddress: payerMatching(place, opts.userPkh),
  };
}

/** Group a tagged history by order id. Events with no order are dropped. */
export function groupByOrder<T extends { orderId: string | null }>(
  events: readonly T[],
): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const e of events) {
    if (!e.orderId) continue;
    const list = out.get(e.orderId) ?? [];
    list.push(e);
    out.set(e.orderId, list);
  }
  return out;
}
