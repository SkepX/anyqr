/**
 * Where each national scheme names the payee.
 *
 * EMVCo fixes the envelope (TLV, checksum, currency, country) and leaves
 * the merchant-account templates to each scheme. The generic reading, "the
 * lowest template, subtag 01", is right for Pix and wrong for most of the
 * others: QR Ph puts the receiving bank's BIC there, VietQR a nested
 * template, Argentina the acquirer's point-of-sale link, and Yape has no
 * subtags at all. Each rule below was checked against the scheme's own
 * documents where they are public, and against real payloads whose
 * checksums verify; `qr-schemes.test.ts` carries those payloads and where
 * each came from.
 *
 * What this identifier is for: showing the buyer who they are paying, and
 * the merchant who their bank app should name. It is NOT what moves the
 * money. On every rail but UPI the merchant scans the shop's own code,
 * which travels with the order, and their bank reads these fields itself.
 * Several of these identifiers cannot be typed into a bank app at all (a
 * QRIS merchant number, a Yape token), which is why the code travels.
 */
import { parseTlv, tlvGet, type TlvField } from "./emvco.js";
import type { Rail } from "./rails.js";

export interface SchemePayee {
  rail: Rail;
  /** The payee, in the form a person would recognise. */
  address: string;
  /** What `address` is: "Pix key", "PromptPay mobile", "bank and account". */
  kind: string;
  /**
   * Merchant names (tag 59) that are the scheme's filler, not the payee's
   * name: every personal Yape code says "YAPERO".
   */
  placeholderNames?: readonly string[];
}

/** A merchant-account template, opened. */
interface Template {
  tag: string;
  value: string;
  /** Its inner fields; empty when the value is not itself TLV. */
  inner: TlvField[];
  /** Subtag 00, lower-cased; "" when absent. */
  gui: string;
}

type Found = Omit<SchemePayee, "rail"> | null;

interface Scheme {
  rail: Rail;
  /**
   * The payee, if this scheme's template is in the code. `country` is tag
   * 58, for the schemes whose templates do not name themselves.
   */
  payee(templates: Template[], country: string | undefined): Found;
}

const join = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(":");
const sub = (t: Template | undefined, id: string) => (t ? tlvGet(t.inner, id) : undefined);
const byGui = (ts: Template[], test: (gui: string) => boolean) => ts.find((t) => test(t.gui));
const HEX32 = /^[0-9a-f]{32}$/i;

/** `0066812345678` is how PromptPay writes the Thai mobile `0812345678`. */
const thaiMobile = (v: string) => (/^0066\d{9}$/.test(v) ? `0${v.slice(4)}` : v);

const SCHEMES: readonly Scheme[] = [
  {
    // Brazil. Banco Central do Brasil, BR Code: 01 is the Pix key on a
    // static code; a dynamic code carries its payload location in 25.
    rail: "PIX",
    payee: (ts) => {
      const t = byGui(ts, (g) => g === "br.gov.bcb.pix");
      const key = sub(t, "01");
      if (key) return { address: key, kind: "Pix key" };
      const url = sub(t, "25");
      return url ? { address: url, kind: "Pix payment link" } : null;
    },
  },
  {
    // Thailand. Bank of Thailand, Thai QR Payment, tag 29 "credit transfer
    // with PromptPay ID": exactly one of 01 mobile, 02 national or tax id,
    // 03 e-wallet id is present (04, a bank account, is reserved).
    rail: "PromptPay",
    payee: (ts) => {
      const t = byGui(ts, (g) => g === "a000000677010111");
      const mobile = sub(t, "01");
      if (mobile) return { address: thaiMobile(mobile), kind: "PromptPay mobile" };
      const id = sub(t, "02");
      if (id) return { address: id, kind: "PromptPay national or tax ID" };
      const wallet = sub(t, "03");
      if (wallet) return { address: wallet, kind: "PromptPay e-wallet ID" };
      const account = sub(t, "04");
      return account ? { address: account, kind: "PromptPay bank account" } : null;
    },
  },
  {
    // Thailand, tag 30 "bill payment" (domestic and cross-border AIDs):
    // the biller id means nothing without reference 1, and reference 2
    // when the biller uses one.
    rail: "PromptPay",
    payee: (ts) => {
      const t = byGui(ts, (g) => g === "a000000677010112" || g === "a000000677012006");
      const biller = sub(t, "01");
      const ref1 = sub(t, "02");
      if (!biller || !ref1) return null;
      return { address: join(biller, ref1, sub(t, "03")), kind: "PromptPay biller and references" };
    },
  },
  {
    // Philippines, InstaPay person-to-person QR (tag 27). 01 is the
    // receiving institution's BIC, never the payee; 04 is the account at
    // that institution (05, a mobile, when there is no 04). PPMI's field
    // specification is not public: this follows PayMongo's API reference.
    rail: "QRPh",
    payee: (ts) => {
      const t = byGui(ts, (g) => g === "com.p2pqrpay");
      const bic = sub(t, "01");
      const account = sub(t, "04") ?? sub(t, "05");
      return bic && account ? { address: join(bic, account), kind: "bank and account" } : null;
    },
  },
  {
    // Philippines, QR Ph person-to-merchant (tag 28, `ph.ppmi.p2m` and its
    // siblings). 01 is the acquirer's BIC, 03 the merchant id it assigned.
    rail: "QRPh",
    payee: (ts) => {
      const t = byGui(ts, (g) => g.startsWith("ph.ppmi."));
      const bic = sub(t, "01");
      const merchant = sub(t, "03");
      return bic && merchant ? { address: join(bic, merchant), kind: "acquirer and merchant ID" } : null;
    },
  },
  {
    // Vietnam. NAPAS, "QR Code Format" v1.5.2: tag 38, AID A000000727.
    // Subtag 01 is itself a template: 00 the beneficiary bank's BIN, 01
    // the account, card or merchant id, which one being told by the
    // service code in 02 (absent means a merchant payment).
    rail: "VietQR",
    payee: (ts) => {
      const t = byGui(ts, (g) => g === "a000000727");
      const beneficiary = parseTlv(sub(t, "01") ?? "");
      const bin = beneficiary && tlvGet(beneficiary, "00");
      const id = beneficiary && tlvGet(beneficiary, "01");
      if (!bin || !id) return null;
      const service = sub(t, "02");
      const kind =
        service === "QRIBFTTA"
          ? "bank and account"
          : service === "QRIBFTTC"
            ? "bank and card"
            : "bank and merchant ID";
      return { address: join(bin, id), kind };
    },
  },
  {
    // Indonesia. The acquirer's template (26 to 45, its own reverse-domain
    // GUI) holds the merchant PAN in 01, always under the national prefix
    // 9360; tag 51 `ID.CO.QRIS.WWW` holds the NMID in 02, the number
    // printed on the shop's sticker, so that is the one shown. ASPI's
    // payload specification is not public: this follows Bank Indonesia's
    // SNAP API and four payment providers' references, which agree.
    rail: "QRIS",
    payee: (ts, country) => {
      const national = byGui(ts, (g) => g === "id.co.qris.www");
      const acquirer = ts.find(
        (t) =>
          t !== national &&
          Number(t.tag) >= 26 &&
          Number(t.tag) <= 45 &&
          /^9360\d{10,15}$/.test(sub(t, "01") ?? ""),
      );
      if (!national && !(acquirer && country === "ID")) return null;
      const nmid = sub(national, "02");
      if (nmid) return { address: nmid, kind: "QRIS merchant ID (NMID)" };
      const pan = sub(acquirer, "01");
      return pan ? { address: pan, kind: "QRIS merchant PAN" } : null;
    },
  },
  {
    // Colombia. EASPBV "Campos QR Code EMVCo" v1.5, the profile Bre-B
    // reuses. Tag 26 `CO.COM.<network>.LLA` holds the Bre-B key, and the
    // subtag it sits in is the key's type. Read first, as the standard
    // says; a code without one names the shop by its merchant code in
    // tag 50 `CO.COM.<network>.CU`. Tag 49 is the network, never the payee.
    rail: "Nequi",
    payee: (ts) => {
      const key = byGui(ts, (g) => /^co\.com\.[a-z]+\.lla$/.test(g));
      const types: Array<[string, string]> = [
        ["01", "Bre-B key (ID number)"],
        ["02", "Bre-B key (mobile)"],
        ["03", "Bre-B key (email)"],
        ["04", "Bre-B key (alias)"],
        ["05", "Bre-B key (merchant code)"],
      ];
      for (const [id, kind] of types) {
        const value = sub(key, id);
        if (value) return { address: value, kind };
      }
      const code = sub(byGui(ts, (g) => /^co\.com\.[a-z]+\.cu$/.test(g)), "01");
      // App-made codes fill the merchant code with zeros.
      return code && !/^0+$/.test(code) ? { address: code, kind: "merchant code" } : null;
    },
  },
  {
    // Peru, Yape: tag 39 is a bare 32-character token with no subtags and
    // no GUI, an alias the wallet resolves in its own directory. BCRP's
    // technical note is reserved, so this is read from real codes, and a
    // common "Estándar QR Perú" replaces these formats during 2027-28.
    rail: "Yape",
    payee: (ts, country) => {
      const t = ts.find((x) => x.tag === "39" && HEX32.test(x.value));
      return t && country === "PE"
        ? { address: t.value, kind: "Yape code", placeholderNames: ["YAPERO"] }
        : null;
    },
  },
  {
    // Peru, Plin (codes from BBVA and Scotiabank): the template labels
    // itself in 01 and carries the same kind of token in 00.
    rail: "Yape",
    payee: (ts) => {
      const t = ts.find((x) => sub(x, "01") === "Plin Network P2P" && HEX32.test(sub(x, "00") ?? ""));
      return t
        ? { address: sub(t, "00")!, kind: "Plin code", placeholderNames: ["P2P Transfer"] }
        : null;
    },
  },
  {
    // Argentina. BCRA Transferencias 3.0 (Com. "A" 6425 and the CIMPRA
    // bulletins): the template in 26 to 49 names the ACQUIRER, whichever
    // wallet printed the code. The shop is tag 50 (its CUIT, subtag 00)
    // and, when the code carries one, tag 51 (its CBU or CVU, 22 digits).
    // Mercado Pago's codes carry no tag 51; a payer's wallet asks the
    // acquirer for the account when it scans.
    rail: "MercadoPago",
    payee: (ts, country) => {
      if (country !== "AR") return null;
      const account = sub(ts.find((t) => t.tag === "51"), "00");
      if (account && /^\d{22}$/.test(account)) return { address: account, kind: "CBU or CVU" };
      const taxId = sub(ts.find((t) => t.tag === "50"), "00");
      return taxId && /^\d{7,11}$/.test(taxId) ? { address: taxId, kind: "merchant CUIT" } : null;
    },
  },
];

/**
 * The payee named by a recognised scheme, from a payload's merchant-account
 * templates (tags 02 to 51).
 *
 * Templates no scheme recognises, a card network beside the domestic
 * scheme say, are simply not consulted, which is the case the generic
 * "lowest template" rule got wrong.
 */
export function schemePayee(accounts: TlvField[], country?: string): SchemePayee | null {
  const templates: Template[] = accounts.map((a) => {
    const inner = parseTlv(a.value) ?? [];
    return { tag: a.tag, value: a.value, inner, gui: tlvGet(inner, "00")?.toLowerCase() ?? "" };
  });
  for (const scheme of SCHEMES) {
    const found = scheme.payee(templates, country);
    if (found) return { rail: scheme.rail, ...found };
  }
  return null;
}
