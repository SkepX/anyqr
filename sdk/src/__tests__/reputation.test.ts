/**
 * Reputation.
 *
 * The scoring tests are weighted to the ways a score could be gamed —
 * self-rating, repeat-rating the same order, volume buying an unbounded
 * ceiling, and a long honest history absorbing one theft. The last is the
 * trust model's central promise, so it gets a cliff rather than a
 * deduction.
 */
import { describe, expect, it } from "vitest";
import {
  ANYQR_LABEL,
  CIP170_LABEL,
  MtrDex,
  TIER_CEILING,
  TIER_STAKE,
  computeScore,
  encodeMatter,
  maxOrderFor,
  parseReputationMetadata,
  reputationMetadata,
  tierFor,
  type PublishedReputation,
  type ReputationAttestation,
} from "../index.js";

const MERCHANT = "cc".repeat(28);
const BUYER = "bb".repeat(28);
const OTHER = "dd".repeat(28);
const AID = encodeMatter(new Uint8Array(32).fill(0x11), MtrDex.Blake3_256);
const SEAL = { sequence: "2" };
const NOW = 1_763_000_000_000;

const att = (over: Partial<ReputationAttestation> = {}): ReputationAttestation => ({
  v: 1,
  orderId: "o1",
  subject: MERCHANT,
  rater: BUYER,
  role: "merchant",
  outcome: "settled",
  settleMs: 90_000,
  usdcAmount: "10000000", // 10
  fiatCurrency: "INR",
  at: NOW,
  ...over,
});

const pub = (over: Partial<PublishedReputation> = {}): PublishedReputation => ({
  ...att(),
  txHash: "tx" + Math.random().toString(16).slice(2, 8),
  // A plausible digest and sequence: scoring ignores both, but the shape
  // now carries them so a reader can check the seal.
  digest: "E" + "A".repeat(43),
  sequence: "1",
  digestValid: true,
  ...over,
});

/** n settled orders, each from a distinct rater and order. */
const history = (n: number, over: Partial<PublishedReputation> = {}) =>
  Array.from({ length: n }, (_, i) =>
    pub({ orderId: `o${i}`, rater: `${i.toString(16).padStart(2, "0")}`.repeat(28), ...over }),
  );

describe("the attestation envelope", () => {
  it("is an ATTEST at 170 with the record at 1170", () => {
    const m = reputationMetadata(att(), AID, SEAL);
    expect((m[CIP170_LABEL] as Record<string, unknown>).t).toBe("ATTEST");
    expect(m[ANYQR_LABEL]).toMatchObject({ kind: "reputation" });
  });

  it("refuses a subject rating themselves", () => {
    // A reputation anyone can mint about themselves is not reputation.
    expect(() =>
      reputationMetadata(att({ rater: MERCHANT }), AID, SEAL),
    ).toThrow(/counterparty/);
  });

  it("refuses a basic-prefix aid, whose seal could not exist", () => {
    expect(() =>
      reputationMetadata(att(), "B" + "A".repeat(43), SEAL),
    ).toThrow(/no key event log/);
  });

  it("round-trips and the digest verifies", () => {
    const m = reputationMetadata(att(), AID, SEAL);
    const back = parseReputationMetadata("t1", {
      [String(CIP170_LABEL)]: m[CIP170_LABEL],
      [String(ANYQR_LABEL)]: m[ANYQR_LABEL],
    });
    expect(back!.outcome).toBe("settled");
    expect(back!.digestValid).toBe(true);
  });

  it("catches an attestation altered after signing", () => {
    const m = reputationMetadata(att({ outcome: "resolved_against" }), AID, SEAL);
    const body = (m[ANYQR_LABEL] as { body: Record<string, unknown> }).body;
    const back = parseReputationMetadata("t2", {
      [String(CIP170_LABEL)]: m[CIP170_LABEL],
      // Rewriting a theft into a clean settle is the obvious attack.
      [String(ANYQR_LABEL)]: { kind: "reputation", body: { ...body, outcome: "settled" } },
    });
    expect(back!.outcome).toBe("settled");
    expect(back!.digestValid).toBe(false);
  });
});

describe("what the score counts", () => {
  const opts = { now: NOW };

  it("is zero with no history", () => {
    const s = computeScore(MERCHANT, [], opts);
    expect(s.score).toBe(0);
    expect(s.orders).toBe(0);
    expect(s.tier).toBe("new");
  });

  it("rises with settled orders", () => {
    const few = computeScore(MERCHANT, history(3), opts).score;
    const many = computeScore(MERCHANT, history(30), opts).score;
    expect(many).toBeGreaterThan(few);
  });

  it("ignores attestations about somebody else", () => {
    expect(computeScore(OTHER, history(10), opts).orders).toBe(0);
  });

  it("ignores an attestation whose digest does not match", () => {
    expect(
      computeScore(MERCHANT, history(5, { digestValid: false }), opts).orders,
    ).toBe(0);
  });

  it("ignores a self-rating", () => {
    expect(
      computeScore(MERCHANT, [pub({ rater: MERCHANT })], opts).orders,
    ).toBe(0);
  });

  it("counts one attestation per order per rater", () => {
    // Otherwise a rater could stack a subject up by attesting repeatedly.
    const stacked = Array.from({ length: 20 }, () => pub({ orderId: "o1", rater: BUYER }));
    expect(computeScore(MERCHANT, stacked, opts).orders).toBe(1);
  });

  it("lets both counterparties rate the same order", () => {
    const two = [
      pub({ orderId: "o1", rater: BUYER }),
      pub({ orderId: "o1", rater: OTHER }),
    ];
    expect(computeScore(MERCHANT, two, opts).orders).toBe(2);
  });

  it("never exceeds 1000, however much volume", () => {
    const huge = history(200, { usdcAmount: "1000000000000", settleMs: 1_000 });
    expect(computeScore(MERCHANT, huge, opts).score).toBeLessThanOrEqual(1000);
  });

  it("sums settled volume only", () => {
    const mixed = [
      pub({ orderId: "a", rater: "11".repeat(28), usdcAmount: "5000000" }),
      pub({ orderId: "b", rater: "22".repeat(28), usdcAmount: "7000000", outcome: "refunded" }),
    ];
    expect(computeScore(MERCHANT, mixed, opts).volumeUsdc).toBe("5000000");
  });

  it("takes the median settle time, not the mean", () => {
    // One pathological order should not define a merchant's speed.
    const times = [60_000, 60_000, 60_000, 60_000, 3_600_000];
    const rows = times.map((settleMs, i) =>
      pub({ orderId: `o${i}`, rater: `${i}${i}`.repeat(14), settleMs }),
    );
    expect(computeScore(MERCHANT, rows, opts).medianSettleMs).toBe(60_000);
  });
});

describe("speed and completion", () => {
  const opts = { now: NOW };

  it("rewards faster settlement", () => {
    const fast = computeScore(MERCHANT, history(10, { settleMs: 60_000 }), opts).score;
    const slow = computeScore(MERCHANT, history(10, { settleMs: 25 * 60_000 }), opts).score;
    expect(fast).toBeGreaterThan(slow);
  });

  it("gives no speed credit beyond half an hour", () => {
    const a = computeScore(MERCHANT, history(10, { settleMs: 30 * 60_000 }), opts).score;
    const b = computeScore(MERCHANT, history(10, { settleMs: 90 * 60_000 }), opts).score;
    expect(a).toBe(b);
  });

  it("penalises orders that did not settle", () => {
    const clean = computeScore(MERCHANT, history(10), opts).score;
    const half = computeScore(
      MERCHANT,
      [...history(5), ...history(5, { outcome: "refunded" }).map((p, i) => ({ ...p, orderId: `r${i}` }))],
      opts,
    ).score;
    expect(half).toBeLessThan(clean);
  });
});

describe("the cliff", () => {
  const opts = { now: NOW };

  it("zeroes the score when arbitration found against them", () => {
    // The trust model's central promise: steal a trade, lose everything.
    const good = history(50, { usdcAmount: "100000000" });
    expect(computeScore(MERCHANT, good, opts).score).toBeGreaterThan(300);

    const withTheft = [
      ...good,
      pub({ orderId: "theft", rater: OTHER, outcome: "resolved_against" }),
    ];
    const after = computeScore(MERCHANT, withTheft, opts);
    expect(after.score).toBe(0);
    expect(after.tier).toBe("new");
  });

  it("is a cliff, not a deduction, however long the history", () => {
    // Anything less makes stealing one large trade rational against a long
    // record of small ones.
    const huge = [
      ...history(500, { usdcAmount: "1000000000" }),
      pub({ orderId: "theft", rater: OTHER, outcome: "resolved_against" }),
    ];
    expect(computeScore(MERCHANT, huge, opts).score).toBe(0);
  });

  it("does not zero on a dispute the subject did not lose", () => {
    // Being accused is not being guilty.
    const accused = [
      ...history(20),
      pub({ orderId: "d", rater: OTHER, outcome: "disputed" }),
    ];
    const s = computeScore(MERCHANT, accused, opts);
    expect(s.score).toBeGreaterThan(0);
    expect(s.disputed).toBe(1);
  });

  it("still drops the score for being disputed", () => {
    const clean = computeScore(MERCHANT, history(20), opts).score;
    const disputed = computeScore(
      MERCHANT,
      [...history(20), pub({ orderId: "d", rater: OTHER, outcome: "disputed" })],
      opts,
    ).score;
    expect(disputed).toBeLessThan(clean);
  });
});

describe("tiers and ceilings", () => {
  const ADA = 1_000_000n;

  it("needs stake for the top tiers, not only score", () => {
    // Reputation alone is farmable by trading with yourself; stake is not.
    expect(tierFor(1000, 0n)).toBe("bronze");
    expect(tierFor(1000, 1_000n * ADA)).toBe("silver");
    expect(tierFor(1000, 5_000n * ADA)).toBe("gold");
  });

  it("does not grant a tier the score has not earned", () => {
    expect(tierFor(100, 10_000n * ADA)).toBe("new");
    expect(tierFor(300, 10_000n * ADA)).toBe("bronze");
  });

  it("maps every tier to a bounded ceiling", () => {
    for (const t of ["new", "bronze", "silver", "gold"] as const) {
      expect(TIER_CEILING[t]).toBeGreaterThan(0n);
      expect(TIER_CEILING[t]).toBeLessThanOrEqual(5_000_000_000n);
    }
    expect(TIER_CEILING.new).toBeLessThan(TIER_CEILING.bronze);
    expect(TIER_CEILING.bronze).toBeLessThan(TIER_CEILING.silver);
    expect(TIER_CEILING.silver).toBeLessThan(TIER_CEILING.gold);
  });

  it("requires more stake for each higher tier", () => {
    expect(TIER_STAKE.silver).toBeGreaterThan(TIER_STAKE.bronze);
    expect(TIER_STAKE.gold).toBeGreaterThan(TIER_STAKE.silver);
  });

  it("gives a brand-new merchant a usable but small ceiling", () => {
    const s = computeScore(MERCHANT, [], { now: NOW });
    expect(maxOrderFor(s)).toBe(TIER_CEILING.new);
    expect(maxOrderFor(s)).toBeGreaterThan(0n);
  });

  it("caps a thief back to the starting ceiling", () => {
    const s = computeScore(
      MERCHANT,
      [...history(100, { usdcAmount: "1000000000" }), pub({ orderId: "t", rater: OTHER, outcome: "resolved_against" })],
      { now: NOW, stakeLovelace: 10_000n * ADA },
    );
    expect(maxOrderFor(s)).toBe(TIER_CEILING.new);
  });

  it("records the stake it was computed against", () => {
    const s = computeScore(MERCHANT, history(5), {
      now: NOW,
      stakeLovelace: 1_234n * ADA,
    });
    expect(s.stakeLovelace).toBe((1_234n * ADA).toString());
  });
});
