/**
 * Routing decides who is offered work. The chain decides what may happen.
 *
 * These tests pin the two properties that make the rule fair rather than
 * merely selective: nothing starves (every eligible merchant sees every
 * order eventually), and no merchant is offered a trade the escrow would
 * refuse to settle for them.
 */
import { describe, expect, it } from "vitest";
import {
  HEAD_START_MS,
  TIER_CEILING,
  headStartFor,
  orderVisibility,
  routeOrders,
} from "../index.js";
import type { ReputationScore } from "../index.js";

const NOW = 1_770_000_000_000;

const scoreOf = (over: Partial<ReputationScore> = {}): ReputationScore => ({
  v: 1,
  subject: "aa".repeat(28),
  orders: 10,
  settled: 10,
  disputed: 0,
  volumeUsdc: "100000000",
  medianSettleMs: 90_000,
  stakeLovelace: "0",
  score: 500,
  tier: "bronze",
  maxOrderUsdc: TIER_CEILING.bronze.toString(),
  computedAt: NOW,
  ...over,
});

const order = (usdc: bigint, ageMs = 0) => ({
  usdcAmount: usdc,
  placedAt: NOW - ageMs,
});

describe("eligibility: never offer what the escrow would refuse", () => {
  it("hides an order above the merchant's earned ceiling", () => {
    const v = orderVisibility(order(TIER_CEILING.bronze + 1n), scoreOf(), {
      now: NOW,
      headStartMs: 0,
    });
    expect(v.visible).toBe(false);
    expect(v.reason).toBe("above_ceiling");
  });

  it("shows an order exactly at the ceiling", () => {
    // The validator's own check is `max_order_usdc >= usdc_amount`, so the
    // boundary is inclusive on chain and has to be inclusive here too.
    const v = orderVisibility(order(TIER_CEILING.bronze), scoreOf(), {
      now: NOW,
      headStartMs: 0,
    });
    expect(v.visible).toBe(true);
  });

  it("a ceiling is not raised by waiting", () => {
    const v = orderVisibility(
      order(TIER_CEILING.bronze + 1n, 10 * HEAD_START_MS),
      scoreOf(),
      { now: NOW },
    );
    expect(v.visible).toBe(false);
    expect(v.reason).toBe("above_ceiling");
  });
});

describe("head start: better reputation looks first", () => {
  it("gold waits for nothing", () => {
    expect(headStartFor("gold")).toBe(0);
  });

  it("each step down waits one interval longer", () => {
    expect(headStartFor("silver")).toBe(HEAD_START_MS);
    expect(headStartFor("bronze")).toBe(2 * HEAD_START_MS);
    expect(headStartFor("new")).toBe(3 * HEAD_START_MS);
  });

  it("an unknown tier waits the longest, not the least", () => {
    // A typo or a tier added later must not accidentally buy priority.
    expect(headStartFor("platinum" as never)).toBe(3 * HEAD_START_MS);
  });

  it("hides a brand new order from a lower tier", () => {
    const v = orderVisibility(order(1_000_000n), scoreOf({ tier: "new" }), {
      now: NOW,
    });
    expect(v.visible).toBe(false);
    expect(v.reason).toBe("waiting");
    expect(v.waitMs).toBe(3 * HEAD_START_MS);
  });

  it("nothing starves: the slowest tier sees it once the delay passes", () => {
    const v = orderVisibility(
      order(1_000_000n, 3 * HEAD_START_MS),
      scoreOf({ tier: "new" }),
      { now: NOW },
    );
    expect(v.visible).toBe(true);
  });

  it("a clock skewed into the future does not grant early access", () => {
    // placedAt ahead of now means negative elapsed time; that must read as
    // "not yet", not as "long ago".
    const v = orderVisibility(
      { usdcAmount: 1_000_000n, placedAt: NOW + 60_000 },
      scoreOf({ tier: "new" }),
      { now: NOW },
    );
    expect(v.visible).toBe(false);
    expect(v.reason).toBe("waiting");
  });
});

describe("routeOrders", () => {
  const orders = [
    order(1_000_000n, 0),
    order(1_000_000n, 5 * HEAD_START_MS),
    order(TIER_CEILING.gold, 5 * HEAD_START_MS),
  ];

  it("gives a gold desk everything, newest first", () => {
    const got = routeOrders(
      orders,
      scoreOf({ tier: "gold", maxOrderUsdc: TIER_CEILING.gold.toString() }),
      { now: NOW },
    );
    expect(got).toHaveLength(3);
    expect(got[0].placedAt).toBeGreaterThan(got[1].placedAt);
  });

  it("gives a new desk only the aged orders within its ceiling", () => {
    const got = routeOrders(
      orders,
      scoreOf({ tier: "new", maxOrderUsdc: TIER_CEILING.new.toString() }),
      { now: NOW },
    );
    expect(got).toHaveLength(1);
    expect(got[0].usdcAmount).toBe(1_000_000n);
  });

  it("does not mutate the caller's array", () => {
    const input = [order(1_000_000n, 0), order(1_000_000n, 10 * HEAD_START_MS)];
    const first = input[0];
    routeOrders(input, scoreOf({ tier: "gold" }), { now: NOW });
    expect(input[0]).toBe(first);
  });

  it("headStartMs: 0 turns the board back into one list", () => {
    const got = routeOrders(orders, scoreOf({ tier: "new" }), {
      now: NOW,
      headStartMs: 0,
    });
    // Still filtered by ceiling — that rule is not a courtesy.
    expect(got).toHaveLength(2);
  });
});
