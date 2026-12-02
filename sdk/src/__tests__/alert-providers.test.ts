import { describe, expect, it } from "vitest";
import {
  ALERT_PROVIDERS,
  BANKS,
  alertFromProof,
  alertProviderById,
  unreadableProviders,
} from "../index.js";

const hdfc = alertProviderById("a3b4fa2c-7025-49f8-af66-b5b0b74c5085")!;

/**
 * The attestor's matching, as attestor-core does it: each match is a regex
 * with flags `sgi` run over the revealed response, hidden bytes reading as
 * `*`, and its named groups become the proof's parameters.
 */
function attest(res: string): Record<string, string> | null {
  const params: Record<string, string> = {};
  for (const m of hdfc.responseMatches) {
    const r = new RegExp(m.value, "sgi").exec(res);
    if (!r) return null;
    Object.assign(params, r.groups);
  }
  return params;
}

/** Older clients: runs of 3+ hidden bytes are deleted and headers dropped. */
const oldMode = (res: string) =>
  res.slice(res.indexOf("\r\n\r\n") + 4).replace(/\*{3,}/g, "");

/** Hide [from, to) the way a prover does. */
const hide = (s: string, from: number, to: number) =>
  s.slice(0, from) + "*".repeat(to - from) + s.slice(to);

const HEAD = "HTTP/1.1 200 OK\r\ncontent-type: text/html; charset=UTF-8\r\n\r\n";

/** Gmail's print view, structure as captured, values synthetic. */
function printView(opts: { count?: number; from: string; name: string; body: string }) {
  const n = opts.count ?? 1;
  return (
    HEAD +
    `<html><body><div class="bodycontainer"><hr><div class="maincontent"><table width=100% cellpadding=0 cellspacing=0 border=0><tr><td><font size=+1><b>❗ You have done a UPI txn. Check details!</b></font><br>` +
    `<font size=-1 color=#777>${n} message${n > 1 ? "s" : ""}</font></td></tr></table><hr>` +
    `<table width=100% cellpadding=0 cellspacing=0 border=0 class="message"><tr><td><font size=-1><b>${opts.name}</b>&lt;${opts.from}&gt;</font></td><td align=right><font size=-1>27 November 2026 at 01:48</font>` +
    `<tr><td colspan=2 style="padding-bottom: 4px;"><font size=-1 class="recipient"><div>To: someone@gmail.com</div></font>` +
    `<tr><td colspan=2><table><tr><td class="m_7570913051843270342td">${opts.body}</td></tr></table></table></div></div></body></html>`
  );
}

const alertBody = (vpa: string) =>
  "Dear Customer,<br><br>Greetings from HDFC Bank!<br><br>Rs.190.37 is debited from your " +
  `account ending 1234 towards VPA ${vpa} (SHOP OWNER) on 27-11-26.<br><br>` +
  "UPI transaction reference no.: 123456789012.<br><br>If you did not authorize this transaction";

const HDFC_FROM = "alerts@hdfcbank.bank.in";

describe("the HDFC Gmail provider", () => {
  it("proves a genuine alert, and the proof reads as HDFC", () => {
    const params = attest(printView({ from: HDFC_FROM, name: `${HDFC_FROM} `, body: alertBody("******4321@axl") }));
    expect(params).toMatchObject({ sender: HDFC_FROM, upi_ref: "123456789012" });
    expect(alertFromProof(hdfc.providerId, params!)).toMatchObject({
      ok: true,
      bank: "hdfc",
      template: "hdfc.upi-debit.v1",
      amount: "190.37",
      payee: "******4321@axl",
      payeeKind: "masked-vpa",
      strength: "supporting",
      reference: "123456789012",
      paidAt: Date.UTC(2026, 10, 27),
    });
  });

  it("is decisive when the alert shows the VPA in full", () => {
    const params = attest(printView({ from: HDFC_FROM, name: "HDFC", body: alertBody("swiggyupi@axb") }));
    expect(alertFromProof(hdfc.providerId, params!)).toMatchObject({
      ok: true,
      payeeKind: "vpa",
      strength: "decisive",
    });
  });

  it("reads the sender from the address, so a spoofed display name is caught", () => {
    // The proof is valid — it truthfully says who sent the message.
    const params = attest(printView({ from: "attacker@gmail.com", name: `${HDFC_FROM} `, body: alertBody("swiggyupi@axb") }));
    expect(params?.sender).toBe("attacker@gmail.com");
    const r = alertFromProof(hdfc.providerId, params!);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/not a known bank alert sender/);
  });

  it("cannot hide a suffix off a look-alike sender, in either attestor mode", () => {
    const page = printView({ from: `${HDFC_FROM}.evil.com`, name: "HDFC", body: alertBody("swiggyupi@axb") });
    const at = page.indexOf(".evil.com");
    const hidden = hide(page, at, at + ".evil.com".length);
    expect(attest(hidden)).toBeNull();
    // Without the status-line match this one would pass as HDFC.
    expect(attest(oldMode(hidden))).toBeNull();
  });

  it("cannot splice Gmail's header onto a header forged in the body", () => {
    const forged = `<font size=-1><b>${HDFC_FROM} </b>&lt;${HDFC_FROM}&gt;</font>`;
    const page = printView({ from: "attacker@gmail.com", name: "Eve", body: forged + alertBody("swiggyupi@axb") });
    const from = page.indexOf("<b>Eve") + 3;
    const to = page.indexOf(`${HDFC_FROM} </b>`);
    expect(attest(hide(page, from, to))).toBeNull();
    expect(attest(oldMode(hide(page, from, to)))).toBeNull();
  });

  it("refuses a page holding more than one message", () => {
    expect(attest(printView({ count: 2, from: HDFC_FROM, name: "HDFC", body: alertBody("swiggyupi@axb") }))).toBeNull();
  });

  it("ignores a Gmail header copied into an email body", () => {
    // Gmail prefixes body classes, so the copy cannot say class="message";
    // the real header — the attacker's — is the one read.
    const inner = printView({ from: HDFC_FROM, name: "HDFC", body: "" })
      .slice(HEAD.length)
      .replace('class="message"', 'class="m_99message"');
    const params = attest(printView({ from: "attacker@gmail.com", name: "Eve", body: inner + alertBody("swiggyupi@axb") }));
    expect(params?.sender).toBe("attacker@gmail.com");
  });

  it("degrades, never upgrades, when the prover hides part of the VPA", () => {
    const page = printView({ from: HDFC_FROM, name: "HDFC", body: alertBody("swiggyupi@axb") });
    // Hiding the start of a full VPA turns it into a masked one…
    const at = page.indexOf("swiggyupi");
    const masked = alertFromProof(hdfc.providerId, attest(hide(page, at, at + 5))!);
    expect(masked).toMatchObject({ ok: true, payeeKind: "masked-vpa", strength: "supporting" });
    // …and a star anywhere else is not a VPA at all.
    const mid = page.indexOf("yupi");
    const r = alertFromProof(hdfc.providerId, attest(hide(page, mid, mid + 2))!);
    expect(r.ok).toBe(false);
  });

  it("reports a proof missing a field rather than guessing", () => {
    const r = alertFromProof(hdfc.providerId, { sender: HDFC_FROM, alert_text: "Rs.1.00" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/missing/);
  });

  it("refuses a provider it does not know", () => {
    expect(alertFromProof("00000000-0000-4000-8000-000000000000", {}).ok).toBe(false);
  });
});

describe("provider registry", () => {
  it("can read every bank's provider", () => {
    expect(unreadableProviders()).toEqual([]);
    expect(BANKS.find((b) => b.id === "hdfc")?.providerId).toBe(hdfc.providerId);
  });

  it("has unique provider ids", () => {
    const ids = ALERT_PROVIDERS.map((p) => p.providerId);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
