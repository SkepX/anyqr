/**
 * The codec is checked against signify-ts's own Matter and Diger.
 *
 * Writing a CESR encoder from the spec and then testing it against my own
 * reading of the spec proves nothing — a self-consistent misreading passes
 * every round-trip. signify-ts is the reference implementation KERI itself
 * ships, so it is the oracle here. It is a devDependency only: nothing in
 * the shipped SDK imports it, and none of this needs a KERIA agent.
 */
import { describe, expect, it, beforeAll } from "vitest";
import { blake3 } from "@noble/hashes/blake3.js";
import {
  MtrDex,
  blake3Digest,
  canonicalJson,
  decodeMatter,
  digestOf,
  encodeMatter,
  isQb64,
  qb64Size,
} from "../identity/cesr.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let sig: any;
beforeAll(async () => {
  sig = await import("signify-ts");
  await sig.ready();
}, 60_000);

const bytes = (...n: number[]) => new Uint8Array(n);
const fill = (b: number) => new Uint8Array(32).fill(b);
const utf8 = (s: string) => new TextEncoder().encode(s);
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

describe("against signify-ts", () => {
  const samples: Array<[string, Uint8Array]> = [
    ["all zeroes", fill(0x00)],
    ["all 0xff", fill(0xff)],
    ["ascending", new Uint8Array(32).map((_, i) => i)],
    ["blake3 of abc", blake3(utf8("abc"))],
    ["blake3 of empty", blake3(new Uint8Array())],
  ];

  it.each(samples)("encodes %s the same as Matter under code E", (_n, raw) => {
    const mine = encodeMatter(raw, MtrDex.Blake3_256);
    const theirs = new sig.Matter({ raw, code: sig.MtrDex.Blake3_256 }).qb64;
    expect(mine).toBe(theirs);
  });

  it.each(samples)("encodes %s the same as Matter under code D", (_n, raw) => {
    const mine = encodeMatter(raw, MtrDex.Ed25519);
    const theirs = new sig.Matter({ raw, code: sig.MtrDex.Ed25519 }).qb64;
    expect(mine).toBe(theirs);
  });

  it.each(samples)("encodes %s the same as Matter under code B", (_n, raw) => {
    const mine = encodeMatter(raw, MtrDex.Ed25519N);
    const theirs = new sig.Matter({ raw, code: sig.MtrDex.Ed25519N }).qb64;
    expect(mine).toBe(theirs);
  });

  it("digests the same bytes as Diger", () => {
    for (const text of ["", "abc", "anyqr", "a".repeat(1000), "🇮🇳 ₹100"]) {
      const mine = blake3Digest(utf8(text));
      const theirs = new sig.Diger({}, utf8(text)).qb64;
      expect(mine).toBe(theirs);
    }
  });

  it("decodes what Matter encoded", () => {
    for (const [, raw] of samples) {
      const theirs = new sig.Matter({ raw, code: sig.MtrDex.Blake3_256 }).qb64;
      const { code, raw: back } = decodeMatter(theirs);
      expect(code).toBe(MtrDex.Blake3_256);
      expect(hex(back)).toBe(hex(raw));
    }
  });

  it("agrees with the codes CESR assigns", () => {
    expect(MtrDex.Blake3_256).toBe(sig.MtrDex.Blake3_256);
    expect(MtrDex.Ed25519).toBe(sig.MtrDex.Ed25519);
    expect(MtrDex.Ed25519N).toBe(sig.MtrDex.Ed25519N);
  });
});

describe("shape", () => {
  it("is 44 characters for a 32-byte primitive", () => {
    expect(qb64Size(MtrDex.Blake3_256)).toBe(44);
    expect(encodeMatter(fill(7), MtrDex.Blake3_256)).toHaveLength(44);
  });

  it("fits a Cardano metadata string, which caps at 64 bytes", () => {
    expect(encodeMatter(fill(7), MtrDex.Ed25519).length).toBeLessThanOrEqual(64);
  });

  it("leads with the derivation code", () => {
    expect(encodeMatter(fill(1), MtrDex.Blake3_256).startsWith("E")).toBe(true);
    expect(encodeMatter(fill(1), MtrDex.Ed25519).startsWith("D")).toBe(true);
    expect(encodeMatter(fill(1), MtrDex.Ed25519N).startsWith("B")).toBe(true);
  });

  it("uses base64url, never standard base64", () => {
    // 0xff bytes force the characters that differ between the alphabets.
    const q = encodeMatter(fill(0xff), MtrDex.Blake3_256);
    expect(q).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(q).toContain("_");
    expect(q).not.toContain("=");
  });

  it("round-trips every code", () => {
    for (const code of [MtrDex.Ed25519N, MtrDex.Ed25519, MtrDex.Blake3_256]) {
      const raw = new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xff);
      expect(hex(decodeMatter(encodeMatter(raw, code)).raw)).toBe(hex(raw));
    }
  });
});

describe("rejects what a verifier would reject", () => {
  it("the X-prefixed stand-in this replaces", () => {
    // What the SDK wrote before: "X" + a 56-char hex key hash.
    expect(isQb64("X" + "ab".repeat(28))).toBe(false);
  });

  it("an unknown derivation code", () => {
    const valid = encodeMatter(fill(3), MtrDex.Blake3_256);
    expect(isQb64("Z" + valid.slice(1))).toBe(false);
  });

  it("a wrong length", () => {
    const valid = encodeMatter(fill(3), MtrDex.Blake3_256);
    expect(isQb64(valid.slice(0, 43))).toBe(false);
    expect(isQb64(valid + "A")).toBe(false);
  });

  it("a character outside base64url", () => {
    const valid = encodeMatter(fill(3), MtrDex.Blake3_256);
    expect(isQb64(valid.slice(0, 43) + "+")).toBe(false);
    expect(isQb64(valid.slice(0, 43) + "=")).toBe(false);
  });

  it("non-canonical pad bits", () => {
    // A 32-byte primitive is encoded by PREPENDING one zero byte, so the
    // two pad bits land in the high bits of the SECOND character — not the
    // last, whose six bits are all real payload. Setting them keeps the
    // length and the alphabet legal while making the primitive
    // non-canonical, which is the case a length check alone would miss.
    const valid = encodeMatter(fill(0), MtrDex.Blake3_256);
    expect(valid).toBe("E" + "A".repeat(43));

    // "Q" is index 16 = 0b010000, so its top two bits are no longer zero.
    const tampered = valid[0] + "Q" + valid.slice(2);
    expect(tampered).toHaveLength(44);
    expect(tampered).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(isQb64(tampered)).toBe(false);

    // A change to the last character is a different raw value, not a
    // malformed one — it must still decode.
    expect(isQb64(valid.slice(0, -1) + "B")).toBe(true);
  });

  it("agrees with signify on which pad bits are legal", () => {
    // Belt and braces: the reference implementation must reject the same
    // tampered primitive our decoder does.
    const valid = encodeMatter(fill(0), MtrDex.Blake3_256);
    const tampered = valid[0] + "Q" + valid.slice(2);
    expect(() => new sig.Matter({ qb64: tampered })).toThrow();
  });

  it("empty input", () => {
    expect(isQb64("")).toBe(false);
  });

  it("a raw length the code does not describe", () => {
    expect(() => encodeMatter(bytes(1, 2, 3), MtrDex.Blake3_256)).toThrow(
      /describes 32 bytes/,
    );
  });
});

describe("canonical JSON", () => {
  it("sorts keys at every depth", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(
      '{"a":{"c":3,"d":2},"b":1}',
    );
  });

  it("digests the same object the same way whatever the key order", () => {
    const a = { role: "merchant", pkh: "ab", claims: [{ k: "x", p: "y" }] };
    const b = { claims: [{ p: "y", k: "x" }], pkh: "ab", role: "merchant" };
    expect(digestOf(a)).toBe(digestOf(b));
  });

  it("digests different content differently", () => {
    expect(digestOf({ a: 1 })).not.toBe(digestOf({ a: 2 }));
  });

  it("keeps array order significant", () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });

  it("drops undefined fields rather than emitting them", () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });

  it("produces a valid E-coded digest", () => {
    const d = digestOf({ hello: "world" });
    expect(d).toHaveLength(44);
    expect(d.startsWith("E")).toBe(true);
    expect(isQb64(d)).toBe(true);
  });
});
