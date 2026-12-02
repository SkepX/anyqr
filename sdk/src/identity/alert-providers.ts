/**
 * The Reclaim providers that prove a bank alert, and how to read a proof.
 *
 * A provider proves raw text from one page — the alert as the bank wrote
 * it, and the address Gmail says sent it — and nothing more. Reading that
 * text is `parseAlert`'s job, with the same templates and tests as every
 * other alert. A bank rewording its alert is then a template change, not
 * a new provider, as long as the page around the text holds.
 *
 * The matchers are copied here verbatim from the published version, so a
 * reviewer can read exactly what the attestor checks and the tests can
 * attack it. Reclaim holds the live copy; a new version there is a new
 * entry here.
 */
import { BANKS } from "./banks.js";
import { parseAlert, type ParsedAlert } from "./bank-alerts.js";

export interface ResponseMatch {
  type: "regex" | "contains";
  value: string;
}

export interface AlertProvider {
  providerId: string;
  /** The published version these matchers were copied from. */
  version: string;
  bank: string;
  url: string;
  responseMatches: readonly ResponseMatch[];
  /** The alert a proof carries, rebuilt for `parseAlert`. Null if incomplete. */
  toAlert(params: Readonly<Record<string, string | undefined>>): { from: string; body: string } | null;
}

/**
 * HDFC's UPI debit alert, read from Gmail's print view of one message.
 *
 * Each match closes a specific forgery. All three were tried against the
 * attestor's own matching rules — see alert-providers.test.ts.
 *
 * `^HTTP/1.1 2xx`. When a client reports a protocol version older than
 * 3.2.0, the attestor deletes every run of three or more hidden bytes and
 * strips the headers before matching. Hidden bytes then vanish instead of
 * reading as `*`, so a sender of `alerts@hdfcbank.bank.in.evil.com` who
 * hides `.evil.com` reads as HDFC. Requiring the status line at the very
 * start fails in exactly that mode (the flags are `sgi`, so `^` is the
 * start of the response, not of a line).
 *
 * `1 message` … `class="message"`. Gmail rewrites every class inside an
 * email body to `m_<id>…`, so `class="message"` can only be Gmail's own
 * header, and "1 message" means the page holds one sender and one body:
 * the alert text below can only have come from that sender.
 *
 * `</b>&lt;address&gt;`. The sender is the address Gmail prints in angle
 * brackets, NOT the bold display name before it, which any sender sets to
 * anything — Reclaim's own generated draft read the display name. The
 * display name may hold no `*`, so hidden bytes cannot stretch across it.
 *
 * What the proof does NOT check is that the sender is HDFC: it extracts
 * whoever sent the message. `alertFromProof` refuses anything but an
 * exact HDFC sender, through `parseAlert`. HDFC publishes DMARC
 * `p=reject`, so Gmail refuses mail forging that address in the first
 * place.
 */
const HDFC_GMAIL: AlertProvider = {
  providerId: "a3b4fa2c-7025-49f8-af66-b5b0b74c5085",
  version: "0.1.1",
  bank: "hdfc",
  url:
    "https://mail.google.com/mail/u/{{URL_u}}/?ik={{URL_ik}}&view=pt&search=all" +
    "&permthid=thread-f%3A{{URL_thread}}&simpl=msg-f%3A{{URL_msg}}",
  responseMatches: [
    { type: "regex", value: String.raw`^HTTP/1\.1 2\d\d ` },
    {
      type: "regex",
      value:
        String.raw`color=#777>1 message</font></td></tr></table><hr><table width=100% cellpadding=0 cellspacing=0 border=0 class="message"><tr><td><font size=-1><b>[^<*]{1,100}</b>&lt;(?<sender>[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+)&gt;</font>`,
    },
    {
      type: "regex",
      value:
        String.raw`Greetings from HDFC Bank!<br><br>(?<alert_text>Rs\.[^<]{20,300}?)<br><br>UPI transaction reference no\.: (?<upi_ref>\d{12})\.`,
    },
  ],
  // The reference sits in its own paragraph on the page; put it back
  // where hdfc.upi-debit.v1 expects it.
  toAlert: (p) =>
    p.sender && p.alert_text && p.upi_ref
      ? { from: p.sender, body: `${p.alert_text} UPI transaction reference no.: ${p.upi_ref}.` }
      : null,
};

export const ALERT_PROVIDERS: readonly AlertProvider[] = [HDFC_GMAIL];

export const alertProviderById = (id: string): AlertProvider | undefined =>
  ALERT_PROVIDERS.find((p) => p.providerId === id);

/**
 * Read the alert a Reclaim proof carries.
 *
 * `params` is the proof's extracted parameters. The result is what
 * `parseAlert` would say about the same alert, so a proof and a pasted
 * alert are judged by one set of templates — and a proof whose sender is
 * not exactly the provider's bank is refused here.
 */
export function alertFromProof(
  providerId: string,
  params: Readonly<Record<string, string | undefined>>,
): ParsedAlert {
  const provider = alertProviderById(providerId);
  if (!provider)
    return { ok: false, bank: null, reason: `provider ${providerId} does not prove a bank alert` };

  const alert = provider.toAlert(params);
  if (!alert)
    return {
      ok: false,
      bank: provider.bank,
      reason: "the proof is missing the alert's sender, text or reference",
    };

  const parsed = parseAlert(alert);
  if (parsed.ok && parsed.bank !== provider.bank)
    return {
      ok: false,
      bank: parsed.bank,
      reason: `a ${parsed.bank} alert cannot be proven through the ${provider.bank} provider`,
    };
  return parsed;
}

/** Every bank's provider must be one this file can read. */
export const unreadableProviders = (): string[] =>
  BANKS.filter((b) => b.providerId !== null && alertProviderById(b.providerId)?.bank !== b.id).map(
    (b) => b.id,
  );
