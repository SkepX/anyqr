/**
 * ECIES over secp256k1 — encrypting the shop's QR to the merchant who took
 * the order.
 *
 * WHY. The payment address is the one piece of an order that must not be
 * public. It identifies the shop, and on a rail like UPI or Pix it is
 * enough to send money to them. The escrow datum has always had a field
 * for it and a `SetPaymentAddr` redeemer to fill it — but nothing encrypted
 * anything, the app never called that redeemer, and the address travelled
 * in clear text through a public blob store instead. This is the missing
 * half.
 *
 * SHAPE. Standard ECIES with an ephemeral sender key:
 *
 *   1. the buyer generates a one-time keypair;
 *   2. ECDH against the merchant's published public key gives a shared
 *      secret only those two can compute;
 *   3. HKDF-SHA256 turns it into a symmetric key;
 *   4. XChaCha20-Poly1305 encrypts the address under it.
 *
 * The ephemeral public key ships with the ciphertext so the merchant can
 * redo step 2. Forward secrecy comes free: the buyer throws their ephemeral
 * key away, so even they cannot decrypt the message afterwards.
 *
 * Poly1305 makes this authenticated encryption, which matters more than it
 * might look: without it a tampered ciphertext would decrypt to garbage
 * that the merchant might try to pay.
 *
 * WIRE FORMAT, all hex, as the datum's ByteArray:
 *
 *   ephemeral public key   33 bytes, compressed
 *   nonce                  24 bytes
 *   ciphertext + tag       plaintext length + 16
 */
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";

/** Domain separation, so a key derived here is useless anywhere else. */
const HKDF_INFO = new TextEncoder().encode("anyqr/ecies/v1");

const EPHEMERAL_BYTES = 33;
const NONCE_BYTES = 24;
const TAG_BYTES = 16;

/** Shortest possible ciphertext: the header plus an empty authenticated body. */
const MIN_CIPHERTEXT_BYTES = EPHEMERAL_BYTES + NONCE_BYTES + TAG_BYTES;

const toHex = (b: Uint8Array): string =>
  [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) throw new Error("hex must have an even length");
  if (!/^[0-9a-fA-F]*$/.test(hex)) throw new Error("not hex");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++)
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * A merchant's ECIES keypair.
 *
 * `publicKeyHex` is the 64-byte uncompressed point WITHOUT the leading
 * 0x04 — 128 hex characters, which is the shape the identity record's
 * `eciesPubkey` and the escrow datum's `merchant_pubkey` both specify.
 */
export interface EciesKeys {
  secretKeyHex: string;
  publicKeyHex: string;
}

export function generateEciesKeys(): EciesKeys {
  const secretKey = secp256k1.utils.randomSecretKey();
  return {
    secretKeyHex: toHex(secretKey),
    publicKeyHex: publicKeyFromSecret(toHex(secretKey)),
  };
}

/** The 128-hex public key for a secret, in the datum's format. */
export function publicKeyFromSecret(secretKeyHex: string): string {
  const uncompressed = secp256k1.getPublicKey(fromHex(secretKeyHex), false);
  // Drop the 0x04 uncompressed-point prefix: the datum stores x||y only.
  return toHex(uncompressed.slice(1));
}

/** Put the 0x04 prefix back so the curve library will accept the point. */
function pointFromDatum(publicKeyHex: string): Uint8Array {
  if (!/^[0-9a-fA-F]{128}$/.test(publicKeyHex))
    throw new Error(
      `a merchant ECIES key is 128 hex characters (x||y, no 0x04 prefix), got ${publicKeyHex.length}`,
    );
  const xy = fromHex(publicKeyHex);
  const point = new Uint8Array(65);
  point[0] = 0x04;
  point.set(xy, 1);
  // Throws if the point is not actually on the curve — a public key that
  // is not a public key would otherwise produce a shared secret that the
  // merchant could never reproduce.
  secp256k1.Point.fromBytes(point).assertValidity();
  return point;
}

/** HKDF over the ECDH output, bound to both public keys. */
function deriveKey(shared: Uint8Array, ephemeralPub: Uint8Array): Uint8Array {
  // The ephemeral key goes in the salt so the derived key is bound to this
  // exact exchange, not just to the shared secret.
  return hkdf(sha256, shared, ephemeralPub, HKDF_INFO, 32);
}

/**
 * Encrypt a payment address to a merchant's published key.
 *
 * Returns hex, ready to go straight into the datum's
 * `encrypted_payment_addr`.
 */
export function encryptForMerchant(
  plaintext: string,
  merchantPublicKeyHex: string,
): string {
  if (plaintext.length === 0) throw new Error("nothing to encrypt");
  const merchantPoint = pointFromDatum(merchantPublicKeyHex);

  const ephemeralSecret = secp256k1.utils.randomSecretKey();
  const ephemeralPub = secp256k1.getPublicKey(ephemeralSecret, true);

  // getSharedSecret returns a compressed point; its x coordinate is the
  // ECDH output, so drop the parity byte.
  const shared = secp256k1.getSharedSecret(ephemeralSecret, merchantPoint).slice(1);
  const key = deriveKey(shared, ephemeralPub);

  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const body = xchacha20poly1305(key, nonce).encrypt(
    new TextEncoder().encode(plaintext),
  );

  const out = new Uint8Array(ephemeralPub.length + nonce.length + body.length);
  out.set(ephemeralPub, 0);
  out.set(nonce, ephemeralPub.length);
  out.set(body, ephemeralPub.length + nonce.length);
  return toHex(out);
}

/**
 * Decrypt an address the buyer encrypted to this merchant.
 *
 * Throws on a ciphertext that has been altered, was encrypted to someone
 * else, or is malformed — all of which are the same answer to the merchant:
 * do not pay this.
 */
export function decryptAsMerchant(
  ciphertextHex: string,
  secretKeyHex: string,
): string {
  const blob = fromHex(ciphertextHex);
  if (blob.length < MIN_CIPHERTEXT_BYTES)
    throw new Error(
      `ciphertext is ${blob.length} bytes, shorter than the ${MIN_CIPHERTEXT_BYTES}-byte minimum`,
    );

  const ephemeralPub = blob.slice(0, EPHEMERAL_BYTES);
  const nonce = blob.slice(EPHEMERAL_BYTES, EPHEMERAL_BYTES + NONCE_BYTES);
  const body = blob.slice(EPHEMERAL_BYTES + NONCE_BYTES);

  // Reject a bogus ephemeral point before doing any key agreement with it.
  secp256k1.Point.fromBytes(ephemeralPub).assertValidity();

  const shared = secp256k1
    .getSharedSecret(fromHex(secretKeyHex), ephemeralPub)
    .slice(1);
  const key = deriveKey(shared, ephemeralPub);

  // Poly1305 fails here if anything was altered.
  const plain = xchacha20poly1305(key, nonce).decrypt(body);
  return new TextDecoder().decode(plain);
}

/**
 * The ECDH output of ONE ciphertext, so a merchant can let someone else
 * open exactly that message.
 *
 * A dispute needs the shop's address — resolvers cannot judge "did the
 * merchant pay this shop?" without it — but it was encrypted to the
 * merchant alone. Revealing the merchant's ECIES secret would open every
 * order they ever took. This reveals the shared secret of one exchange
 * instead, which opens this ciphertext and nothing else: every ciphertext
 * has its own ephemeral key.
 *
 * It is checkable, too. `openWithDisclosure` derives the key from it and
 * Poly1305 authenticates what comes out, so a merchant cannot disclose a
 * value that opens the on-chain ciphertext to some other shop.
 */
export function discloseForCiphertext(
  ciphertextHex: string,
  secretKeyHex: string,
): string {
  const { ephemeralPub } = splitCiphertext(ciphertextHex);
  const shared = secp256k1
    .getSharedSecret(fromHex(secretKeyHex), ephemeralPub)
    .slice(1);
  // Prove it opens the message before handing it out.
  openWithDisclosure(ciphertextHex, toHex(shared));
  return toHex(shared);
}

/** Open a ciphertext with the shared secret `discloseForCiphertext` gave. */
export function openWithDisclosure(ciphertextHex: string, sharedHex: string): string {
  if (!/^[0-9a-fA-F]{64}$/.test(sharedHex))
    throw new Error("a disclosure is a 32-byte shared secret, 64 hex characters");
  const { ephemeralPub, nonce, body } = splitCiphertext(ciphertextHex);
  const key = deriveKey(fromHex(sharedHex), ephemeralPub);
  return new TextDecoder().decode(xchacha20poly1305(key, nonce).decrypt(body));
}

function splitCiphertext(ciphertextHex: string) {
  const blob = fromHex(ciphertextHex);
  if (blob.length < MIN_CIPHERTEXT_BYTES)
    throw new Error(
      `ciphertext is ${blob.length} bytes, shorter than the ${MIN_CIPHERTEXT_BYTES}-byte minimum`,
    );
  const ephemeralPub = blob.slice(0, EPHEMERAL_BYTES);
  secp256k1.Point.fromBytes(ephemeralPub).assertValidity();
  return {
    ephemeralPub,
    nonce: blob.slice(EPHEMERAL_BYTES, EPHEMERAL_BYTES + NONCE_BYTES),
    body: blob.slice(EPHEMERAL_BYTES + NONCE_BYTES),
  };
}

/** How long a ciphertext will be, in hex characters, for a given address. */
export const ciphertextHexLength = (plaintextBytes: number): number =>
  (EPHEMERAL_BYTES + NONCE_BYTES + TAG_BYTES + plaintextBytes) * 2;

/**
 * Derive an ECIES secret deterministically from arbitrary entropy.
 *
 * WHY DERIVED RATHER THAN RANDOM. A random key lives in one browser's
 * localStorage, and a merchant who clears it can no longer read the
 * encrypted shop addresses buyers sent them — the orders are stuck until
 * they time out. The AID's passcode already avoids this by deriving from
 * a wallet signature, so the same wallet recovers the same identity
 * anywhere. This gives the ECIES key the same property.
 *
 * `entropy` must be secret and reproducible: a CIP-30 `signData`
 * signature over a fixed message is both, because Ed25519 signatures are
 * deterministic.
 *
 * The digest is reduced into the valid scalar range rather than used
 * raw. A secp256k1 secret must lie in [1, n-1], and while a SHA-256
 * output landing outside that is astronomically unlikely, "astronomically
 * unlikely" is not the same as "cannot", and the failure would be an
 * unreadable key rather than an error anyone could act on.
 */
export function eciesKeysFromEntropy(entropy: Uint8Array): EciesKeys {
  const n = secp256k1.Point.Fn.ORDER;
  let x = BigInt("0x" + toHex(entropy)) % (n - 1n);
  if (x < 1n) x = 1n;
  const secretKeyHex = x.toString(16).padStart(64, "0");
  return { secretKeyHex, publicKeyHex: publicKeyFromSecret(secretKeyHex) };
}
