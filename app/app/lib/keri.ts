"use client";
import { signifyAgent, type IdentityAgent } from "@qrpay/sdk";
import type { Cip30Api } from "./wallet";

/**
 * The identity agent, running in the browser.
 *
 * WHY THE BROWSER. The passcode behind a KERIA client is the whole of its
 * authority: it derives every key the agent manages. If our server held
 * it, our server could sign attestations as any merchant — mint their
 * reputation, revoke it, attest trades they never did. That is the same
 * class of problem as the relayer key this project removed, and the answer
 * is the same: the party whose identity it is holds the key. signify is
 * built for exactly this, which is why it calls itself signing at the
 * edge: KERIA stores encrypted key material and never sees a decryption
 * key.
 *
 * WHY IT IS DERIVED, NOT STORED. A random passcode in localStorage is one
 * cleared browser away from a merchant losing their accumulated
 * reputation, with no way back. So it is derived from a CIP-30 `signData`
 * over a fixed message: Ed25519 signatures are deterministic, so the same
 * wallet always produces the same passcode, and reconnecting that wallet
 * anywhere recovers the same AID. Nothing secret is written to disk.
 *
 * The cost is one signature prompt per session, which is cached below.
 */

/** The message the passcode is derived from. Changing it changes every AID. */
const DERIVATION_MESSAGE = "anyqr identity passcode v1";

/** KERIA's passcode length. */
const BRAN_LENGTH = 21;

const B64URL =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Derive the passcode from a wallet signature over the fixed message. */
async function branFromWallet(api: Cip30Api, address: string): Promise<string> {
  const payload = Array.from(new TextEncoder().encode(DERIVATION_MESSAGE))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const { signature } = await api.signData(address, payload);

  // Hash the signature rather than slicing it: a passcode should not be a
  // prefix of a signature anyone can see once the COSE blob is published.
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(signature),
  );
  const bytes = new Uint8Array(digest);
  let out = "";
  for (let i = 0; i < BRAN_LENGTH; i++) out += B64URL[bytes[i] % B64URL.length];
  return out;
}

/** One agent per wallet address, for the life of the page. */
const agents = new Map<string, Promise<IdentityAgent>>();

export interface KeriConfig {
  url: string;
  bootUrl: string;
  witnesses: string[];
  witnessOobis: string[];
  toad?: number;
}

/**
 * The configured agent, or null when identity is not configured.
 *
 * Null is a supported state, not an error: everything except publishing an
 * attestation works without an agent, and a deployment that has not stood
 * one up should still take payments.
 */
export function keriConfig(): KeriConfig | null {
  const url = process.env.NEXT_PUBLIC_KERIA_URL?.trim();
  const bootUrl = process.env.NEXT_PUBLIC_KERIA_BOOT_URL?.trim();
  if (!url || !bootUrl) return null;
  const split = (v?: string) =>
    (v ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  return {
    url,
    bootUrl,
    witnesses: split(process.env.NEXT_PUBLIC_KERI_WITNESSES),
    witnessOobis: split(process.env.NEXT_PUBLIC_KERI_WITNESS_OOBIS),
    toad: process.env.NEXT_PUBLIC_KERI_TOAD
      ? Number(process.env.NEXT_PUBLIC_KERI_TOAD)
      : undefined,
  };
}

/**
 * Connect this wallet's identity agent.
 *
 * Prompts for one signature the first time per session. Throws if identity
 * is not configured, so callers should check `keriConfig()` and hide the
 * affordance rather than letting a user press a button that cannot work.
 */
export async function walletAgent(
  api: Cip30Api,
  address: string,
): Promise<IdentityAgent> {
  const cfg = keriConfig();
  if (!cfg)
    throw new Error(
      "identity is not configured: NEXT_PUBLIC_KERIA_URL and " +
        "NEXT_PUBLIC_KERIA_BOOT_URL are unset",
    );

  const held = agents.get(address);
  if (held) return held;

  const pending = (async () => {
    const bran = await branFromWallet(api, address);
    return signifyAgent({ ...cfg, bran });
  })();
  agents.set(address, pending);
  // A failed connection must not be cached, or the only way to retry is a
  // page reload.
  pending.catch(() => agents.delete(address));
  return pending;
}

/** The local name for a wallet's AID. Stable, so the AID is too. */
export const aidNameFor = (role: "buyer" | "merchant", pkh: string): string =>
  `${role}-${pkh.slice(0, 16)}`;

const aidKey = (role: "buyer" | "merchant", pkh: string) => `anyqr.aid.${role}.${pkh}`;

/**
 * This wallet's signify AID for `role`, as last seen in this browser.
 *
 * A cache, not a source. The AID is deterministic — the agent's passcode
 * is derived from the wallet, the name from its key hash — so remembering
 * it only spares a wallet signature when a screen wants to show or look
 * up the identity. Null until the agent has been asked once here.
 */
export function knownAid(role: "buyer" | "merchant", pkh: string): string | null {
  try {
    return localStorage.getItem(aidKey(role, pkh));
  } catch {
    return null;
  }
}

export function rememberAid(role: "buyer" | "merchant", pkh: string, aid: string): void {
  try {
    localStorage.setItem(aidKey(role, pkh), aid);
  } catch {
    /* only a cache: the agent can always answer again */
  }
}

/**
 * The signify AID this wallet acts under for `role`, from its agent —
 * created, with witnesses, on first use.
 *
 * Every identity-bearing thing must carry THIS identifier: the anchor,
 * each quote and attestation, and the AID an accepted order names in its
 * datum. They have to be one and the same, or an order points at an
 * identity whose track record lives somewhere else. And Catalyst counts an
 * identity transaction only when it carries a signify-issued identifier,
 * one with a witnessed key event log behind it — a device key has none.
 */
export async function walletAid(
  api: Cip30Api,
  address: string,
  role: "buyer" | "merchant",
  pkh: string,
): Promise<string> {
  const agent = await walletAgent(api, address);
  const aid = await agent.aidFor(aidNameFor(role, pkh));
  rememberAid(role, pkh, aid);
  return aid;
}
