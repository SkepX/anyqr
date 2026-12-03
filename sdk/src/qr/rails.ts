/**
 * The ten corridors anyqr settles, and how to read a QR for each.
 *
 * HOW A RAIL IS IDENTIFIED. By the scheme's own GUI in the merchant-account
 * template where we know it (`br.gov.bcb.pix`, PromptPay's AID, QR Ph's
 * `ph.ppmi.p2m`, and so on, see `schemes.ts`). A code from a country we
 * serve whose template we do not recognise still resolves, by the country
 * code in tag 58, and is marked "convention" so nothing downstream treats
 * its identifier as certain.
 *
 * A NOTE ON CONFIDENCE. The TLV layer, the CRC and the standard fields
 * (currency, amount, merchant name, country) are fully specified by EMVCo
 * and exercised by the tests. What varies per scheme is WHICH fields of
 * the merchant-account template name the payee. `schemes.ts` holds a rule
 * per scheme, each checked against that scheme's documents and against
 * real payloads. `accountConfidence` says which corridors have such a
 * rule; a parsed code's own `confidence` says whether a rule matched it.
 */
import {
  EMV_TAG,
  alphaCurrency,
  crcValid,
  looksEmvco,
  merchantAccounts,
  parseTlv,
  tlvGet,
  type TlvField,
} from "./emvco.js";
import { schemePayee } from "./schemes.js";

export type Rail =
  | "UPI"
  | "PIX"
  | "QRIS"
  | "VietQR"
  | "PromptPay"
  | "QRPh"
  | "Yape"
  | "Nequi"
  | "DeUna"
  | "MercadoPago";

export interface Corridor {
  rail: Rail;
  /** ISO 3166-1 alpha-2. */
  country: string;
  /** ISO 4217 alpha the corridor settles in. */
  currency: string;
  countryName: string;
}

/** The ten launch corridors. */
export const CORRIDORS: readonly Corridor[] = [
  { rail: "UPI", country: "IN", currency: "INR", countryName: "India" },
  { rail: "PIX", country: "BR", currency: "BRL", countryName: "Brazil" },
  { rail: "QRIS", country: "ID", currency: "IDR", countryName: "Indonesia" },
  { rail: "VietQR", country: "VN", currency: "VND", countryName: "Vietnam" },
  { rail: "PromptPay", country: "TH", currency: "THB", countryName: "Thailand" },
  { rail: "QRPh", country: "PH", currency: "PHP", countryName: "Philippines" },
  { rail: "Yape", country: "PE", currency: "PEN", countryName: "Peru" },
  { rail: "Nequi", country: "CO", currency: "COP", countryName: "Colombia" },
  { rail: "DeUna", country: "EC", currency: "USD", countryName: "Ecuador" },
  { rail: "MercadoPago", country: "AR", currency: "ARS", countryName: "Argentina" },
];

export const corridorOfCountry = (country: string): Corridor | null =>
  CORRIDORS.find((c) => c.country === country.toUpperCase()) ?? null;

export const corridorOfRail = (rail: Rail): Corridor =>
  CORRIDORS.find((c) => c.rail === rail)!;

/**
 * Whether each corridor's codes are read by a rule of their own.
 *
 * "verified" means `schemes.ts` (or, for UPI and DeUna, the link reader
 * below) has a rule for the scheme, checked against its documents where
 * they are public and against real payloads whose checksums verify.
 * "convention" means only the generic EMVCo reading exists. The basis for
 * each is beside it, because they are not all the same strength.
 */
export const accountConfidence: Record<Rail, "verified" | "convention"> = {
  UPI: "verified", // NPCI's own link format
  PIX: "verified", // Banco Central do Brasil, BR Code
  QRIS: "verified", // Bank Indonesia's SNAP API and four providers' references (ASPI's spec is not public)
  VietQR: "verified", // NAPAS QR Code Format v1.5.2
  PromptPay: "verified", // Bank of Thailand, Thai QR Payment
  QRPh: "verified", // PayMongo's API reference and real codes (PPMI's spec is not public)
  Yape: "verified", // real Yape and Plin codes (BCRP's technical note is reserved)
  Nequi: "verified", // EASPBV industry standard v1.5, which Bre-B reuses
  DeUna: "verified", // pagar.deuna.app links (Ecuador has published no national QR standard yet)
  MercadoPago: "verified", // BCRA Transferencias 3.0
};

/** A QR code anyqr can act on. */
export interface ParsedQr {
  rail: Rail;
  /**
   * Who is paid: a VPA, a Pix key, a scheme's merchant number or token.
   * Only on UPI is this enough to pay with. Elsewhere the merchant scans
   * `raw`, the shop's own code, and this is what both sides are shown.
   */
  paymentAddress: string;
  payeeName?: string;
  /** Amount in major units, when the QR fixes one (a dynamic QR). */
  amount?: number;
  /** ISO 4217 alpha. */
  currency: string;
  country: string;
  /** False when the QR fixes an amount — the user cannot choose one. */
  userEntersAmount: boolean;
  /** Whether tag 63's checksum verified. Always true for a link (UPI, DeUna): no CRC. */
  checksumValid: boolean;
  /**
   * How a merchant pays this shop. "address": `paymentAddress` is enough
   * (a UPI link's VPA, which any UPI app accepts typed or rebuilt into a
   * code). "scan": the merchant must scan `raw`, the shop's own code,
   * because the identifier inside is not one a bank app accepts typed.
   * Every EMVCo code is "scan", an Indian Bharat QR included.
   */
  payBy: "address" | "scan";
  /**
   * What `paymentAddress` is, in words: "Pix key", "PromptPay mobile",
   * "acquirer and merchant ID". Absent when no scheme rule matched.
   */
  addressKind?: string;
  /**
   * How the payment address was located: "verified" when a scheme's own
   * rule read it, "convention" when the generic reading had to.
   */
  confidence: "verified" | "convention";
  raw: string;
}

/* ------------------------------------------------------------------ */
/* UPI — a URI, not EMVCo                                             */
/* ------------------------------------------------------------------ */

/**
 * UPI QRs are `upi://pay?pa=…&pn=…&am=…&cu=INR&tn=…`.
 *
 * `pa` (the virtual payment address) is the only required field for us:
 * without it there is nothing to pay.
 */
export function parseUpi(text: string): ParsedQr | null {
  const trimmed = text.trim();
  if (!/^upi:\/\/pay\?/i.test(trimmed)) return null;
  let params: URLSearchParams;
  try {
    params = new URL(trimmed).searchParams;
  } catch {
    return null;
  }
  const pa = params.get("pa");
  if (!pa) return null;
  const am = params.get("am");
  const amount = am !== null && am !== "" && Number.isFinite(Number(am))
    ? Number(am)
    : undefined;
  return {
    rail: "UPI",
    paymentAddress: pa,
    payeeName: params.get("pn") ?? undefined,
    amount,
    currency: params.get("cu")?.toUpperCase() || "INR",
    country: "IN",
    userEntersAmount: amount === undefined,
    checksumValid: true, // UPI URIs carry no checksum
    payBy: "address",
    confidence: accountConfidence.UPI,
    raw: trimmed,
  };
}

/* ------------------------------------------------------------------ */
/* DeUna: a link, not EMVCo                                           */
/* ------------------------------------------------------------------ */

/**
 * A DeUna (Banco Pichincha) code is a link,
 * `https://pagar.deuna.app/<slug>/merchant?id=<handle>`, that the DeUna
 * app opens when it scans it. There is nothing to read but the handle:
 * no amount, no name, no checksum. Ecuador's central bank has announced a
 * national QR standard and not yet published it.
 *
 * Only that exact host over https is accepted. The merchant is shown this
 * link as a code to scan, so a look-alike host must not get through.
 */
export function parseDeuna(text: string): ParsedQr | null {
  const trimmed = text.trim();
  if (!/^https:\/\/pagar\.deuna\.app\//i.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== "pagar.deuna.app") return null;
  if (url.username || url.password || url.port) return null;
  const handle = url.searchParams.get("id") || url.pathname.split("/").filter(Boolean).pop();
  if (!handle) return null;
  return {
    rail: "DeUna",
    paymentAddress: handle,
    addressKind: "DeUna code",
    currency: "USD",
    country: "EC",
    userEntersAmount: true,
    checksumValid: true, // a link carries no checksum
    payBy: "scan",
    confidence: accountConfidence.DeUna,
    raw: trimmed,
  };
}

/* ------------------------------------------------------------------ */
/* EMVCo rails                                                        */
/* ------------------------------------------------------------------ */

/**
 * The generic reading, for a template no scheme rule recognises: subtag 01
 * of the lowest-numbered template, or the template's own value where it
 * has no inner TLV. Right for the schemes that follow the common
 * convention and a guess for the rest, so its result is always marked
 * "convention".
 */
function conventionalIdentifier(accounts: TlvField[]): string | undefined {
  const template = [...accounts].sort((a, b) => Number(a.tag) - Number(b.tag))[0];
  if (!template) return undefined;
  const inner = parseTlv(template.value);
  if (!inner) return template.value || undefined;
  return tlvGet(inner, "01") ?? (template.value || undefined);
}

export function parseEmvco(text: string): ParsedQr | null {
  const payload = text.trim();
  if (!looksEmvco(payload)) return null;
  const fields = parseTlv(payload);
  if (!fields) return null;

  // A format indicator of "01" is the only version EMVCo has defined.
  if (tlvGet(fields, EMV_TAG.FORMAT) !== "01") return null;

  const country = tlvGet(fields, EMV_TAG.COUNTRY)?.toUpperCase();
  const accounts = merchantAccounts(fields);
  if (!accounts.length) return null;

  // A scheme that names itself decides the rail and where its payee is;
  // otherwise the country decides the rail and the generic reading applies.
  const known = schemePayee(accounts, country);
  const corridor = known
    ? corridorOfRail(known.rail)
    : country
      ? corridorOfCountry(country)
      : null;
  if (!corridor) return null;
  const paymentAddress = known?.address ?? conventionalIdentifier(accounts);
  if (!paymentAddress) return null;

  // Tag 53 is authoritative where present; otherwise the corridor's own
  // currency. A code we do not settle is a refusal, not a guess.
  const numeric = tlvGet(fields, EMV_TAG.CURRENCY);
  const currency = numeric ? alphaCurrency(numeric) : corridor.currency;
  if (!currency) return null;

  const name = tlvGet(fields, EMV_TAG.MERCHANT_NAME) || undefined;
  const amountStr = tlvGet(fields, EMV_TAG.AMOUNT);
  const amount =
    amountStr && Number.isFinite(Number(amountStr)) && Number(amountStr) > 0
      ? Number(amountStr)
      : undefined;

  return {
    rail: corridor.rail,
    paymentAddress,
    // A scheme's filler ("YAPERO" on every personal Yape code) is not a name.
    payeeName: known?.placeholderNames?.includes(name ?? "") ? undefined : name,
    amount,
    currency,
    country: corridor.country,
    userEntersAmount: amount === undefined,
    checksumValid: crcValid(payload),
    payBy: "scan",
    addressKind: known?.kind,
    confidence: known ? "verified" : "convention",
    raw: payload,
  };
}

/* ------------------------------------------------------------------ */

/**
 * Read any QR anyqr supports.
 *
 * Returns null for anything else — a wifi code, a URL, a damaged scan —
 * which the scanner treats as "keep looking" rather than an error.
 */
export function parseQr(text: string): ParsedQr | null {
  return parseUpi(text) ?? parseDeuna(text) ?? parseEmvco(text);
}
