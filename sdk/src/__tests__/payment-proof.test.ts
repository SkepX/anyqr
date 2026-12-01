import { describe, expect, it } from "vitest";
import { parseMinorUnits, parsePaidAt, matchPaymentProof } from "../index.js";

/**
 * The amount parser decides every dispute, so its failure mode matters
 * more than its success: comparing paise against rupees would resolve
 * every dispute the wrong way by a factor of a hundred.
 */
describe("parseMinorUnits", () => {
  it("reads rupees-and-paise", () => {
    expect(parseMinorUnits("500.00")).toBe(50_000n);
    expect(parseMinorUnits("500.5")).toBe(50_050n);
    expect(parseMinorUnits("500.55")).toBe(50_055n);
  });

  it("reads a whole amount as paise, not rupees", () => {
    expect(parseMinorUnits("500")).toBe(50_000n);
  });

  it("tolerates the decoration banks add", () => {
    expect(parseMinorUnits("₹1,250.50")).toBe(125_050n);
    expect(parseMinorUnits(" 500.00 ")).toBe(50_000n);
  });

  it("refuses rather than guesses", () => {
    // Three decimals is not paise, and rounding silently would be worse
    // than refusing: the merchant deserves to be told.
    expect(parseMinorUnits("500.123")).toBeNull();
    expect(parseMinorUnits("five hundred")).toBeNull();
    expect(parseMinorUnits("")).toBeNull();
    expect(parseMinorUnits("-500")).toBeNull();
  });
});

describe("parsePaidAt", () => {
  it("reads epoch seconds and milliseconds", () => {
    expect(parsePaidAt("1796131688")).toBe(1_796_131_688_000);
    expect(parsePaidAt("1796131688499")).toBe(1_796_131_688_499);
  });

  it("reads ISO 8601", () => {
    expect(parsePaidAt("2026-12-01T14:32:00Z")).toBe(
      Date.parse("2026-12-01T14:32:00Z"),
    );
  });

  it("refuses nonsense", () => {
    expect(parsePaidAt("whenever")).toBeNull();
  });
});

/**
 * A VALID proof of the WRONG payment is the attack this guards. A
 * merchant's own genuine proof of a different payment passes every
 * cryptographic check, so these are the assertions that matter.
 */
describe("matchPaymentProof", () => {
  const ORDER = "anyqr-7f3a9c";
  const expectation = {
    orderId: ORDER,
    fiatAmount: 50_000n,
    notBefore: Date.parse("2026-12-01T14:00:00Z"),
    notAfter: Date.parse("2026-12-01T15:00:00Z"),
  };
  const good = {
    amount: "500.00",
    reference: "412345678901",
    note: `UPI/${ORDER}/payment`,
    paidAt: "2026-12-01T14:32:00Z",
  };
  // The proof's own cryptography is verifyReclaimProof's job and is
  // tested there. Here it always fails, so every reason below is about
  // the ORDER rather than the signature — which is the point.
  const run = (fields: unknown, used?: ReadonlySet<string>) =>
    matchPaymentProof({}, expectation, {
      attestors: ["0x" + "11".repeat(20)],
      boundTo: "ab".repeat(28),
      fields,
      ...(used ? { usedProofIds: used } : {}),
    });

  const reasonsFor = (fields: unknown) =>
    run(fields, new Set<string>()).reasons.join(" | ");

  it("reports a wrong amount", () => {
    expect(reasonsFor({ ...good, amount: "499.00" })).toMatch(
      /does not equal the order's 50000/,
    );
  });

  it("accepts a note the bank prefixed, since merchants cannot control that", () => {
    expect(reasonsFor({ ...good, note: `Sent via UPI ref ${ORDER} ok` })).not.toMatch(
      /order id/,
    );
  });

  it("reports a note missing the order id", () => {
    expect(reasonsFor({ ...good, note: "UPI/payment" })).toMatch(/order id/);
  });

  it("reports a note carrying a DIFFERENT order's id", () => {
    expect(reasonsFor({ ...good, note: "UPI/anyqr-000000/payment" })).toMatch(
      /order id/,
    );
  });

  it("reports a payment made before the order existed", () => {
    expect(reasonsFor({ ...good, paidAt: "2026-12-01T13:00:00Z" })).toMatch(
      /predates the order/,
    );
  });

  it("reports a payment made after the window closed", () => {
    expect(reasonsFor({ ...good, paidAt: "2026-12-01T16:00:00Z" })).toMatch(
      /after the order's window/,
    );
  });

  it("reports missing fields rather than treating them as empty", () => {
    expect(reasonsFor({ amount: "500.00" })).toMatch(/not usable/);
  });

  it("says so when reuse could not be ruled out", () => {
    // Passing no spent-proof set must never read as "not reused".
    expect(run(good).reasons.join(" ")).toMatch(/reuse could not be ruled out/);
  });

  it("never reports ok on an unverifiable proof, however well it matches", () => {
    const m = run(good, new Set<string>());
    expect(m.ok).toBe(false);
    expect(m.fields).toEqual(good);
  });
});
