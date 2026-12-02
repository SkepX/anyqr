/**
 * ECIES. The tests that earn their keep are the negative ones: encryption
 * that round-trips is easy, and the whole point of authenticated encryption
 * is what it refuses.
 */
import { describe, expect, it } from "vitest";
import {
  eciesKeysFromEntropy,
  ciphertextHexLength,
  decryptAsMerchant,
  discloseForCiphertext,
  encryptForMerchant,
  openWithDisclosure,
  generateEciesKeys,
  publicKeyFromSecret,
} from "../index.js";

const merchant = generateEciesKeys();
const other = generateEciesKeys();

const VPA = "chaipoint@okaxis";
const PIX_KEY = "padaria.do.bairro+pagamentos@exemplo.com.br";

describe("keys", () => {
  it("is the 128-hex x||y the datum and identity record specify", () => {
    expect(merchant.publicKeyHex).toMatch(/^[0-9a-f]{128}$/);
    // LENGTH is what proves the prefix was dropped: an uncompressed point
    // with its 0x04 still attached is 130 hex characters, not 128.
    //
    // This used to assert the string does not START with "04", on a
    // RANDOM key. After the prefix is stripped the first byte is x[0],
    // which is 0x04 about once in 256 keys — so the test failed on
    // roughly 0.4% of runs against perfectly valid output, and would send
    // whoever hit it looking for a bug in working key derivation.
    expect(merchant.publicKeyHex).toHaveLength(128);
  });

  it("drops the 0x04 prefix even when x itself begins with 0x04", () => {
    // The case the old random assertion mistook for a failure. Derived,
    // not random, so it exercises that byte deliberately rather than
    // once in 256 runs.
    let withLeading04: string | null = null;
    for (let i = 0; i < 4096 && withLeading04 === null; i++) {
      const k = eciesKeysFromEntropy(
        new TextEncoder().encode(`prefix-probe-${i}`),
      );
      if (k.publicKeyHex.startsWith("04")) withLeading04 = k.publicKeyHex;
    }
    if (withLeading04 === null) return; // vanishingly unlikely; nothing to assert
    expect(withLeading04).toHaveLength(128);
    expect(
      decryptAsMerchant(
        encryptForMerchant("works anyway", withLeading04),
        // Re-derive the matching secret for whichever key we found.
        (() => {
          for (let i = 0; i < 4096; i++) {
            const k = eciesKeysFromEntropy(
              new TextEncoder().encode(`prefix-probe-${i}`),
            );
            if (k.publicKeyHex === withLeading04) return k.secretKeyHex;
          }
          throw new Error("unreachable");
        })(),
      ),
    ).toBe("works anyway");
  });

  it("derives the same public key from the secret every time", () => {
    expect(publicKeyFromSecret(merchant.secretKeyHex)).toBe(
      merchant.publicKeyHex,
    );
  });

  it("generates a distinct keypair each call", () => {
    expect(merchant.publicKeyHex).not.toBe(other.publicKeyHex);
    expect(merchant.secretKeyHex).not.toBe(other.secretKeyHex);
  });

  it("matches the regex the identity schema enforces on eciesPubkey", () => {
    expect(/^[0-9a-f]{128}$/.test(generateEciesKeys().publicKeyHex)).toBe(true);
  });
});

describe("round trip", () => {
  it("returns a UPI address unchanged", () => {
    const blob = encryptForMerchant(VPA, merchant.publicKeyHex);
    expect(decryptAsMerchant(blob, merchant.secretKeyHex)).toBe(VPA);
  });

  it("returns a long Pix key unchanged", () => {
    const blob = encryptForMerchant(PIX_KEY, merchant.publicKeyHex);
    expect(decryptAsMerchant(blob, merchant.secretKeyHex)).toBe(PIX_KEY);
  });

  it("survives non-ASCII, which some merchant names carry", () => {
    const text = "श्री चाय · ₹ · 中文";
    const blob = encryptForMerchant(text, merchant.publicKeyHex);
    expect(decryptAsMerchant(blob, merchant.secretKeyHex)).toBe(text);
  });

  it("produces hex fit for the datum's ByteArray", () => {
    expect(encryptForMerchant(VPA, merchant.publicKeyHex)).toMatch(
      /^[0-9a-f]+$/,
    );
  });

  it("has the length its header and tag imply", () => {
    const bytes = new TextEncoder().encode(PIX_KEY).length;
    expect(encryptForMerchant(PIX_KEY, merchant.publicKeyHex)).toHaveLength(
      ciphertextHexLength(bytes),
    );
  });

  it("never emits the plaintext", () => {
    const blob = encryptForMerchant(VPA, merchant.publicKeyHex);
    expect(blob).not.toContain(Buffer.from(VPA, "utf8").toString("hex"));
  });
});

describe("a fresh ephemeral key per message", () => {
  it("encrypts the same address to a different ciphertext every time", () => {
    // Otherwise identical orders to the same shop would be linkable on
    // chain by comparing datums.
    const a = encryptForMerchant(VPA, merchant.publicKeyHex);
    const b = encryptForMerchant(VPA, merchant.publicKeyHex);
    expect(a).not.toBe(b);
    expect(decryptAsMerchant(a, merchant.secretKeyHex)).toBe(VPA);
    expect(decryptAsMerchant(b, merchant.secretKeyHex)).toBe(VPA);
  });

  it("uses a different ephemeral key each time", () => {
    const head = (s: string) => s.slice(0, 66); // 33 bytes
    expect(head(encryptForMerchant(VPA, merchant.publicKeyHex))).not.toBe(
      head(encryptForMerchant(VPA, merchant.publicKeyHex)),
    );
  });
});

describe("refusals", () => {
  it("will not decrypt for the wrong merchant", () => {
    // The case the whole scheme exists for: only the merchant who took the
    // order can read the shop's address.
    const blob = encryptForMerchant(VPA, merchant.publicKeyHex);
    expect(() => decryptAsMerchant(blob, other.secretKeyHex)).toThrow();
  });

  it("detects a tampered ciphertext body", () => {
    const blob = encryptForMerchant(VPA, merchant.publicKeyHex);
    const flipped =
      blob.slice(0, -2) + (blob.slice(-2) === "00" ? "01" : "00");
    expect(() => decryptAsMerchant(flipped, merchant.secretKeyHex)).toThrow();
  });

  it("detects a swapped nonce", () => {
    const blob = encryptForMerchant(VPA, merchant.publicKeyHex);
    const other2 = encryptForMerchant(VPA, merchant.publicKeyHex);
    // Graft the second message's nonce onto the first.
    const spliced = blob.slice(0, 66) + other2.slice(66, 114) + blob.slice(114);
    expect(() => decryptAsMerchant(spliced, merchant.secretKeyHex)).toThrow();
  });

  it("detects a swapped ephemeral key", () => {
    const blob = encryptForMerchant(VPA, merchant.publicKeyHex);
    const other2 = encryptForMerchant(VPA, merchant.publicKeyHex);
    const spliced = other2.slice(0, 66) + blob.slice(66);
    expect(() => decryptAsMerchant(spliced, merchant.secretKeyHex)).toThrow();
  });

  it("rejects a ciphertext too short to hold its own header", () => {
    expect(() => decryptAsMerchant("aabb", merchant.secretKeyHex)).toThrow(
      /shorter than/,
    );
    expect(() => decryptAsMerchant("", merchant.secretKeyHex)).toThrow(
      /shorter than/,
    );
  });

  it("rejects a public key of the wrong shape", () => {
    for (const bad of ["", "04" + merchant.publicKeyHex, merchant.publicKeyHex.slice(2), "zz".repeat(64)])
      expect(() => encryptForMerchant(VPA, bad)).toThrow(/128 hex characters|not hex/);
  });

  it("rejects a public key that is not on the curve", () => {
    // 128 hex characters of the right shape that do not describe a point.
    expect(() => encryptForMerchant(VPA, "ff".repeat(64))).toThrow();
  });

  it("rejects an ephemeral key that is not on the curve", () => {
    const blob = encryptForMerchant(VPA, merchant.publicKeyHex);
    const bogus = "02" + "ff".repeat(32) + blob.slice(66);
    expect(() => decryptAsMerchant(bogus, merchant.secretKeyHex)).toThrow();
  });

  it("rejects odd-length and non-hex input", () => {
    expect(() => decryptAsMerchant("abc", merchant.secretKeyHex)).toThrow(
      /even length/,
    );
    expect(() => decryptAsMerchant("zz".repeat(80), merchant.secretKeyHex)).toThrow(
      /not hex/,
    );
  });

  it("refuses to encrypt nothing", () => {
    expect(() => encryptForMerchant("", merchant.publicKeyHex)).toThrow(
      /nothing to encrypt/,
    );
  });
});

/**
 * A derived ECIES key means a merchant who clears their browser can still
 * read the orders addressed to them. A random one means those orders are
 * stuck until they time out.
 */
describe("ECIES keys derived from wallet entropy", () => {
  const entropy = (s: string) => new TextEncoder().encode(s);

  it("is deterministic: the same entropy always gives the same key", () => {
    const a = eciesKeysFromEntropy(entropy("a wallet signature"));
    const b = eciesKeysFromEntropy(entropy("a wallet signature"));
    expect(a.secretKeyHex).toBe(b.secretKeyHex);
    expect(a.publicKeyHex).toBe(b.publicKeyHex);
  });

  it("different wallets get different keys", () => {
    const a = eciesKeysFromEntropy(entropy("wallet one"));
    const b = eciesKeysFromEntropy(entropy("wallet two"));
    expect(a.secretKeyHex).not.toBe(b.secretKeyHex);
  });

  it("produces a key in the datum's format", () => {
    const k = eciesKeysFromEntropy(entropy("anything"));
    expect(k.secretKeyHex).toMatch(/^[0-9a-f]{64}$/);
    expect(k.publicKeyHex).toMatch(/^[0-9a-f]{128}$/);
  });

  it("round-trips a real payload", () => {
    const k = eciesKeysFromEntropy(entropy("merchant seed"));
    const ct = encryptForMerchant("chaiwala@okaxis", k.publicKeyHex);
    expect(decryptAsMerchant(ct, k.secretKeyHex)).toBe("chaiwala@okaxis");
  });

  it("survives degenerate entropy rather than producing an invalid scalar", () => {
    // All-zero and all-0xff both sit at the edges of the scalar range.
    for (const bytes of [new Uint8Array(32), new Uint8Array(32).fill(0xff)]) {
      const k = eciesKeysFromEntropy(bytes);
      expect(k.secretKeyHex).toMatch(/^[0-9a-f]{64}$/);
      const ct = encryptForMerchant("edge", k.publicKeyHex);
      expect(decryptAsMerchant(ct, k.secretKeyHex)).toBe("edge");
    }
  });
});

describe("disclosing one ciphertext for a dispute", () => {
  const merchant = generateEciesKeys();
  const ct = encryptForMerchant("shop.owner@okaxis", merchant.publicKeyHex);

  it("opens exactly the disclosed message", () => {
    const shared = discloseForCiphertext(ct, merchant.secretKeyHex);
    expect(openWithDisclosure(ct, shared)).toBe("shop.owner@okaxis");
  });

  it("opens nothing else the merchant was sent", () => {
    const other = encryptForMerchant("another.shop@ybl", merchant.publicKeyHex);
    const shared = discloseForCiphertext(ct, merchant.secretKeyHex);
    expect(() => openWithDisclosure(other, shared)).toThrow();
  });

  it("cannot be swapped for a value that names a different shop", () => {
    // Any other 32 bytes fail authentication rather than opening to
    // something else.
    expect(() => openWithDisclosure(ct, "11".repeat(32))).toThrow();
  });

  it("refuses to disclose with the wrong key", () => {
    expect(() => discloseForCiphertext(ct, generateEciesKeys().secretKeyHex)).toThrow();
  });

  it("does not reveal the merchant's secret", () => {
    const shared = discloseForCiphertext(ct, merchant.secretKeyHex);
    expect(shared).not.toContain(merchant.secretKeyHex);
    expect(shared).toMatch(/^[0-9a-f]{64}$/);
  });
});
