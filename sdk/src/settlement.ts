/**
 * The escrow's deployment settings, read from the environment the same way
 * everywhere.
 *
 * The app and the operational scripts both apply the validator's
 * parameters, and each parameter is part of the script's address. Two
 * readers that disagreed by one resolver would build two different
 * escrows: the app placing orders at one address while the scripts watch
 * another. So there is one reader, here.
 */
import { paymentCredentialOf } from "@lucid-evolution/lucid";
import type { Settlement } from "./blueprint.js";
import type { Network } from "./network.js";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The payment key hash of a KEY address.
 *
 * Refuses a script address: its credential hash names a script, not a key
 * anyone holds, and a fee or resolver bound to it could never sign or
 * spend.
 */
export function keyHashOfAddress(address: string, what: string): string {
  const cred = paymentCredentialOf(address);
  if (cred.type !== "Key")
    throw new Error(`${what} must be a key address; a script address names no key anyone holds`);
  return cred.hash;
}

/**
 * Who settles disputes, and how many must agree.
 *
 * `RESOLVER_PKHS` lists payment key hashes or key addresses, comma
 * separated; `RESOLVER_THRESHOLD` defaults to a majority. Unset, it is the
 * admin alone at a threshold of 1 — acceptable on a testnet, refused on
 * mainnet, where one key deciding disputed funds is the risk the threshold
 * replaced.
 */
export function resolversFromEnv(
  env: Env,
  network: Network,
  adminPkh: string,
): { keys: string[]; threshold: number } {
  const raw = env.RESOLVER_PKHS?.trim();
  if (!raw) {
    if (network === "Mainnet")
      throw new Error("RESOLVER_PKHS must name the resolvers on mainnet; one admin key may not settle disputes");
    return { keys: [adminPkh], threshold: 1 };
  }
  const keys = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (s.startsWith("addr") ? keyHashOfAddress(s, "a resolver") : s.toLowerCase()));
  for (const k of keys)
    if (!/^[0-9a-f]{56}$/.test(k)) throw new Error(`RESOLVER_PKHS: "${k}" is not a key hash or address`);
  if (new Set(keys).size !== keys.length) throw new Error("RESOLVER_PKHS names a resolver twice");
  const threshold = Number(env.RESOLVER_THRESHOLD ?? Math.floor(keys.length / 2) + 1);
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > keys.length)
    throw new Error(`RESOLVER_THRESHOLD must be between 1 and ${keys.length}`);
  if (network === "Mainnet" && threshold < 2)
    throw new Error("RESOLVER_THRESHOLD must be at least 2 on mainnet");
  return { keys, threshold };
}

/** The stablecoin and the resolver set, as the validator parameter takes them. */
export function settlementFromEnv(env: Env, network: Network, adminPkh: string): Settlement {
  const policyId = env.TUSDC_POLICY_ID?.trim();
  const assetName = env.TUSDC_ASSET_NAME?.trim() ?? "";
  if (!policyId) throw new Error("TUSDC_POLICY_ID is not set");
  return {
    stablecoin: { policyId: policyId.toLowerCase(), assetName: assetName.toLowerCase() },
    resolvers: resolversFromEnv(env, network, adminPkh),
  };
}

/**
 * Refuse to run against an escrow other than the one deployed.
 *
 * Every parameter moves the address, so a typo in any of them would put
 * new orders at a fresh, empty script while the live orders sit where
 * nothing looks. `ESCROW_SCRIPT_HASH` pins the expected hash; on mainnet
 * it is required.
 */
export function assertEscrowHash(actual: string, env: Env, network: Network): void {
  const expected = env.ESCROW_SCRIPT_HASH?.trim().toLowerCase();
  if (!expected) {
    if (network === "Mainnet")
      throw new Error(`ESCROW_SCRIPT_HASH must be set on mainnet (this configuration builds ${actual})`);
    return;
  }
  if (expected !== actual.toLowerCase())
    throw new Error(
      `the escrow these settings build is ${actual}, but ESCROW_SCRIPT_HASH says ${expected} — a parameter differs from the deployment`,
    );
}
