import { describe, expect, it } from "vitest";
import {
  parseMinorUnits,
  parsePaidAt,
  matchPaymentProof,
  withUniquePaise,
  parseBankDate,
  bankById,
  banksReady,
  BANKS,
} from "../index.js";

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
  const SHOP = "chaiwala@okaxis";
  const expectation = {
    orderId: ORDER,
    payeeVpa: SHOP,
    fiatAmount: 50_037n,
    notBefore: Date.parse("2026-12-01T14:00:00Z"),
    notAfter: Date.parse("2026-12-01T15:00:00Z"),
  };
  // 500.37, not 500.00: the paise are derived from the order so that
  // payee+amount identifies ONE order rather than every order that shop
  // settled that day for a round number.
  const good = {
    amount: "500.37",
    reference: "412345678901",
    payeeVpa: SHOP,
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
      /does not equal the order's 50037/,
    );
  });

  it("catches the right amount paid to the WRONG SHOP", () => {
    // The likely failure, not an exotic one: a merchant with many daily
    // payments has plenty of valid proofs of paying someone else.
    expect(reasonsFor({ ...good, payeeVpa: "someoneelse@okhdfcbank" })).toMatch(
      /but the order names chaiwala@okaxis/,
    );
  });

  it("ignores VPA case, which banks are inconsistent about", () => {
    expect(reasonsFor({ ...good, payeeVpa: "ChaiWala@OkAxis" })).not.toMatch(
      /order names/,
    );
  });

  it("catches a near-miss amount, since paise are the binding", () => {
    // 500.00 against an order of 500.37 is a DIFFERENT payment, and the
    // whole point of deriving paise is that this must not pass.
    expect(reasonsFor({ ...good, amount: "500.00" })).toMatch(/does not equal/);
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
    expect(reasonsFor({ amount: "500.37" })).toMatch(/not usable/);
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

describe("withUniquePaise", () => {
  it("is deterministic for an order", () => {
    expect(withUniquePaise(50_000n, "7f3a9c2b1d4e5f60")).toBe(
      withUniquePaise(50_000n, "7f3a9c2b1d4e5f60"),
    );
  });

  it("gives different orders different paise", () => {
    const a = withUniquePaise(50_000n, "7f3a9c2b1d4e5f60");
    const b = withUniquePaise(50_000n, "0011223344556677");
    expect(a).not.toBe(b);
  });

  it("never charges the buyer less than the quote", () => {
    for (const id of ["aa", "bb", "7f3a9c2b1d4e5f60", "0000000000000000"]) {
      const out = withUniquePaise(50_000n, id);
      expect(out).toBeGreaterThanOrEqual(50_000n);
      expect(out).toBeLessThan(50_100n);
    }
  });
});

describe("parseBankDate", () => {
  it("reads HDFC's DD-MM-YY", () => {
    expect(parseBankDate("08-10-26", "DD-MM-YY")).toBe(
      Date.UTC(2026, 9, 8),
    );
  });

  it("refuses a date that does not exist", () => {
    // Date.UTC rolls 31 February into March rather than failing, and a
    // wrong date passes the "inside the window" check for a wrong reason.
    expect(parseBankDate("31-02-26", "DD-MM-YY")).toBeNull();
    expect(parseBankDate("00-10-26", "DD-MM-YY")).toBeNull();
    expect(parseBankDate("08-13-26", "DD-MM-YY")).toBeNull();
  });

  it("refuses what it cannot read rather than guessing", () => {
    expect(parseBankDate("8 Oct 2026", "DD-MM-YY")).toBeNull();
    expect(parseBankDate("", "DD-MM-YY")).toBeNull();
  });
});

describe("bank registry", () => {
  it("lists HDFC with patterns written against real alerts", () => {
    const hdfc = bankById("hdfc")!;
    expect(hdfc.patterns.amount).toContain("is debited");
    expect(hdfc.patterns.reference).toContain("UPI transaction reference");
  });

  it("reports banks with no provider as not ready, rather than hiding them", () => {
    // A merchant on an unsupported bank should learn that at onboarding,
    // not when they are trying to prove a payment during a dispute.
    const ready = banksReady().map((b) => b.id);
    expect(ready).not.toContain("icici");
    expect(BANKS.map((b) => b.id)).toContain("icici");
  });

  it("has no bank claiming a provider without patterns", () => {
    for (const b of BANKS)
      if (b.providerId !== null) expect(b.patterns.amount).not.toBe("");
  });
});

describe("payee binding strength", () => {
  it("excludes a bank that proves only a merchant name", () => {
    // Reported ICICI samples name "ZOMATO credited" rather than a VPA.
    // Many shops share a name, and a name cannot be compared to the
    // address the buyer encrypted into the order, so accepting it would
    // mean resolving disputes on evidence any same-named shop could
    // produce. Better to refuse the bank than to weaken the check.
    const nameOnly = {
      ...bankById("hdfc")!,
      id: "nameonly",
      providerId: "p_x",
      payeeBinding: "name" as const,
    };
    expect(nameOnly.payeeBinding).not.toBe("vpa");
    expect(banksReady().every((b) => b.payeeBinding === "vpa")).toBe(true);
  });

  it("never reports a bank as ready while its binding is unknown", () => {
    for (const b of BANKS)
      if (b.payeeBinding === "unknown")
        expect(banksReady().map((x) => x.id)).not.toContain(b.id);
  });
});
