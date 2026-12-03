"use client";
import { eciesKeysFromEntropy, publicKeyFromSecret } from "@qrpay/sdk";

/**
 * The merchant desk's local settings: its encryption key, its per-order
 * ceiling and its profile.
 *
 * ITS IDENTITY IS NOT HERE. The AID a merchant acts under — the one an
 * accepted order names in its datum, and the one their anchor, quotes and
 * attestations carry — is the signify AID their KERI agent holds, from
 * `walletAid` in lib/keri. This file used to generate a key on the device
 * and use its basic (B) prefix as the AID. A basic prefix has no key event
 * log, so it could never carry a seal, never count as identity use, and
 * pointed every order at an identity with no history.
 *
 * KEY HANDLING. What is kept here lives in this browser's localStorage and
 * controls no funds. Every access is guarded, because storage throws in
 * private windows and can come back empty.
 */

const ECIES_KEY = "anyqr.merchant.eciesSecret";
const CEILING_KEY = "anyqr.merchant.maxOrderUsdc";
const PROFILE_KEY = "anyqr.merchant.profile";

/** Default per-order ceiling, in USDC units (6dp) — 100 USDC. */
export const DEFAULT_MAX_ORDER_USDC = BigInt(100_000_000);

/** Whether this browser lets the desk keep anything at all. */
export function storageWritable(): boolean {
  try {
    const k = "anyqr.probe";
    localStorage.setItem(k, "1");
    localStorage.removeItem(k);
    return true;
  } catch {
    return false;
  }
}

/** The ceiling this merchant will accept, in USDC units. */
export function maxOrderUsdc(): bigint {
  try {
    const raw = localStorage.getItem(CEILING_KEY);
    if (raw && /^\d+$/.test(raw)) {
      const v = BigInt(raw);
      if (v > BigInt(0)) return v;
    }
  } catch {
    /* fall through to the default */
  }
  return DEFAULT_MAX_ORDER_USDC;
}

export function setMaxOrderUsdc(units: bigint): void {
  try {
    localStorage.setItem(CEILING_KEY, units.toString());
  } catch {
    /* a ceiling we cannot persist falls back to the default next load */
  }
}

/* -------------------------------------------------------------------- */
/* The ECIES key buyers encrypt the shop QR to                           */
/* -------------------------------------------------------------------- */

/**
 * This desk's secp256k1 keypair for receiving encrypted payment addresses.
 *
 * Separate from the AID's Ed25519 key on purpose: different curve,
 * different job. The AID says who the merchant is; this key is what a
 * buyer encrypts the shop's QR to, so that only the merchant holding the
 * order can read it.
 *
 * It MUST persist. The buyer encrypts to whatever public key was published
 * when the order was accepted, so a key that changed between accepting and
 * reading would leave the address undecryptable and the order stuck.
 *
 * READ-ONLY AND SYNCHRONOUS. It returns what is stored; it does not
 * create anything. `ensureEciesKeys` below is what puts a key there, and
 * it derives one from the wallet so a cleared browser is recoverable.
 * Generating a fresh random key here — which this used to do — meant a
 * merchant who cleared their browser silently got a NEW key, published it
 * on their next anchor, and could never again read the orders addressed
 * to the old one. A reload looked like it had worked.
 */
export function eciesKeys(): { secretKeyHex: string; publicKeyHex: string } | null {
  try {
    const existing = localStorage.getItem(ECIES_KEY);
    if (existing && /^[0-9a-f]{64}$/.test(existing))
      return {
        secretKeyHex: existing,
        publicKeyHex: publicKeyFromSecret(existing),
      };
  } catch {
    return null;
  }
  return null;
}

/** The message the ECIES key is derived from. Changing it changes every key. */
const ECIES_DERIVATION_MESSAGE = "anyqr payment-address key v1";

/**
 * Make sure this desk has an ECIES key, deriving one from the wallet.
 *
 * Same reasoning as the AID's passcode: a random key in localStorage is
 * one cleared browser away from a merchant who can no longer read the
 * shop addresses buyers encrypted to them, with no way back. Ed25519
 * signatures are deterministic, so the same wallet always derives the
 * same key and reconnecting anywhere recovers it.
 *
 * AN EXISTING KEY IS NEVER REPLACED. A desk that already holds a random
 * one keeps it, because orders already in flight were encrypted to it and
 * swapping it would strand exactly the funds this is meant to protect.
 * Only a desk with no key at all gets a derived one.
 */
export async function ensureEciesKeys(
  api: { signData: (addr: string, payload: string) => Promise<{ signature: string }> },
  address: string,
): Promise<{ secretKeyHex: string; publicKeyHex: string } | null> {
  const held = eciesKeys();
  if (held) return held;

  const payload = Array.from(new TextEncoder().encode(ECIES_DERIVATION_MESSAGE))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const { signature } = await api.signData(address, payload);
  // Hash the signature rather than using it directly: the COSE blob is
  // published, and a secret key should not be a slice of something public.
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(signature),
  );
  const derived = eciesKeysFromEntropy(new Uint8Array(digest));
  try {
    localStorage.setItem(ECIES_KEY, derived.secretKeyHex);
  } catch {
    // Storage refused, but the key is still derivable from the wallet, so
    // the next call recovers it rather than inventing a different one.
  }
  return derived;
}

/* -------------------------------------------------------------------- */
/* The merchant's own settings                                           */
/* -------------------------------------------------------------------- */

/**
 * What a merchant declares about themselves.
 *
 * Held locally for now. These are exactly the fields a CIP-0170 merchant
 * record carries — display name, the corridors they can actually settle,
 * and the ECIES key buyers encrypt to — so when AIDs can be issued through
 * an agent this becomes the payload of an anchor rather than a new shape to
 * design.
 *
 * `corridors` is the operative field: reputation means nothing if it does
 * not say which rail and currency it was earned on.
 */
export interface MerchantProfile {
  displayName: string;
  /** Rails this merchant can settle, as `RAIL:CCY`. */
  corridors: string[];
}

export const EMPTY_PROFILE: MerchantProfile = {
  displayName: "",
  corridors: [],
};

export function merchantProfile(): MerchantProfile {
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    if (!raw) return EMPTY_PROFILE;
    const parsed = JSON.parse(raw) as Partial<MerchantProfile>;
    return {
      displayName:
        typeof parsed.displayName === "string" ? parsed.displayName.slice(0, 64) : "",
      corridors: Array.isArray(parsed.corridors)
        ? parsed.corridors.filter((c): c is string => typeof c === "string")
        : [],
    };
  } catch {
    return EMPTY_PROFILE;
  }
}

/**
 * Fired on `window` when this tab saves the profile. The quote desk and the
 * board read the corridors once on mount; on a desk set up for the first
 * time the profile is saved after they mounted, so without this they showed
 * no corridor ("— live quotes … Reading the chain…") until a reload.
 */
export const PROFILE_EVENT = "anyqr:merchant-profile";

export function setMerchantProfile(p: MerchantProfile): void {
  try {
    localStorage.setItem(PROFILE_KEY, JSON.stringify(p));
  } catch {
    /* an unsaved profile falls back to empty next load */
  }
  window.dispatchEvent(new Event(PROFILE_EVENT));
}

/** Calls `fn` whenever the profile changes, in this tab or another. */
export function onMerchantProfile(fn: () => void): () => void {
  const storage = (e: StorageEvent) => {
    if (e.key === PROFILE_KEY) fn();
  };
  window.addEventListener(PROFILE_EVENT, fn);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(PROFILE_EVENT, fn);
    window.removeEventListener("storage", storage);
  };
}

/** Whether this desk is configured enough to take orders. */
export function deskReady(): boolean {
  const p = merchantProfile();
  return (
    p.displayName.trim().length > 0 &&
    p.corridors.length > 0 &&
    storageWritable() &&
    eciesKeys() !== null
  );
}
