import { CORRIDORS, MINOR_PER_MAJOR, accountConfidence, type Rail } from "@qrpay/sdk";

/**
 * The corridor list the UI shows.
 *
 * Derived from the SDK's `CORRIDORS` rather than duplicated, so a rail
 * cannot appear in the picker without a parser behind it — the previous
 * hand-written list had all ten countries while only UPI could actually be
 * scanned.
 */
export interface Country {
  /** Currency code, used as the picker's value and in the quote. */
  code: string;
  name: string;
  flag: string;
  symbol: string;
  rail: Rail;
  /**
   * Whether a user can complete a payment on this rail today.
   *
   * Tied to whether the scheme's payee fields have been checked against
   * its own documents and real payloads, not to whether the parser runs.
   * All ten parse structurally: the TLV, checksum, currency and country
   * are fully specified by EMVCo and tested. What differs per scheme is
   * which fields of the merchant-account template name the payee, and a
   * corridor goes live when that reading has been verified.
   */
  live: boolean;
}

const FLAGS: Record<string, string> = {
  IN: "\u{1F1EE}\u{1F1F3}",
  BR: "\u{1F1E7}\u{1F1F7}",
  ID: "\u{1F1EE}\u{1F1E9}",
  VN: "\u{1F1FB}\u{1F1F3}",
  TH: "\u{1F1F9}\u{1F1ED}",
  PH: "\u{1F1F5}\u{1F1ED}",
  PE: "\u{1F1F5}\u{1F1EA}",
  CO: "\u{1F1E8}\u{1F1F4}",
  EC: "\u{1F1EA}\u{1F1E8}",
  AR: "\u{1F1E6}\u{1F1F7}",
};

const SYMBOLS: Record<string, string> = {
  INR: "\u20B9",
  BRL: "R$",
  IDR: "Rp",
  VND: "\u20AB",
  THB: "\u0E3F",
  PHP: "\u20B1",
  PEN: "S/",
  COP: "$",
  USD: "$",
  ARS: "$",
};

export const COUNTRIES: Country[] = CORRIDORS.map((c) => ({
  code: c.currency,
  name: c.countryName,
  flag: FLAGS[c.country] ?? "",
  symbol: SYMBOLS[c.currency] ?? c.currency,
  rail: c.rail,
  live: accountConfidence[c.rail] === "verified",
}));

/** The symbol a currency is written with ("Rp", "S/"); its code when unknown. */
export const fiatSymbol = (currency: string): string =>
  SYMBOLS[currency.toUpperCase()] ?? currency;

/**
 * A fiat amount as an order stores it (minor units), as the number a
 * person reads. Rupiah and dong have no minor unit: dividing every
 * currency by 100, as these screens once did, showed Rp 50,000 as 500.00.
 */
export const fiatMajor = (minor: string | number | bigint, currency: string): number =>
  Number(minor) / (MINOR_PER_MAJOR[currency.toUpperCase()] ?? 100);

/** `fiatMajor`, written out: "20.00", "50,000". Grouped, so a zero is hard to miss. */
export const fiatText = (minor: string | number | bigint, currency: string): string => {
  const digits = (MINOR_PER_MAJOR[currency.toUpperCase()] ?? 100) === 1 ? 0 : 2;
  return fiatMajor(minor, currency).toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
};

/** An amount already in major units, written the same way: "20.00", "50,000". */
export const majorText = (major: number, currency: string): string =>
  fiatText(Math.round(major * (MINOR_PER_MAJOR[currency.toUpperCase()] ?? 100)), currency);

/** Corridors a user can pay on today. */
export const LIVE_COUNTRIES = COUNTRIES.filter((c) => c.live);
