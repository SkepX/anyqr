/**
 * The QR layer. Three things carry the weight:
 *
 *  - the CRC catalogue check value, which is what proves CCITT-FALSE was
 *    implemented rather than one of the several CRC-16 variants that share
 *    its polynomial and differ only in initialisation and reflection;
 *  - the TLV reader's refusals, because a scanner hands us arbitrary text
 *    and a parser that accepts garbage produces a payment to nowhere;
 *  - corridor coverage, so all ten launch rails resolve.
 */
import { describe, expect, it } from "vitest";
import {
  CORRIDORS,
  CURRENCY_BY_NUMERIC,
  accountConfidence,
  alphaCurrency,
  corridorOfCountry,
  crc16Ccitt,
  crc16Hex,
  crcValid,
  looksEmvco,
  merchantAccounts,
  parseEmvco,
  parseQr,
  parseTlv,
  parseUpi,
  tlvGet,
  withCrc,
  type Rail,
} from "../index.js";

/** TLV field, as it appears in a payload. */
const tlv = (tag: string, value: string) =>
  `${tag}${String(value.length).padStart(2, "0")}${value}`;

/** Build a well-formed EMVCo payload with a correct checksum. */
function emvco(opts: {
  account?: string;
  accountTag?: string;
  currencyNumeric?: string;
  amount?: string;
  country?: string;
  name?: string;
  dynamic?: boolean;
}): string {
  const parts = [
    tlv("00", "01"),
    tlv("01", opts.dynamic ? "12" : "11"),
    tlv(opts.accountTag ?? "26", opts.account ?? tlv("00", "com.example") + tlv("01", "acct-1")),
    tlv("52", "0000"),
  ];
  if (opts.currencyNumeric) parts.push(tlv("53", opts.currencyNumeric));
  if (opts.amount) parts.push(tlv("54", opts.amount));
  if (opts.country) parts.push(tlv("58", opts.country));
  if (opts.name) parts.push(tlv("59", opts.name));
  return withCrc(parts.join(""));
}

describe("CRC-16/CCITT-FALSE", () => {
  it("matches the catalogue check value", () => {
    // The one assertion that distinguishes CCITT-FALSE from ARC, MODBUS,
    // XMODEM and the other 0x1021 variants.
    expect(crc16Ccitt("123456789")).toBe(0x29b1);
    expect(crc16Hex("123456789")).toBe("29B1");
  });

  it("is four uppercase hex characters, zero-padded", () => {
    for (const s of ["", "a", "anyqr", "0002010102"]) {
      expect(crc16Hex(s)).toMatch(/^[0-9A-F]{4}$/);
    }
  });

  it("changes when any byte changes", () => {
    expect(crc16Hex("anyqr")).not.toBe(crc16Hex("anyqs"));
    expect(crc16Hex("ab")).not.toBe(crc16Hex("ba"));
  });

  it("counts bytes, so multi-byte characters affect it", () => {
    expect(crc16Hex("₹")).not.toBe(crc16Hex("?"));
  });
});

describe("checksum over a payload", () => {
  it("validates a payload it generated", () => {
    expect(crcValid(emvco({ country: "BR" }))).toBe(true);
  });

  it("covers the 6304 marker itself", () => {
    // If the CRC were computed over the payload WITHOUT "6304", the digest
    // would differ — this pins which region is covered.
    const body = tlv("00", "01") + tlv("26", "x");
    const full = withCrc(body);
    expect(full.endsWith(crc16Hex(body + "6304"))).toBe(true);
    expect(full.endsWith(crc16Hex(body))).toBe(false);
  });

  it("rejects a tampered payload", () => {
    const good = emvco({ country: "BR", name: "ACME" });
    const tampered = good.replace("ACME", "EVIL");
    expect(crcValid(good)).toBe(true);
    expect(crcValid(tampered)).toBe(false);
  });

  it("rejects a missing or malformed checksum", () => {
    expect(crcValid(tlv("00", "01"))).toBe(false);
    expect(crcValid(tlv("00", "01") + "6304ZZZZ")).toBe(false);
    expect(crcValid(tlv("00", "01") + "6304")).toBe(false);
  });
});

describe("TLV reader", () => {
  it("reads tags in order", () => {
    const fields = parseTlv(tlv("00", "01") + tlv("53", "986") + tlv("58", "BR"));
    expect(fields).toEqual([
      { tag: "00", value: "01" },
      { tag: "53", value: "986" },
      { tag: "58", value: "BR" },
    ]);
  });

  it("reads a nested template", () => {
    const inner = tlv("00", "br.gov.bcb.pix") + tlv("01", "a@b.com");
    const fields = parseTlv(tlv("26", inner))!;
    expect(tlvGet(fields, "26")).toBe(inner);
    expect(tlvGet(parseTlv(tlvGet(fields, "26")!)!, "01")).toBe("a@b.com");
  });

  it("handles a zero-length value", () => {
    expect(parseTlv(tlv("62", "") + tlv("58", "BR"))).toEqual([
      { tag: "62", value: "" },
      { tag: "58", value: "BR" },
    ]);
  });

  it("refuses a length that runs past the end", () => {
    // The dangerous case: a truncated scan whose declared length exceeds
    // what was actually read.
    expect(parseTlv("0099" + "01")).toBeNull();
  });

  it("refuses non-numeric tags and lengths", () => {
    expect(parseTlv("ab02xy")).toBeNull();
    expect(parseTlv("00xx01")).toBeNull();
  });

  it("refuses a trailing fragment", () => {
    expect(parseTlv(tlv("00", "01") + "58")).toBeNull();
  });

  it("refuses empty input", () => {
    expect(parseTlv("")).toBeNull();
  });

  it("finds merchant account templates in tags 2 through 51", () => {
    const fields = parseTlv(
      tlv("26", "a") + tlv("51", "b") + tlv("53", "986") + tlv("59", "shop"),
    )!;
    expect(merchantAccounts(fields).map((f) => f.tag)).toEqual(["26", "51"]);
  });
});

describe("currency mapping", () => {
  it("covers every corridor's currency", () => {
    const needed = new Set(CORRIDORS.map((c) => c.currency));
    const have = new Set(Object.values(CURRENCY_BY_NUMERIC));
    for (const c of needed) expect(have).toContain(c);
  });

  it("tolerates an unpadded numeric code", () => {
    expect(alphaCurrency("32")).toBe("ARS");
    expect(alphaCurrency("032")).toBe("ARS");
  });

  it("refuses a currency we do not settle, rather than guessing", () => {
    expect(alphaCurrency("978")).toBeNull(); // EUR
    expect(alphaCurrency("999")).toBeNull();
    expect(alphaCurrency(undefined)).toBeNull();
  });
});

describe("UPI", () => {
  it("reads a static QR, leaving the amount to the user", () => {
    const q = parseUpi("upi://pay?pa=chai@okaxis&pn=Chai%20Point&cu=INR")!;
    expect(q.rail).toBe("UPI");
    expect(q.paymentAddress).toBe("chai@okaxis");
    expect(q.payeeName).toBe("Chai Point");
    expect(q.currency).toBe("INR");
    expect(q.country).toBe("IN");
    expect(q.amount).toBeUndefined();
    expect(q.userEntersAmount).toBe(true);
  });

  it("reads a dynamic QR's fixed amount", () => {
    const q = parseUpi("upi://pay?pa=a@b&am=100.50&cu=INR")!;
    expect(q.amount).toBeCloseTo(100.5);
    expect(q.userEntersAmount).toBe(false);
  });

  it("defaults the currency to INR", () => {
    expect(parseUpi("upi://pay?pa=a@b")!.currency).toBe("INR");
  });

  it("needs a payment address", () => {
    expect(parseUpi("upi://pay?pn=NoAddress")).toBeNull();
  });

  it("ignores an empty or unparseable amount", () => {
    expect(parseUpi("upi://pay?pa=a@b&am=")!.amount).toBeUndefined();
    expect(parseUpi("upi://pay?pa=a@b&am=abc")!.amount).toBeUndefined();
  });

  it("is not fooled by other URI schemes", () => {
    for (const s of ["https://pay?pa=a@b", "upi://collect?pa=a@b", "", "random"])
      expect(parseUpi(s)).toBeNull();
  });
});

describe("PIX", () => {
  const pixTemplate = tlv("00", "br.gov.bcb.pix") + tlv("01", "shop@pix.com");

  it("reads the Pix key out of the br.gov.bcb.pix template", () => {
    const q = parseEmvco(
      emvco({ account: pixTemplate, currencyNumeric: "986", country: "BR", name: "Padaria" }),
    )!;
    expect(q.rail).toBe("PIX");
    expect(q.paymentAddress).toBe("shop@pix.com");
    expect(q.payeeName).toBe("Padaria");
    expect(q.currency).toBe("BRL");
    expect(q.checksumValid).toBe(true);
    expect(q.confidence).toBe("verified");
  });

  it("identifies PIX by its GUI even with no country code", () => {
    const q = parseEmvco(emvco({ account: pixTemplate, currencyNumeric: "986" }))!;
    expect(q.rail).toBe("PIX");
  });

  it("prefers the PIX template over a co-present scheme", () => {
    const payload = withCrc(
      tlv("00", "01") +
        tlv("01", "11") +
        tlv("26", tlv("00", "com.othercard") + tlv("01", "card-1")) +
        tlv("27", pixTemplate) +
        tlv("53", "986") +
        tlv("58", "BR"),
    );
    expect(parseEmvco(payload)!.paymentAddress).toBe("shop@pix.com");
  });

  it("reads a dynamic amount", () => {
    const q = parseEmvco(
      emvco({ account: pixTemplate, currencyNumeric: "986", amount: "25.90", dynamic: true }),
    )!;
    expect(q.amount).toBeCloseTo(25.9);
    expect(q.userEntersAmount).toBe(false);
  });
});

describe("all ten corridors resolve", () => {
  const byCountry: Array<[Rail, string, string]> = CORRIDORS.map((c) => [
    c.rail,
    c.country,
    c.currency,
  ]);

  it("declares exactly ten", () => {
    expect(CORRIDORS).toHaveLength(10);
  });

  it("gives every corridor a distinct rail, country and currency pairing", () => {
    expect(new Set(CORRIDORS.map((c) => c.rail)).size).toBe(10);
    expect(new Set(CORRIDORS.map((c) => c.country)).size).toBe(10);
  });

  it.each(byCountry.filter(([rail]) => rail !== "UPI"))(
    "%s (%s) parses with its currency",
    (rail, country, currency) => {
      const numeric = Object.entries(CURRENCY_BY_NUMERIC).find(
        ([, a]) => a === currency,
      )![0];
      const q = parseEmvco(
        emvco({ currencyNumeric: numeric, country, name: `${rail} shop` }),
      )!;
      expect(q).not.toBeNull();
      expect(q.rail).toBe(rail);
      expect(q.currency).toBe(currency);
      expect(q.country).toBe(country);
      expect(q.checksumValid).toBe(true);
    },
  );

  it("maps country codes to corridors both ways", () => {
    for (const c of CORRIDORS) {
      expect(corridorOfCountry(c.country)?.rail).toBe(c.rail);
      expect(corridorOfCountry(c.country.toLowerCase())?.rail).toBe(c.rail);
    }
    expect(corridorOfCountry("FR")).toBeNull();
  });

  it("states how the payment address was found for each rail", () => {
    for (const c of CORRIDORS)
      expect(["verified", "convention"]).toContain(accountConfidence[c.rail]);
  });
});

describe("EMVCo refusals", () => {
  it("refuses a country we do not serve", () => {
    expect(parseEmvco(emvco({ country: "FR", currencyNumeric: "978" }))).toBeNull();
  });

  it("refuses a currency we do not settle", () => {
    expect(parseEmvco(emvco({ country: "BR", currencyNumeric: "978" }))).toBeNull();
  });

  it("refuses an unknown payload format version", () => {
    const bad = withCrc(tlv("00", "02") + tlv("26", "x") + tlv("58", "BR"));
    expect(parseEmvco(bad)).toBeNull();
  });

  it("refuses a payload with no merchant account template", () => {
    const bad = withCrc(tlv("00", "01") + tlv("53", "986") + tlv("58", "BR"));
    expect(parseEmvco(bad)).toBeNull();
  });

  it("still parses a payload whose checksum fails, but flags it", () => {
    // The user must be told, not silently blocked: a wrong checksum is
    // usually a bad scan, and the address may still be right.
    const q = parseEmvco(emvco({ country: "BR", currencyNumeric: "986" }).slice(0, -1) + "0")!;
    expect(q).not.toBeNull();
    expect(q.checksumValid).toBe(false);
  });

  it("recognises what is and is not EMVCo-shaped", () => {
    expect(looksEmvco(emvco({ country: "BR" }))).toBe(true);
    for (const s of ["", "hello", "upi://pay?pa=a@b", "0102", "WIFI:S:net;;"])
      expect(looksEmvco(s)).toBe(false);
  });
});

describe("parseQr dispatch", () => {
  it("routes UPI and EMVCo to the right reader", () => {
    expect(parseQr("upi://pay?pa=a@b")!.rail).toBe("UPI");
    expect(parseQr(emvco({ country: "TH", currencyNumeric: "764" }))!.rail).toBe(
      "PromptPay",
    );
  });

  it("returns null for anything else, so a scanner keeps looking", () => {
    for (const s of [
      "",
      "   ",
      "https://example.com",
      "WIFI:S:mynet;T:WPA;P:pass;;",
      "BEGIN:VCARD\nEND:VCARD",
      "0002",
    ])
      expect(parseQr(s)).toBeNull();
  });

  it("tolerates surrounding whitespace from a scanner", () => {
    expect(parseQr("  upi://pay?pa=a@b  ")!.paymentAddress).toBe("a@b");
  });
});
