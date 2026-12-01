/**
 * EMVCo merchant-presented QR codes — the format underneath PIX, QRIS,
 * VietQR, PromptPay, QR Ph and most national QR schemes.
 *
 * The payload is flat TLV over ASCII digits: a two-digit tag, a two-digit
 * length, then exactly that many characters of value. Templates nest the
 * same encoding inside their value.
 *
 * Tags this module cares about:
 *   00      payload format indicator, always "01"
 *   01      point of initiation: "11" static, "12" dynamic
 *   02-51   merchant account information templates (26-51 are the scheme-
 *           specific ones; each holds a GUI at subtag 00)
 *   52      merchant category code
 *   53      transaction currency, ISO 4217 NUMERIC
 *   54      transaction amount, as a decimal string
 *   58      country code, ISO 3166-1 alpha-2
 *   59      merchant name
 *   60      merchant city
 *   62      additional data template
 *   63      CRC, four hex characters, and must be last
 */
import { crc16Hex } from "./crc.js";

export interface TlvField {
  tag: string;
  value: string;
}

/** Tag numbers that hold a merchant account information template. */
const MERCHANT_ACCOUNT_RANGE: readonly [number, number] = [2, 51];

export const EMV_TAG = {
  FORMAT: "00",
  INITIATION: "01",
  CATEGORY: "52",
  CURRENCY: "53",
  AMOUNT: "54",
  COUNTRY: "58",
  MERCHANT_NAME: "59",
  MERCHANT_CITY: "60",
  ADDITIONAL: "62",
  CRC: "63",
} as const;

/**
 * Split a TLV string into fields, in order.
 *
 * Returns null rather than throwing on anything malformed: a QR scanner
 * hands us whatever it decoded, including partial reads and codes from
 * other systems entirely, and "not an EMVCo payload" is an ordinary
 * outcome rather than an error.
 */
export function parseTlv(payload: string): TlvField[] | null {
  const fields: TlvField[] = [];
  let i = 0;
  while (i < payload.length) {
    // A trailing fragment too short to hold a tag and length is malformed.
    if (i + 4 > payload.length) return null;
    const tag = payload.slice(i, i + 2);
    const lenStr = payload.slice(i + 2, i + 4);
    if (!/^\d{2}$/.test(tag) || !/^\d{2}$/.test(lenStr)) return null;
    const len = Number(lenStr);
    const start = i + 4;
    const end = start + len;
    if (end > payload.length) return null;
    fields.push({ tag, value: payload.slice(start, end) });
    i = end;
  }
  return fields.length ? fields : null;
}

/** First value for a tag, or undefined. */
export const tlvGet = (fields: TlvField[], tag: string): string | undefined =>
  fields.find((f) => f.tag === tag)?.value;

/** Every merchant account information template, in tag order. */
export function merchantAccounts(fields: TlvField[]): TlvField[] {
  const [lo, hi] = MERCHANT_ACCOUNT_RANGE;
  return fields.filter((f) => {
    const n = Number(f.tag);
    return Number.isInteger(n) && n >= lo && n <= hi;
  });
}

/**
 * Whether tag 63's checksum matches the payload.
 *
 * The CRC covers everything up to and including the "6304" prefix, so the
 * verified region ends four characters before the end of the string.
 */
export function crcValid(payload: string): boolean {
  const marker = payload.lastIndexOf(`${EMV_TAG.CRC}04`);
  if (marker < 0) return false;
  const covered = payload.slice(0, marker + 4);
  const found = payload.slice(marker + 4);
  if (!/^[0-9A-Fa-f]{4}$/.test(found)) return false;
  return crc16Hex(covered) === found.toUpperCase();
}

/** Append tag 63 and its checksum to a payload that lacks one. */
export const withCrc = (payloadWithoutCrc: string): string => {
  const covered = `${payloadWithoutCrc}${EMV_TAG.CRC}04`;
  return covered + crc16Hex(covered);
};

/** True if this looks like an EMVCo payload at all. */
export const looksEmvco = (text: string): boolean =>
  /^0002\d{2}/.test(text.trim());

/**
 * ISO 4217 numeric to alphabetic, for the currencies anyqr settles.
 *
 * Deliberately not a full table: an unknown code should surface as
 * unsupported rather than be guessed at, because the currency decides what
 * the user is quoted and what the merchant pays.
 */
export const CURRENCY_BY_NUMERIC: Record<string, string> = {
  "032": "ARS",
  "170": "COP",
  "356": "INR",
  "360": "IDR",
  "604": "PEN",
  "608": "PHP",
  "704": "VND",
  "764": "THB",
  "840": "USD",
  "986": "BRL",
};

export const alphaCurrency = (numeric: string | undefined): string | null =>
  numeric ? (CURRENCY_BY_NUMERIC[numeric.padStart(3, "0")] ?? null) : null;
