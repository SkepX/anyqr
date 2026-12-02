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

export interface StablecoinInfo {
  /** What the UI calls it. */
  symbol: string;
  policyId: string;
  assetName: string;
  decimals: number;
  issuer?: string;
}

/**
 * Stablecoins whose identifiers were checked ON CHAIN, by network, so a
 * deployment can name them by symbol instead of pasting a policy id.
 *
 * Checked 2026-12-02:
 *   USDCx  Circle's xReserve docs list both ids ("supported blockchains
 *          and domains"); confirmed on mainnet through Koios (registry
 *          ticker USDCx, 6 decimals, ~35.8M supply) and on Preprod through
 *          Blockfrost (ticker USDCx, 6 decimals).
 *   USDM   Moneta's, CIP-68 (333) "USDM"; mainnet through Koios (registry
 *          ticker USDM, 6 decimals).
 *
 * A wrong id here would pin the escrow to someone else's token, so add one
 * only after looking it up on chain the same way.
 */
export const KNOWN_STABLECOINS: Readonly<Record<Network, readonly StablecoinInfo[]>> = {
  Mainnet: [
    {
      symbol: "USDM",
      policyId: "c48cbb3d5e57ed56e276bc45f99ab39abe94e6cd7ac39fb402da47ad",
      assetName: "0014df105553444d",
      decimals: 6,
      issuer: "Moneta",
    },
    {
      symbol: "USDCx",
      policyId: "1f3aec8bfe7ea4fe14c5f121e2a92e301afe414147860d557cac7e34",
      assetName: "5553444378",
      decimals: 6,
      issuer: "Circle (xReserve)",
    },
  ],
  Preprod: [
    {
      symbol: "USDCx",
      policyId: "31dde3db98ad05feb688d4dbb146b3b6054e1246cbcef98c79b0bf66",
      assetName: "5553444378",
      decimals: 6,
      issuer: "Circle (xReserve testnet)",
    },
  ],
  Preview: [],
};

/**
 * The stablecoins this deployment accepts; the first is the default.
 *
 * `STABLECOINS` is a comma-separated list. Each entry is either a symbol
 * from `KNOWN_STABLECOINS` for this network, or `SYMBOL=policyid.assetname`
 * for a coin of your own, such as a testnet's self-minted tUSDM:
 *
 *   STABLECOINS=USDM,USDCx                              (mainnet)
 *   STABLECOINS=tUSDM=e675…f4c9.0014df10745553444d,USDCx (Preprod)
 *
 * Unset, it is the single coin in TUSDC_POLICY_ID/TUSDC_ASSET_NAME, called
 * STABLECOIN_SYMBOL — how every deployment was configured before.
 *
 * Every coin must have 6 decimals: amounts are carried in millionths
 * throughout, and a coin with different decimals would be quoted wrong by
 * orders of magnitude.
 */
export function stablecoinsFromEnv(env: Env, network: Network): StablecoinInfo[] {
  const raw = env.STABLECOINS?.trim();
  let coins: StablecoinInfo[];
  if (!raw) {
    const policyId = env.TUSDC_POLICY_ID?.trim().toLowerCase();
    if (!policyId) throw new Error("set STABLECOINS, or TUSDC_POLICY_ID for a single coin");
    coins = [
      {
        symbol: env.STABLECOIN_SYMBOL?.trim() || (network === "Mainnet" ? "USDM" : "tUSDM"),
        policyId,
        assetName: env.TUSDC_ASSET_NAME?.trim().toLowerCase() ?? "",
        decimals: 6,
      },
    ];
  } else {
    coins = raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((entry) => {
        const custom = /^([A-Za-z][A-Za-z0-9]{0,15})=([0-9a-fA-F]{56})\.((?:[0-9a-fA-F]{2}){0,32})$/.exec(entry);
        if (custom)
          return { symbol: custom[1], policyId: custom[2].toLowerCase(), assetName: custom[3].toLowerCase(), decimals: 6 };
        const known = KNOWN_STABLECOINS[network].find((c) => c.symbol.toLowerCase() === entry.toLowerCase());
        if (!known)
          throw new Error(
            `STABLECOINS: "${entry}" is not a known stablecoin on ${network}; write it as SYMBOL=policyid.assetname`,
          );
        return { ...known };
      });
  }
  if (coins.length === 0) throw new Error("STABLECOINS names no coin");
  if (new Set(coins.map((c) => c.policyId + c.assetName)).size !== coins.length)
    throw new Error("STABLECOINS names a coin twice");
  if (new Set(coins.map((c) => c.symbol.toLowerCase())).size !== coins.length)
    throw new Error("STABLECOINS uses one symbol for two coins");
  for (const c of coins)
    if (c.decimals !== 6) throw new Error(`${c.symbol} has ${c.decimals} decimals; anyqr carries amounts in millionths`);
  return coins;
}

/** The stablecoins and the resolver set, as the validator parameter takes them. */
export function settlementFromEnv(env: Env, network: Network, adminPkh: string): Settlement {
  return {
    stablecoins: stablecoinsFromEnv(env, network).map(({ policyId, assetName }) => ({ policyId, assetName })),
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
