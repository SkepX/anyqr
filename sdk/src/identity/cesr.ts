/**
 * CESR qb64 primitives — the encoding CIP-0170 requires.
 *
 * CIP-0170 asks for a KERI AID at `i` in "the CESR qb64 variant", and at `d`
 * a Blake3-256 digest with derivation code `E`, likewise qb64. What shipped
 * before was `"X" + hex`: deliberately not valid CESR, so a verifier would
 * reject it rather than silently trust it. This module is the real thing.
 *
 * ONLY the primitive layer lives here — encode, decode, validate, digest.
 * It is pure and synchronous, needs no agent and no network, and is
 * cross-checked against signify-ts's own Matter/Diger in the tests. Issuing
 * an AID is a separate concern (see `aid.ts`), because an AID's authority
 * comes from a key event log, which no amount of encoding can manufacture.
 *
 * The algorithm (keripy's Matter._infil/_exfil, for the one-character codes
 * we use): a primitive's raw bytes are left-padded to a multiple of three,
 * base64url-encoded, and the leading pad characters are replaced by the
 * derivation code. The pad size and code size must agree mod 4, which is
 * what makes the result align to a 4-character boundary with no `=`.
 */
import { blake3 } from "@noble/hashes/blake3.js";

/** Derivation codes we use. Values are CESR's, not ours. */
export const MtrDex = {
  /** Ed25519 public key, non-transferable AID prefix. */
  Ed25519N: "B",
  /** Ed25519 public key, transferable AID prefix. */
  Ed25519: "D",
  /** Blake3-256 digest — SAIDs, and CIP-0170's `d` field. */
  Blake3_256: "E",
} as const;

export type DerivationCode = (typeof MtrDex)[keyof typeof MtrDex];

/** Raw byte length each code describes. */
const RAW_SIZE: Record<string, number> = {
  [MtrDex.Ed25519N]: 32,
  [MtrDex.Ed25519]: 32,
  [MtrDex.Blake3_256]: 32,
};

/** Every code here is one character wide. */
const CODE_SIZE = 1;

const B64_URL =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Base64URL encode, no padding. */
function b64urlEncode(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += B64_URL[(n >> 18) & 63] + B64_URL[(n >> 12) & 63];
    if (i + 1 < bytes.length) out += B64_URL[(n >> 6) & 63];
    if (i + 2 < bytes.length) out += B64_URL[n & 63];
  }
  return out;
}

/** Base64URL decode. Throws on a character outside the alphabet. */
function b64urlDecode(s: string): Uint8Array {
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const ch of s) {
    const v = B64_URL.indexOf(ch);
    if (v < 0) throw new Error(`not base64url: ${JSON.stringify(ch)}`);
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

/** Pad size for a primitive of `rawLength` bytes. */
const padSize = (rawLength: number): number => (3 - (rawLength % 3)) % 3;

/** Total qb64 character length of a primitive under `code`. */
export function qb64Size(code: string): number {
  const raw = RAW_SIZE[code];
  if (raw === undefined) throw new Error(`unknown derivation code: ${code}`);
  return ((raw + padSize(raw)) * 4) / 3;
}

/**
 * Encode raw bytes as a qb64 primitive.
 *
 * The pad-size/code-size agreement is CESR's, and it is a real constraint
 * rather than a formality: it is what guarantees the encoding is a whole
 * number of base64 quadruples, so primitives concatenate without padding.
 */
export function encodeMatter(raw: Uint8Array, code: DerivationCode): string {
  const expected = RAW_SIZE[code];
  if (expected === undefined)
    throw new Error(`unknown derivation code: ${code}`);
  if (raw.length !== expected)
    throw new Error(
      `code ${code} describes ${expected} bytes, got ${raw.length}`,
    );

  const ps = padSize(raw.length);
  if (CODE_SIZE % 4 !== ps)
    throw new Error(
      `code size ${CODE_SIZE} and pad size ${ps} disagree mod 4 for code ${code}`,
    );

  const padded = new Uint8Array(ps + raw.length);
  padded.set(raw, ps);
  return code + b64urlEncode(padded).slice(CODE_SIZE);
}

/**
 * Decode a qb64 primitive back to its code and raw bytes.
 *
 * Rejects a mismatched length and non-zero pad bits. The pad check matters:
 * without it, several distinct strings decode to the same raw value, and a
 * digest or identifier that is not canonical is not a digest or identifier.
 */
export function decodeMatter(qb64: string): {
  code: DerivationCode;
  raw: Uint8Array;
} {
  if (qb64.length === 0) throw new Error("empty qb64");
  const code = qb64[0] as DerivationCode;
  if (RAW_SIZE[code] === undefined)
    throw new Error(`unknown derivation code: ${JSON.stringify(code)}`);

  const size = qb64Size(code);
  if (qb64.length !== size)
    throw new Error(
      `code ${code} expects ${size} characters, got ${qb64.length}`,
    );

  const ps = CODE_SIZE % 4;
  const decoded = b64urlDecode("A".repeat(ps) + qb64.slice(CODE_SIZE));
  for (let i = 0; i < ps; i++)
    if (decoded[i] !== 0)
      throw new Error("non-zero pad bits — qb64 is not canonical");

  return { code, raw: decoded.slice(ps) };
}

/** True if `s` is a well-formed qb64 primitive under a code we know. */
export function isQb64(s: string): boolean {
  try {
    decodeMatter(s);
    return true;
  } catch {
    return false;
  }
}

/**
 * CIP-0170's `d`: the Blake3-256 digest of `bytes`, qb64 under code `E`.
 *
 * Blake3, not SHA-256 — the spec names it, and a verifier recomputing the
 * digest over the same bytes with a different function gets a different
 * answer and rejects the attestation.
 */
export function blake3Digest(bytes: Uint8Array): string {
  return encodeMatter(blake3(bytes), MtrDex.Blake3_256);
}

/** Digest of a value's canonical JSON form. */
export function digestOf(value: unknown): string {
  return blake3Digest(new TextEncoder().encode(canonicalJson(value)));
}

/**
 * Deterministic JSON — object keys sorted at every depth.
 *
 * A digest is only verifiable if both sides serialize identically, and
 * `JSON.stringify` preserves insertion order, which differs between the
 * writer and anyone who rebuilt the record from chain metadata.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value))
    return "[" + value.map(canonicalJson).join(",") + "]";
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return (
    "{" +
    keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") +
    "}"
  );
}
