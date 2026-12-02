import { describe, expect, it } from "vitest";
import {
  ALERT_TEMPLATES,
  BANKS,
  bankForSender,
  bankReadiness,
  normaliseAlertText,
  parseAlert,
  senderAddress,
  strengthOf,
  templatesFor,
} from "../index.js";

/**
 * Every template is checked against the sample it was written from. This
 * is what keeps a regex and its evidence from drifting apart: change the
 * pattern and the sample it was built on stops matching here, not in a
 * merchant's dispute.
 */
describe("every template extracts exactly its sample", () => {
  for (const t of ALERT_TEMPLATES) {
    it(t.id, () => {
      const g = t.pattern.exec(normaliseAlertText(t.sample))?.groups;
      expect(g, `${t.id} does not match its own sample`).toBeTruthy();
      expect(g!.amount).toBe(t.expect.amount);
      expect(g!.payee.trim()).toBe(t.expect.payee);
      expect(g!.date).toBe(t.expect.date);
      expect(g!.reference).toBe(t.expect.reference);
      if (t.expect.time) expect(g!.time).toBe(t.expect.time);
    });
  }
});

describe("templates do not cross-match", () => {
  // A template matching another bank's wording would read one bank's
  // fields with another bank's meaning — the name as a VPA, say.
  for (const t of ALERT_TEMPLATES)
    for (const other of ALERT_TEMPLATES)
      if (other.id !== t.id)
        it(`${t.id} ignores ${other.id}`, () => {
          expect(t.pattern.test(normaliseAlertText(other.sample))).toBe(false);
        });
});

describe("template registry integrity", () => {
  it("has unique ids", () => {
    const ids = ALERT_TEMPLATES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("names a real bank on every template", () => {
    for (const t of ALERT_TEMPLATES)
      expect(BANKS.map((b) => b.id), t.id).toContain(t.bank);
  });

  it("gives a time group to every second-precision template", () => {
    for (const t of ALERT_TEMPLATES)
      if (t.precision === "second") expect(t.expect.time, t.id).toBeTruthy();
  });

  it("records at least one source for every template", () => {
    for (const t of ALERT_TEMPLATES) expect(t.sources.length, t.id).toBeGreaterThan(0);
  });

  it("uses synthetic references in samples, never a real one", () => {
    // Samples are committed. They carry real structure and fake values.
    for (const t of ALERT_TEMPLATES) expect(t.expect.reference, t.id).toBe("123456789012");
  });
});

describe("strength", () => {
  it("is decisive only for a VPA template that is not single-source", () => {
    for (const t of ALERT_TEMPLATES) {
      const decisive = t.payee === "vpa" && t.provenance !== "single-source";
      expect(strengthOf(t), t.id).toBe(decisive ? "decisive" : "supporting");
    }
  });

  it("rates the banks as the research found them", () => {
    expect(bankReadiness("hdfc")).toBe("decisive");
    // Common ICICI wording names the merchant; the VPA wording is single-source.
    expect(bankReadiness("icici")).toBe("supporting");
    // Axis names the merchant in the 4th segment of UPI/P2M/<ref>/<name>.
    expect(bankReadiness("axis")).toBe("supporting");
    expect(bankReadiness("sbi")).toBe("supporting");
    expect(bankReadiness("kotak")).toBe("unsupported");
  });

  it("never rates a name-only template decisive", () => {
    for (const t of ALERT_TEMPLATES)
      if (t.payee === "name") expect(strengthOf(t), t.id).toBe("supporting");
  });
});

describe("senderAddress and bankForSender", () => {
  it("reads a display-name header and a bare address", () => {
    expect(senderAddress("HDFC Bank InstaAlerts <alerts@hdfcbank.bank.in>")).toBe(
      "alerts@hdfcbank.bank.in",
    );
    expect(senderAddress("  ALERTS@HDFCBANK.BANK.IN ")).toBe("alerts@hdfcbank.bank.in");
  });

  it("refuses a header naming two addresses", () => {
    expect(senderAddress("<alerts@hdfcbank.bank.in> <x@evil.com>")).toBeNull();
  });

  it("matches the bank exactly, legacy and .bank.in alike", () => {
    expect(bankForSender("alerts@hdfcbank.bank.in")?.id).toBe("hdfc");
    expect(bankForSender("alerts@hdfcbank.net")?.id).toBe("hdfc");
    expect(bankForSender("Axis Bank Alerts <alerts@axis.bank.in>")?.id).toBe("axis");
  });

  it("refuses look-alike senders that a substring match would accept", () => {
    // One parser we studied matched with includes(); two carry these as
    // spoofing fixtures. Each CONTAINS a genuine address.
    expect(bankForSender("alerts@hdfcbank.net.evil.com")).toBeNull();
    expect(bankForSender("alerts@icicibank.com.phish.in")).toBeNull();
    expect(bankForSender("xalerts@hdfcbank.bank.in")).toBeNull();
  });
});

describe("normaliseAlertText", () => {
  it("flattens a table so a label and its value meet", () => {
    const html =
      "<table><tr><td>Amount Debited:</td></tr><tr><td>INR 299.00</td></tr></table>";
    expect(normaliseAlertText(html)).toBe("Amount Debited: INR 299.00");
  });

  it("decodes the entities alerts use, including the rupee sign", () => {
    expect(normaliseAlertText("Date &amp; Time&nbsp;&#8377;500")).toBe("Date & Time ₹500");
  });

  it("decodes &amp; last, so it is never decoded twice", () => {
    expect(normaliseAlertText("&amp;lt;b&amp;gt;")).toBe("&lt;b&gt;");
  });

  it("drops style and script content entirely", () => {
    expect(normaliseAlertText("<style>.x{}</style>hi<script>bad()</script>")).toBe("hi");
  });
});

describe("parseAlert", () => {
  const hdfc = ALERT_TEMPLATES.find((t) => t.id === "hdfc.upi-debit.v1")!;
  const axis = ALERT_TEMPLATES.find((t) => t.id === "axis.upi-debit.v1")!;

  it("reads an HDFC alert end to end", () => {
    const r = parseAlert({ from: "alerts@hdfcbank.bank.in", body: hdfc.sample });
    expect(r).toMatchObject({
      ok: true,
      bank: "hdfc",
      template: "hdfc.upi-debit.v1",
      payee: "swiggyupi@axb",
      payeeKind: "vpa",
      precision: "day",
      strength: "decisive",
      paidAt: Date.UTC(2026, 9, 15),
    });
  });

  it("reads an Axis alert wrapped in HTML, with its IST time", () => {
    const html = `<html><body><p>${axis.sample.replace(/\n/g, "<br>")}</p></body></html>`;
    const r = parseAlert({ from: "Axis Bank Alerts <alerts@axis.bank.in>", body: html });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.payee).toBe("ZEPTO MARKETPLACE");
      expect(r.precision).toBe("second");
      // 13:05:47 IST on 20 Nov 2026 is 07:35:47 UTC.
      expect(r.paidAt).toBe(Date.parse("2026-11-20T07:35:47Z"));
      expect(r.strength).toBe("supporting");
    }
  });

  it("takes the bank from the sender, never the body", () => {
    // HDFC wording from a non-bank sender is not an HDFC alert.
    const r = parseAlert({ from: "promo@shop.example", body: hdfc.sample });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/not a known bank alert sender/);
  });

  it("refuses HDFC wording sent from an Axis address", () => {
    const r = parseAlert({ from: "alerts@axis.bank.in", body: hdfc.sample });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/none of its 1 known templates match/);
  });

  it("explains a bank with no template", () => {
    // Kotak has no known sender, so the clearest failure is the sender.
    const r = parseAlert({ from: "alerts@kotak.example", body: "anything" });
    expect(r.ok).toBe(false);
  });

  it("says a matched alert's date is unreadable rather than guessing", () => {
    const bad = hdfc.sample.replace("15-10-26", "31-02-26");
    const r = parseAlert({ from: "alerts@hdfcbank.bank.in", body: bad });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/date "31-02-26" is unreadable/);
  });

  it("does not read a credit as a debit", () => {
    const credit =
      "Rs. 15000.00 is successfully credited to your account **7788 by VPA " +
      "rahul.k@okaxis RAHUL KUMAR on 19-11-26. Your UPI transaction reference " +
      "number is 123456789012.";
    expect(parseAlert({ from: "alerts@hdfcbank.bank.in", body: credit }).ok).toBe(false);
  });

  it("reads a masked VPA as masked, and never as decisive", () => {
    const body = hdfc.sample.replace("swiggyupi@axb", "******4321@axl");
    expect(parseAlert({ from: "alerts@hdfcbank.bank.in", body })).toMatchObject({
      ok: true,
      payee: "******4321@axl",
      payeeKind: "masked-vpa",
      strength: "supporting",
    });
  });

  it("does not read a star inside a VPA as a mask", () => {
    // A prover hiding bytes mid-VPA must not produce a payee at all.
    const body = hdfc.sample.replace("swiggyupi@axb", "swig**upi@axb");
    expect(parseAlert({ from: "alerts@hdfcbank.bank.in", body }).ok).toBe(false);
  });

  it("covers every bank that has a template", () => {
    for (const b of BANKS)
      if (templatesFor(b.id).length) expect(b.senders.length, b.id).toBeGreaterThan(0);
  });
});
