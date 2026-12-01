/**
 * Reassembling a trade from the chain.
 *
 * This replaces an off-chain store that was the source of truth, so the
 * tests worth having are the ones about ambiguity: a retried step, several
 * payers on an accept, an order that ended two different ways. Getting
 * those wrong points a payout at the wrong wallet or reports the wrong
 * outcome.
 */
import { describe, expect, it } from "vitest";
import {
  groupByOrder,
  reconstructOrder,
  type OrderEvent,
} from "../orderhistory.js";

const MERCHANT = "cc".repeat(28);
const BUYER = "bb".repeat(28);
const ADDR = { [MERCHANT]: "addr_merchant", [BUYER]: "addr_buyer" };

/** Stand-in for the chain's address → key hash derivation. */
const pkhOf = (address: string): string | null =>
  Object.entries(ADDR).find(([, a]) => a === address)?.[0] ?? null;

const ev = (
  step: OrderEvent["step"],
  blockTime: number,
  over: Partial<OrderEvent> = {},
): OrderEvent => ({
  txHash: `tx-${step}-${blockTime}`,
  step,
  blockTime,
  payers: [ADDR[BUYER]],
  ...over,
});

const opts = (settled: boolean, merchantPkh: string | null = MERCHANT) => ({
  settled,
  merchantPkh,
  userPkh: BUYER,
  pkhOf,
});

describe("the happy path", () => {
  const events = [
    ev("place", 100),
    ev("accept", 200, { payers: [ADDR[MERCHANT]] }),
    ev("set-addr", 300),
    ev("confirm-release", 400),
  ];

  it("maps every step to its transaction", () => {
    const h = reconstructOrder(events, opts(true));
    expect(h.txs).toEqual({
      place: "tx-place-100",
      accept: "tx-accept-200",
      setAddr: "tx-set-addr-300",
      confirmRelease: "tx-confirm-release-400",
    });
  });

  it("reports it as released", () => {
    expect(reconstructOrder(events, opts(true)).outcome).toBe("released");
  });

  it("recovers the merchant's address from whoever paid the accept", () => {
    // The datum names the merchant by key hash only, so this is the field
    // an off-chain store used to have to remember.
    expect(reconstructOrder(events, opts(true)).merchantAddress).toBe(
      "addr_merchant",
    );
  });

  it("takes the placement time from the place transaction, in ms", () => {
    expect(reconstructOrder(events, opts(true)).placedAt).toBe(100_000);
  });

  it("reports no outcome while the order is still live", () => {
    expect(reconstructOrder(events.slice(0, 3), opts(false)).outcome).toBeNull();
  });
});

describe("ordering and retries", () => {
  it("does not depend on the order events arrive in", () => {
    const forward = [ev("place", 100), ev("accept", 200, { payers: [ADDR[MERCHANT]] })];
    const reversed = [...forward].reverse();
    expect(reconstructOrder(reversed, opts(false))).toEqual(
      reconstructOrder(forward, opts(false)),
    );
  });

  it("keeps the first occurrence of a retried step", () => {
    // A step resubmitted after a failed attempt must not overwrite the
    // hash that actually landed.
    const h = reconstructOrder(
      [
        ev("place", 100),
        { ...ev("accept", 200, { payers: [ADDR[MERCHANT]] }), txHash: "landed" },
        { ...ev("accept", 300, { payers: [ADDR[MERCHANT]] }), txHash: "retry" },
      ],
      opts(false),
    );
    expect(h.txs.accept).toBe("landed");
  });

  it("ignores an untagged event", () => {
    const h = reconstructOrder([ev("place", 100), ev(null, 200)], opts(false));
    expect(h.txs).toEqual({ place: "tx-place-100" });
  });

  it("ignores an identity anchor, which belongs to no order", () => {
    const h = reconstructOrder([ev("place", 100), ev("identity", 200)], opts(false));
    expect(Object.keys(h.txs)).toEqual(["place"]);
  });

  it("handles an empty history", () => {
    const h = reconstructOrder([], opts(true));
    expect(h.txs).toEqual({});
    expect(h.outcome).toBeNull();
    expect(h.placedAt).toBeNull();
    expect(h.merchantAddress).toBeNull();
    expect(h.userAddress).toBeNull();
  });
});

describe("the merchant's address", () => {
  it("picks the payer matching the datum's merchant, not just any payer", () => {
    // An accept can be funded from several inputs; only the one whose key
    // hash the datum names is the merchant.
    const h = reconstructOrder(
      [ev("accept", 200, { payers: [ADDR[BUYER], ADDR[MERCHANT]] })],
      opts(false),
    );
    expect(h.merchantAddress).toBe("addr_merchant");
  });

  it("is null when no payer matches the named merchant", () => {
    const h = reconstructOrder(
      [ev("accept", 200, { payers: [ADDR[BUYER]] })],
      opts(false),
    );
    expect(h.merchantAddress).toBeNull();
  });

  it("falls back to a single payer when no key hash is known", () => {
    const h = reconstructOrder(
      [ev("accept", 200, { payers: ["addr_only_one"] })],
      opts(false, null),
    );
    expect(h.merchantAddress).toBe("addr_only_one");
  });

  it("refuses to guess between several payers with no key hash", () => {
    // Guessing here could point a payout at the wrong wallet.
    const h = reconstructOrder(
      [ev("accept", 200, { payers: ["addr_a", "addr_b"] })],
      opts(false, null),
    );
    expect(h.merchantAddress).toBeNull();
  });

  it("is null when the order was never accepted", () => {
    expect(
      reconstructOrder([ev("place", 100)], opts(true)).merchantAddress,
    ).toBeNull();
  });
});

describe("the buyer's address", () => {
  // Resolved for the same reason as the merchant's: an arbitrated refund
  // paid to an address rebuilt from the datum's key hash is an enterprise
  // address the buyer's wallet does not track, so the money is theirs and
  // invisible. Seen on Preprod before this existed.
  it("comes from whoever paid the place transaction", () => {
    const h = reconstructOrder([ev("place", 100)], opts(false));
    expect(h.userAddress).toBe("addr_buyer");
  });

  it("picks the payer matching the datum's buyer, not just any payer", () => {
    const h = reconstructOrder(
      [ev("place", 100, { payers: [ADDR[MERCHANT], ADDR[BUYER]] })],
      opts(false),
    );
    expect(h.userAddress).toBe("addr_buyer");
  });

  it("is null when no payer matches the named buyer", () => {
    const h = reconstructOrder(
      [ev("place", 100, { payers: [ADDR[MERCHANT]] })],
      opts(false),
    );
    expect(h.userAddress).toBeNull();
  });

  it("is null when there is no place transaction", () => {
    expect(reconstructOrder([ev("accept", 200)], opts(false)).userAddress).toBeNull();
  });

  it("resolves both parties independently", () => {
    const h = reconstructOrder(
      [
        ev("place", 100, { payers: [ADDR[BUYER]] }),
        ev("accept", 200, { payers: [ADDR[MERCHANT]] }),
      ],
      opts(false),
    );
    expect(h.userAddress).toBe("addr_buyer");
    expect(h.merchantAddress).toBe("addr_merchant");
  });
});

describe("outcomes", () => {
  const ended = (steps: Array<OrderEvent["step"]>) =>
    reconstructOrder(
      steps.map((s, i) => ev(s, 100 + i * 100)),
      opts(true),
    ).outcome;

  it("reads each terminal step", () => {
    expect(ended(["place", "cancel"])).toBe("cancelled");
    expect(ended(["place", "accept", "refund"])).toBe("refunded");
    expect(ended(["place", "accept", "mark-paid", "complete"])).toBe("completed");
    expect(ended(["place", "accept", "confirm-release"])).toBe("released");
  });

  it("prefers a resolve, because arbitration is what ended it", () => {
    // A disputed order that an admin resolved shows both a dispute and a
    // resolve; the resolve is the transfer that happened.
    expect(ended(["place", "accept", "dispute", "resolve"])).toBe("resolved");
  });

  it("reports a dispute alone as no outcome — it froze, it did not end", () => {
    expect(ended(["place", "accept", "dispute"])).toBeNull();
  });
});

describe("grouping", () => {
  it("buckets events by order", () => {
    const g = groupByOrder([
      { orderId: "a", n: 1 },
      { orderId: "b", n: 2 },
      { orderId: "a", n: 3 },
    ]);
    expect([...g.keys()].sort()).toEqual(["a", "b"]);
    expect(g.get("a")).toHaveLength(2);
  });

  it("drops events with no order, such as identity anchors", () => {
    const g = groupByOrder([{ orderId: null }, { orderId: "a" }]);
    expect(g.size).toBe(1);
  });
});
