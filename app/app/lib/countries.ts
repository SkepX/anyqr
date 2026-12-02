import { CORRIDORS, accountConfidence, type Rail } from "@qrpay/sdk";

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
   * Tied to whether the payment address has been verified against real QR
   * codes from that scheme, not to whether the parser runs. All ten parse
   * structurally — the TLV, checksum, currency and country are fully
   * specified by EMVCo and tested. What differs per scheme is which subtag
   * of the merchant-account template holds the payable identifier, and
   * that is the one field where a wrong guess sends money to the wrong
   * place. A corridor goes live when a real QR from it has been checked.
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

/** Corridors a user can pay on today. */
export const LIVE_COUNTRIES = COUNTRIES.filter((c) => c.live);
