/**
 * The SDK's release split has to agree with the validator's, exactly.
 *
 * `helpers.ak` computes `fee = usdc_amount * fee_bps / 10_000` with
 * truncating integer division and pays the merchant the remainder. If the
 * SDK rounded the other way it would build transactions a unit short of
 * what the script demands, and every release with an awkward amount would
 * fail validation for reasons nobody could see from the error.
 */
import { describe, expect, it } from "vitest";
import { releaseSplit } from "../actions/_common.js";
import { quote } from "../quote.js";
import type { OrderDatum } from "../types.js";
import type { StoredOrder } from "../client.js";

const order = (usdc: bigint, bps: bigint): StoredOrder =>
  ({
    utxo: {} as StoredOrder["utxo"],
    datum: { usdc_amount: usdc, fee_bps: bps } as unknown as typeof OrderDatum,
  }) as StoredOrder;

/** The validator's arithmetic, written out independently. */
const validatorSplit = (usdc: bigint, bps: bigint) => {
  const fee = (usdc * bps) / 10_000n;
  return { merchantUnits: usdc - fee, feeUnits: fee };
};

describe("release split", () => {
  it("takes nothing when there is no fee", () => {
    const s = releaseSplit(order(1_000_000n, 0n));
    expect(s.feeUnits).toBe(0n);
    expect(s.merchantUnits).toBe(1_000_000n);
  });

  it("splits a clean percentage", () => {
    const s = releaseSplit(order(1_000_000n, 250n));
    expect(s.feeUnits).toBe(25_000n);
    expect(s.merchantUnits).toBe(975_000n);
  });

  it("always sums back to the escrowed amount", () => {
    for (const usdc of [1n, 7n, 9_999n, 1_000_000n, 123_456_789n])
      for (const bps of [0n, 1n, 50n, 250n, 10_000n]) {
        const s = releaseSplit(order(usdc, bps));
        expect(s.merchantUnits + s.feeUnits).toBe(usdc);
      }
  });

  it("truncates the fee, leaving the remainder with the merchant", () => {
    // 9_999 at 1bps is 0.9999 units — truncating to 0 means the merchant
    // keeps all of it, which is the safe direction.
    const s = releaseSplit(order(9_999n, 1n));
    expect(s.feeUnits).toBe(0n);
    expect(s.merchantUnits).toBe(9_999n);
  });

  it("matches the validator's arithmetic across a sweep", () => {
    for (const usdc of [1n, 3n, 9_999n, 10_001n, 1_000_000n, 999_999_999n])
      for (const bps of [0n, 1n, 7n, 50n, 199n, 250n, 1_000n, 10_000n]) {
        expect(releaseSplit(order(usdc, bps))).toEqual(
          validatorSplit(usdc, bps),
        );
      }
  });

  it("gives the merchant nothing only at a 100% fee", () => {
    expect(releaseSplit(order(1_000_000n, 10_000n))).toEqual({
      merchantUnits: 0n,
      feeUnits: 1_000_000n,
    });
  });

  it("never gives the merchant less than zero", () => {
    for (const bps of [0n, 1n, 5_000n, 10_000n])
      expect(releaseSplit(order(1n, bps)).merchantUnits).toBeGreaterThanOrEqual(0n);
  });
});

/**
 * The quote and the chain must agree on the protocol fee.
 *
 * The validator takes its cut from the TOTAL escrowed, so a quote that
 * charged a percentage of the PRINCIPAL would collect slightly less than
 * the chain deducts, and the gap comes out of the merchant every single
 * time. Tiny — a quarter of a cent on $50 at 200/25 bps — but systematic
 * and always in the same direction.
 */
describe("the merchant receives what the quote promised", () => {
  const ceilDiv = (a: bigint, b: bigint) => (a % b === 0n ? a / b : a / b + 1n);
  /** What the escrow validator actually pays out: `fee_of` is integer division. */
  const chainTakes = (total: bigint, bps: number) => (total * BigInt(bps)) / 10_000n;

  const cases: Array<[string, bigint, number, number]> = [
    ["a $100 order", 100_000_000n, 200, 25],
    ["a chai at 500 rupees", 5_494_505n, 200, 25],
    ["a large order", 5_000_000_000n, 200, 25],
    ["a thin spread", 100_000_000n, 50, 25],
    ["a fat spread", 100_000_000n, 500, 25],
    ["no protocol fee", 100_000_000n, 200, 0],
    ["one unit", 1n, 200, 25],
  ];

  it.each(cases)("%s: the merchant is never short", (_name, principal, spread, fee) => {
    const merchantFee = ceilDiv(principal * BigInt(spread), 10_000n);
    const promised = principal + merchantFee;
    const total = ceilDiv(promised * 10_000n, 10_000n - BigInt(fee));
    const merchantGets = total - chainTakes(total, fee);

    expect(merchantGets).toBeGreaterThanOrEqual(promised);
    // And never over-generous by more than a rounding unit.
    expect(merchantGets - promised).toBeLessThanOrEqual(1n);
  });

  it("a real quote's total covers the bill, the spread and the chain's cut", () => {
    const q = quote({
      fiatMinor: 50_000n, // 500.00 rupees
      minorPerMajor: 100,
      localPerUsd: 91,
      merchantSpreadBps: 200,
      protocolFeeBps: 25,
    });
    const merchantGets = q.usdcUnits - chainTakes(q.usdcUnits, 25);
    expect(merchantGets).toBeGreaterThanOrEqual(
      q.principalUnits + q.merchantFeeUnits,
    );
    expect(q.usdcUnits).toBe(
      q.principalUnits + q.merchantFeeUnits + q.protocolFeeUnits,
    );
  });
});
