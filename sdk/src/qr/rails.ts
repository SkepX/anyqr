/**
 * The ten corridors anyqr settles, and how to read a QR for each.
 *
 * HOW A RAIL IS IDENTIFIED. By the country code in tag 58, not by the
 * scheme's registered GUI. Both are present in a real payload, but the
 * country code is a single standard field every EMVCo QR carries, whereas
 * the GUIs are scheme-specific registry values. Where a GUI is
 * unambiguous and published — `br.gov.bcb.pix` for PIX — it is used as a
 * stronger signal and takes precedence; otherwise the country decides.
 *
 * A NOTE ON CONFIDENCE. The TLV layer, the CRC and the standard fields
 * (currency, amount, merchant name, country) are fully specified by EMVCo
 * and exercised by the tests. What varies per scheme is WHICH subtag of
 * the merchant-account template holds the payable identifier. The generic
 * reader below takes subtag 01 where present, which is the common
 * convention, and falls back to the template's raw value. Before a
 * corridor goes live, that extraction should be checked against real QR
 * codes from that country — `accountConfidence` says which corridors have
 * been so verified, and which are still on the generic convention.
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
 * How the payable identifier is extracted for each corridor.
 *
 * "verified" means checked against real payloads from that scheme's own
 * documentation; "convention" means the generic EMVCo reading, which is
 * correct for the schemes that follow the common subtag-01 convention and
 * needs a real sample to confirm. Surfaced rather than hidden so a
 * corridor is not launched on an unverified assumption.
 */
export const accountConfidence: Record<Rail, "verified" | "convention"> = {
  UPI: "verified", // its own URI scheme, fully specified
  PIX: "verified", // br.gov.bcb.pix, subtag 01 is the Pix key
  QRIS: "convention",
  VietQR: "convention",
  PromptPay: "convention",
  QRPh: "convention",
  Yape: "convention",
  Nequi: "convention",
  DeUna: "convention",
  MercadoPago: "convention",
};

/** A QR code anyqr can act on. */
export interface ParsedQr {
  rail: Rail;
  /** What the merchant pays to: a Pix key, a VPA, a scheme account id. */
  paymentAddress: string;
  payeeName?: string;
  /** Amount in major units, when the QR fixes one (a dynamic QR). */
  amount?: number;
  /** ISO 4217 alpha. */
  currency: string;
  country: string;
  /** False when the QR fixes an amount — the user cannot choose one. */
  userEntersAmount: boolean;
  /** Whether tag 63's checksum verified. Always true for UPI (no CRC). */
  checksumValid: boolean;
  /** How the payment address was located — see `accountConfidence`. */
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
    confidence: accountConfidence.UPI,
    raw: trimmed,
  };
}

/* ------------------------------------------------------------------ */
/* EMVCo rails                                                        */
/* ------------------------------------------------------------------ */

/** The GUI (subtag 00) of a merchant account template. */
const templateGui = (template: TlvField): string | undefined => {
  const inner = parseTlv(template.value);
  return inner ? tlvGet(inner, "00")?.toLowerCase() : undefined;
};

/**
 * The payable identifier inside a merchant account template.
 *
 * Subtag 01 by convention across schemes — the Pix key, the scheme account
 * number. Where a template has no subtag 01 (or no parseable inner TLV at
 * all) the template's own value is the identifier.
 */
function accountIdentifier(template: TlvField): string | undefined {
  const inner = parseTlv(template.value);
  if (!inner) return template.value || undefined;
  return tlvGet(inner, "01") ?? (template.value || undefined);
}

/**
 * Pick the template that names the payee.
 *
 * A payload can carry several — a domestic scheme and a card network, say.
 * A recognised GUI wins; otherwise the lowest-numbered template, which is
 * the convention for the primary scheme.
 */
function primaryAccount(fields: TlvField[]): TlvField | null {
  const accounts = merchantAccounts(fields);
  if (!accounts.length) return null;
  const pix = accounts.find((a) => templateGui(a) === "br.gov.bcb.pix");
  if (pix) return pix;
  return [...accounts].sort((a, b) => Number(a.tag) - Number(b.tag))[0];
}

export function parseEmvco(text: string): ParsedQr | null {
  const payload = text.trim();
  if (!looksEmvco(payload)) return null;
  const fields = parseTlv(payload);
  if (!fields) return null;

  // A format indicator of "01" is the only version EMVCo has defined.
  if (tlvGet(fields, EMV_TAG.FORMAT) !== "01") return null;

  const country = tlvGet(fields, EMV_TAG.COUNTRY)?.toUpperCase();
  const account = primaryAccount(fields);
  if (!account) return null;
  const paymentAddress = accountIdentifier(account);
  if (!paymentAddress) return null;

  // PIX identifies itself unambiguously; otherwise the country decides.
  const gui = templateGui(account);
  const corridor =
    gui === "br.gov.bcb.pix"
      ? corridorOfRail("PIX")
      : country
        ? corridorOfCountry(country)
        : null;
  if (!corridor) return null;

  // Tag 53 is authoritative where present; otherwise the corridor's own
  // currency. A code we do not settle is a refusal, not a guess.
  const numeric = tlvGet(fields, EMV_TAG.CURRENCY);
  const currency = numeric ? alphaCurrency(numeric) : corridor.currency;
  if (!currency) return null;

  const amountStr = tlvGet(fields, EMV_TAG.AMOUNT);
  const amount =
    amountStr && Number.isFinite(Number(amountStr)) && Number(amountStr) > 0
      ? Number(amountStr)
      : undefined;

  return {
    rail: corridor.rail,
    paymentAddress,
    payeeName: tlvGet(fields, EMV_TAG.MERCHANT_NAME) || undefined,
    amount,
    currency,
    country: corridor.country,
    userEntersAmount: amount === undefined,
    checksumValid: crcValid(payload),
    confidence: accountConfidence[corridor.rail],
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
  return parseUpi(text) ?? parseEmvco(text);
}
