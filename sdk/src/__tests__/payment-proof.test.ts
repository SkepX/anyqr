import { describe, expect, it } from "vitest";
import {
  parseMinorUnits,
  parsePaidAt,
  matchPaymentProof,
  withUniquePaise,
  parseBankDate,
  namesAgree,
  maskedVpaMatches,
  checkPaymentFields,
  type PaymentExpectation,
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
    payee: SHOP,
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
    expect(reasonsFor({ ...good, payee: "someoneelse@okhdfcbank" })).toMatch(
      /but the order names chaiwala@okaxis/,
    );
  });

  it("ignores VPA case, which banks are inconsistent about", () => {
    expect(reasonsFor({ ...good, payee: "ChaiWala@OkAxis" })).not.toMatch(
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

  it("reads ICICI's DD-Mon-YY in any case", () => {
    expect(parseBankDate("19-Nov-26", "DD-Mon-YY")).toBe(Date.UTC(2026, 10, 19));
    expect(parseBankDate("19-NOV-26", "DD-Mon-YY")).toBe(Date.UTC(2026, 10, 19));
  });

  it("refuses an unknown month and a 30th of February", () => {
    expect(parseBankDate("19-Foo-26", "DD-Mon-YY")).toBeNull();
    expect(parseBankDate("30-Feb-26", "DD-Mon-YY")).toBeNull();
  });
});

/**
 * Date-only alerts. HDFC and ICICI give a date with no time, which parses
 * to midnight. The bug this guards: compared against the order's exact
 * placement instant, a same-day payment read as made BEFORE the order, so
 * a merchant who genuinely paid lost the dispute.
 */
describe("matchPaymentProof at day precision", () => {
  // Placed 14:00 IST on 1 Dec, window to 15:00 IST.
  const expectation = {
    orderId: "o",
    payeeVpa: "swiggyupi@axb",
    fiatAmount: 25_037n,
    notBefore: Date.parse("2026-12-01T08:30:00Z"),
    notAfter: Date.parse("2026-12-01T09:30:00Z"),
  };
  const run = (paidAt: number, precision: "day" | "second") =>
    matchPaymentProof({}, expectation, {
      attestors: ["0x" + "11".repeat(20)],
      boundTo: "ab".repeat(28),
      usedProofIds: new Set<string>(),
      fields: {
        amount: "250.37",
        reference: "123456789012",
        payee: "swiggyupi@axb",
        paidAt: String(paidAt),
      },
      source: { payeeKind: "vpa", precision, strength: "decisive" },
    }).reasons.join(" | ");

  const sameDay = Date.UTC(2026, 11, 1); // what parseBankDate returns

  it("accepts a same-day date at day precision", () => {
    expect(run(sameDay, "day")).not.toMatch(/predates|after the order/);
  });

  it("would have rejected that same proof at second precision", () => {
    // The bug, reproduced: midnight is before 14:00 IST.
    expect(run(sameDay, "second")).toMatch(/predates the order/);
  });

  it("still rejects the day before", () => {
    expect(run(Date.UTC(2026, 10, 30), "day")).toMatch(/predates the order/);
  });

  it("still rejects the day after", () => {
    expect(run(Date.UTC(2026, 11, 2), "day")).toMatch(/after the order's window/);
  });

  it("uses the IST day, not the UTC day, at the edges", () => {
    // 00:30 IST on 2 Dec is 19:00 UTC on 1 Dec. An order placed then is
    // on IST day 2 Dec, so a proof dated 1 Dec is BEFORE it.
    const late = {
      ...expectation,
      notBefore: Date.parse("2026-12-01T19:00:00Z"),
      notAfter: Date.parse("2026-12-01T20:00:00Z"),
    };
    const reasons = matchPaymentProof({}, late, {
      attestors: ["0x" + "11".repeat(20)],
      boundTo: "ab".repeat(28),
      usedProofIds: new Set<string>(),
      fields: { amount: "250.37", reference: "123456789012", payee: "swiggyupi@axb", paidAt: String(sameDay) },
      source: { payeeKind: "vpa", precision: "day", strength: "decisive" },
    }).reasons.join(" | ");
    expect(reasons).toMatch(/predates the order/);
  });
});

describe("matchPaymentProof with a name-only bank", () => {
  const base = {
    orderId: "o",
    payeeVpa: "zepto.payu@icici",
    payeeName: "Zepto",
    fiatAmount: 29_937n,
    notBefore: Date.parse("2026-11-20T07:00:00Z"),
    notAfter: Date.parse("2026-11-20T09:00:00Z"),
  };
  const run = (payee: string, expect: PaymentExpectation = base) =>
    matchPaymentProof({}, expect, {
      attestors: ["0x" + "11".repeat(20)],
      boundTo: "ab".repeat(28),
      usedProofIds: new Set<string>(),
      fields: { amount: "299.37", reference: "123456789012", payee, paidAt: "2026-11-20T07:35:47Z" },
      source: { payeeKind: "name", precision: "second", strength: "supporting" },
    });

  it("accepts the registered name extending the QR name", () => {
    expect(run("ZEPTO MARKETPLACE").reasons.join(" ")).not.toMatch(/order names/);
  });

  it("reports a different merchant", () => {
    expect(run("BLINKIT").reasons.join(" ")).toMatch(/but the order names "Zepto"/);
  });

  it("refuses when the order carries no name to compare", () => {
    const { payeeName: _, ...noName } = base;
    expect(run("ZEPTO MARKETPLACE", noName).reasons.join(" ")).toMatch(/no name to compare/);
  });

  it("reports a name-only proof as supporting, never decisive", () => {
    expect(run("ZEPTO MARKETPLACE").strength).toBe("supporting");
  });
});

describe("maskedVpaMatches", () => {
  it("matches on length, visible tail and handle", () => {
    expect(maskedVpaMatches("******4321@axl", "9876544321@axl")).toBe(true);
    expect(maskedVpaMatches("******4321@AXL", "9876544321@axl")).toBe(true);
  });

  it("refuses a different tail, handle or length", () => {
    expect(maskedVpaMatches("******4321@axl", "9876544322@axl")).toBe(false);
    expect(maskedVpaMatches("******4321@axl", "9876544321@ybl")).toBe(false);
    // One star per hidden character: 6 stars cannot hide 7.
    expect(maskedVpaMatches("******4321@axl", "98765434321@axl")).toBe(false);
  });

  it("refuses anything that is not a leading-star mask", () => {
    expect(maskedVpaMatches("9876544321@axl", "9876544321@axl")).toBe(false);
    expect(maskedVpaMatches("98**544321@axl", "9876544321@axl")).toBe(false);
    expect(maskedVpaMatches("**********@axl", "9876544321@axl")).toBe(false);
  });
});

describe("matchPaymentProof with a masked VPA", () => {
  const order: PaymentExpectation = {
    orderId: "o",
    payeeVpa: "9876544321@axl",
    fiatAmount: 19_037n,
    notBefore: Date.parse("2026-11-26T20:00:00Z"),
    notAfter: Date.parse("2026-11-26T22:00:00Z"),
  };
  const run = (payee: string) =>
    matchPaymentProof({}, order, {
      attestors: ["0x" + "11".repeat(20)],
      boundTo: "ab".repeat(28),
      usedProofIds: new Set<string>(),
      fields: { amount: "190.37", reference: "123456789012", payee, paidAt: String(Date.UTC(2026, 10, 27)) },
      source: { payeeKind: "masked-vpa", precision: "day", strength: "supporting" },
    });

  it("accepts the shop's VPA behind HDFC's mask", () => {
    expect(run("******4321@axl").reasons.join(" ")).not.toMatch(/cannot be/);
  });

  it("reports a mask the shop's VPA cannot be behind", () => {
    expect(run("******1234@axl").reasons.join(" ")).toMatch(/cannot be 9876544321@axl/);
  });
});

describe("matchPaymentProof strength", () => {
  it("defaults to supporting when no template is named", () => {
    // An unlabelled proof must never settle a dispute on its own.
    const m = matchPaymentProof(
      {},
      { orderId: "o", payeeVpa: "a@b", fiatAmount: 100n, notBefore: 0, notAfter: 1 },
      { attestors: ["0x" + "11".repeat(20)], boundTo: "ab".repeat(28), fields: {} },
    );
    expect(m.strength).toBe("supporting");
  });
});

describe("namesAgree", () => {
  it("matches on a word boundary past four characters", () => {
    expect(namesAgree("Zepto", "ZEPTO MARKETPLACE")).toBe(true);
    expect(namesAgree("Swiggy Ltd", "SWIGGY LTD")).toBe(true);
  });

  it("does not match a mid-word or too-short prefix", () => {
    expect(namesAgree("SWIG", "SWIGGY")).toBe(false);
    expect(namesAgree("ABC", "ABC TRADERS")).toBe(false);
  });

  it("does not match different merchants", () => {
    expect(namesAgree("BLINKIT", "ZEPTO")).toBe(false);
    expect(namesAgree("", "ZEPTO")).toBe(false);
  });
});

describe("checkPaymentFields replay", () => {
  const order: PaymentExpectation = {
    orderId: "o",
    payeeVpa: "shop@okaxis",
    fiatAmount: 25_000n,
    notBefore: Date.parse("2026-11-20T07:00:00Z"),
    notAfter: Date.parse("2026-11-21T07:00:00Z"),
  };
  const fields = {
    amount: "250.00",
    reference: "123456789012",
    payee: "shop@okaxis",
    paidAt: "2026-11-20T08:00:00Z",
  };

  it("accepts a fresh payment", () => {
    const r = checkPaymentFields(fields, order, {
      proofId: "0xabc",
      usedProofIds: new Set(),
      usedReferences: new Set(),
      source: { payeeKind: "vpa", precision: "second", strength: "decisive" },
    });
    expect(r).toMatchObject({ ok: true, strength: "decisive" });
  });

  it("refuses the same payment proven again under a new proof id", () => {
    // Every Reclaim session mints a fresh identifier for the same alert;
    // only the bank reference ties the two proofs to one payment.
    const r = checkPaymentFields(fields, order, {
      proofId: "0xnew",
      usedProofIds: new Set(["0xabc"]),
      usedReferences: new Set(["123456789012"]),
    });
    expect(r.ok).toBe(false);
    expect(r.reasons.join(" ")).toMatch(/payment 123456789012 already settled/);
  });

  it("says so when it could not check reuse at all", () => {
    const r = checkPaymentFields(fields, order, { proofId: null });
    expect(r.reasons.join(" ")).toMatch(/reuse could not be ruled out/);
  });
});
