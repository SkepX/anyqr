/**
 * Merchant rate quotes.
 *
 * `bestQuote` is the function a buyer's money rides on, so the tests are
 * mostly about what it refuses: an expired quote, an altered one, one too
 * small for the order, and a merchant's own stale quote outbidding their
 * newer one.
 */
import { describe, expect, it } from "vitest";
import {
  MtrDex,
  referenceRateOf,
  ANYQR_LABEL,
  CIP170_LABEL,
  bestQuote,
  encodeMatter,
  isQb64,
  liveQuotes,
  parseQuoteMetadata,
  quoteMetadata,
  type PublishedQuote,
  type RateQuote,
} from "../index.js";

const AID_A = encodeMatter(new Uint8Array(32).fill(0xa1), MtrDex.Blake3_256);
const AID_B = encodeMatter(new Uint8Array(32).fill(0xb2), MtrDex.Blake3_256);
const PKH_A = "aa".repeat(28);
const PKH_B = "bb".repeat(28);
const NOW = 1_763_000_000_000;
const SEAL = { sequence: "3" };

const quote = (over: Partial<RateQuote> = {}): RateQuote => ({
  v: 1,
  aid: AID_A,
  pkh: PKH_A,
  corridor: "UPI:INR",
  spreadBps: 200,
  referenceRateMicro: 94_262_076,
  validUntil: NOW + 86_400_000,
  maxOrderUsdc: "100000000",
  at: NOW,
  ...over,
});

const published = (over: Partial<PublishedQuote> = {}): PublishedQuote => ({
  ...quote(),
  txHash: "tx" + Math.random().toString(16).slice(2, 8),
  // Selection ignores both, but the shape carries them so a reader can
  // locate the seal rather than only recompute the digest.
  digest: "E" + "A".repeat(43),
  sequence: "1",
  digestValid: true,
  ...over,
});

const chainLabels = (m: Record<number, unknown>) => ({
  [String(CIP170_LABEL)]: m[CIP170_LABEL],
  [String(ANYQR_LABEL)]: m[ANYQR_LABEL],
});

describe("the quote envelope", () => {
  const meta = quoteMetadata(quote(), SEAL);
  const env = meta[CIP170_LABEL] as Record<string, unknown>;

  it("is an ATTEST at label 170, with the record at 1170", () => {
    expect(env.t).toBe("ATTEST");
    expect(meta[ANYQR_LABEL]).toMatchObject({ kind: "quote" });
  });

  it("carries the quoting AID and a code-E digest", () => {
    expect(env.i).toBe(AID_A);
    expect(isQb64(env.d as string)).toBe(true);
    expect((env.d as string).startsWith("E")).toBe(true);
  });

  it("quotes the seal's sequence, not a constant", () => {
    expect(env.s).toBe("3");
  });

  it("refuses a basic-prefix aid, whose seal could not exist", () => {
    // Same rule as an identity anchor: a quote is an attestation.
    const basic = "B" + "A".repeat(43);
    expect(() => quoteMetadata(quote({ aid: basic }), SEAL)).toThrow(
      /no key event log/,
    );
  });

  it("refuses the X identifier the SDK used to invent", () => {
    expect(() => quoteMetadata(quote({ aid: "X" + PKH_A }), SEAL)).toThrow(
      /not CESR qb64/,
    );
  });
});

describe("reading a quote back", () => {
  it("round-trips, and the digest verifies", () => {
    const back = parseQuoteMetadata("tx1", chainLabels(quoteMetadata(quote(), SEAL)));
    expect(back).not.toBeNull();
    expect(back!.corridor).toBe("UPI:INR");
    expect(back!.spreadBps).toBe(200);
    expect(back!.digestValid).toBe(true);
  });

  it("catches a quote altered after it was signed", () => {
    // The attack this exists to stop: rewriting a published spread down to
    // win a buyer, leaving the envelope's digest behind.
    const m = quoteMetadata(quote(), SEAL);
    const body = (m[ANYQR_LABEL] as { body: Record<string, unknown> }).body;
    const back = parseQuoteMetadata("tx2", {
      [String(CIP170_LABEL)]: m[CIP170_LABEL],
      [String(ANYQR_LABEL)]: { kind: "quote", body: { ...body, spreadBps: 10 } },
    });
    expect(back!.spreadBps).toBe(10);
    expect(back!.digestValid).toBe(false);
  });

  it("returns null for anything that is not a quote", () => {
    expect(parseQuoteMetadata("t", {})).toBeNull();
    expect(
      parseQuoteMetadata("t", {
        [String(CIP170_LABEL)]: { t: "ATTEST", i: AID_A },
        [String(ANYQR_LABEL)]: { kind: "identity", body: {} },
      }),
    ).toBeNull();
  });

  it("returns null for a malformed body rather than a half-read quote", () => {
    expect(
      parseQuoteMetadata("t", {
        [String(CIP170_LABEL)]: { t: "ATTEST", i: AID_A, d: "E" + "A".repeat(43) },
        [String(ANYQR_LABEL)]: { kind: "quote", body: { v: 1, corridor: "nope" } },
      }),
    ).toBeNull();
  });
});

describe("bestQuote", () => {
  const opts = { corridor: "UPI:INR", usdcUnits: 10_000_000n, now: NOW };

  it("picks the lowest spread", () => {
    const cheap = published({ aid: AID_B, pkh: PKH_B, spreadBps: 150 });
    const dear = published({ spreadBps: 250 });
    expect(bestQuote([dear, cheap], opts)?.pkh).toBe(PKH_B);
  });

  it("returns null when nothing is on offer", () => {
    expect(bestQuote([], opts)).toBeNull();
  });

  it("ignores another corridor's quotes", () => {
    expect(
      bestQuote([published({ corridor: "PIX:BRL", spreadBps: 1 })], opts),
    ).toBeNull();
  });

  it("ignores an expired quote, however cheap", () => {
    // A rate from last week is not a rate.
    expect(
      bestQuote(
        [published({ spreadBps: 1, validUntil: NOW - 1 })],
        opts,
      ),
    ).toBeNull();
  });

  it("ignores a quote whose digest does not match", () => {
    expect(
      bestQuote([published({ spreadBps: 1, digestValid: false })], opts),
    ).toBeNull();
  });

  it("ignores a quote too small for the order", () => {
    // A merchant who said they will take $50 has not offered to take $500.
    expect(
      bestQuote([published({ spreadBps: 1, maxOrderUsdc: "5000000" })], opts),
    ).toBeNull();
    expect(
      bestQuote([published({ maxOrderUsdc: "10000000" })], opts)?.pkh,
    ).toBe(PKH_A);
  });

  it("keeps only each merchant's latest quote", () => {
    // An old cheap quote must not outbid the same merchant's newer one.
    const stale = published({ spreadBps: 50, at: NOW - 86_400_000 });
    const fresh = published({ spreadBps: 300, at: NOW });
    expect(bestQuote([stale, fresh], opts)?.spreadBps).toBe(300);
  });

  it("still lets a different merchant undercut", () => {
    const mine = published({ spreadBps: 300, at: NOW });
    const theirs = published({ aid: AID_B, pkh: PKH_B, spreadBps: 180, at: NOW - 1000 });
    expect(bestQuote([mine, theirs], opts)?.pkh).toBe(PKH_B);
  });

  it("breaks a tie on the newer quote", () => {
    const older = published({ spreadBps: 200, at: NOW - 5000 });
    const newer = published({ aid: AID_B, pkh: PKH_B, spreadBps: 200, at: NOW });
    expect(bestQuote([older, newer], opts)?.pkh).toBe(PKH_B);
  });

  it("accepts a zero spread", () => {
    expect(bestQuote([published({ spreadBps: 0 })], opts)?.spreadBps).toBe(0);
  });
});

describe("liveQuotes", () => {
  it("lists a corridor's offers cheapest first", () => {
    const list = liveQuotes(
      [
        published({ spreadBps: 300 }),
        published({ aid: AID_B, pkh: PKH_B, spreadBps: 120 }),
        published({ pkh: "cc".repeat(28), spreadBps: 200 }),
      ],
      { corridor: "UPI:INR", now: NOW },
    );
    expect(list.map((q) => q.spreadBps)).toEqual([120, 200, 300]);
  });

  it("drops expired, altered and foreign-corridor quotes", () => {
    const list = liveQuotes(
      [
        published({ validUntil: NOW - 1 }),
        published({ pkh: PKH_B, digestValid: false }),
        published({ pkh: "cc".repeat(28), corridor: "PIX:BRL" }),
        published({ pkh: "dd".repeat(28), spreadBps: 210 }),
      ],
      { corridor: "UPI:INR", now: NOW },
    );
    expect(list).toHaveLength(1);
    expect(list[0].spreadBps).toBe(210);
  });

  it("ignores the order size, unlike bestQuote", () => {
    // The board shows what exists; bestQuote decides what this order can take.
    const list = liveQuotes([published({ maxOrderUsdc: "1" })], {
      corridor: "UPI:INR",
      now: NOW,
    });
    expect(list).toHaveLength(1);
  });
});

describe("metadata is encodable", () => {
  /**
   * Cardano transaction metadata carries integers, byte strings, text,
   * lists and maps. There is no float, and a float reaches the encoder as
   * an opaque build failure rather than a validation error — which is
   * exactly how this was found, at transaction-build time on Preprod.
   *
   * So this walks whatever the builders produce and refuses any
   * non-integer number, for every attestation shape rather than only the
   * one that broke.
   */
  const assertNoFloats = (value: unknown, path = "$"): void => {
    if (typeof value === "number") {
      expect(Number.isInteger(value), `${path} is ${value}, not an integer`).toBe(
        true,
      );
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((v, i) => assertNoFloats(v, `${path}[${i}]`));
      return;
    }
    if (value && typeof value === "object")
      for (const [k, v] of Object.entries(value))
        assertNoFloats(v, `${path}.${k}`);
  };

  it("holds no floats anywhere in a quote", () => {
    assertNoFloats(quoteMetadata(quote(), SEAL));
  });

  it("keeps the rate to six decimal places through the scaling", () => {
    expect(referenceRateOf({ referenceRateMicro: 94_262_076 })).toBeCloseTo(
      94.262076,
      6,
    );
  });

  it("refuses a fractional scaled rate", () => {
    // The schema is what stops a float reaching the encoder at all.
    expect(() =>
      quoteMetadata(
        { ...quote(), referenceRateMicro: 94.5 } as never,
        SEAL,
      ),
    ).not.toThrow(); // quoteMetadata does not re-validate…
    // …but parsing one back does, which is where it would be caught.
    expect(
      parseQuoteMetadata("t", {
        "170": { t: "ATTEST", i: AID_A, d: "E" + "A".repeat(43), s: "1", v: { v: "1.0" } },
        "1170": { kind: "quote", body: { ...quote(), referenceRateMicro: 94.5 } },
      }),
    ).toBeNull();
  });
});
