/**
 * Which chain we are on, and everything that follows from it.
 *
 * The network used to be a string literal repeated in about fifteen places
 * — Blockfrost hosts, `validatorToAddress`, explorer links, the CIP-30
 * network-id check — every one of them saying "Preprod". Mainnet is not a
 * find-and-replace away when the answer is spread like that, and a single
 * missed site is a transaction built against the wrong chain.
 *
 * So the network is resolved once, from `CARDANO_NETWORK`, and every
 * derived value comes from here.
 */

/** The networks Lucid names, which is also what `validatorToAddress` takes. */
export type Network = "Mainnet" | "Preprod" | "Preview";

export const NETWORKS: readonly Network[] = ["Mainnet", "Preprod", "Preview"];

/**
 * Parse a network name, case-insensitively.
 *
 * Throws on anything unrecognised rather than defaulting. A typo in
 * `CARDANO_NETWORK` silently falling back to Preprod is how a mainnet
 * deployment quietly keeps talking to a testnet.
 */
export function parseNetwork(value: string | undefined | null): Network {
  const found = NETWORKS.find(
    (n) => n.toLowerCase() === String(value ?? "").trim().toLowerCase(),
  );
  if (!found)
    throw new Error(
      `CARDANO_NETWORK must be one of ${NETWORKS.join(", ")}, got ${JSON.stringify(value)}`,
    );
  return found;
}

/** Blockfrost API root for a network. */
export function blockfrostUrl(network: Network): string {
  const host =
    network === "Mainnet"
      ? "cardano-mainnet"
      : network === "Preprod"
        ? "cardano-preprod"
        : "cardano-preview";
  return `https://${host}.blockfrost.io/api/v0`;
}

/**
 * Koios root for a network.
 *
 * Koios needs no API key, which is the point of having it: there is no
 * account for a provider to attach our query pattern to, and no quota
 * belonging to anyone else. It is the fallback, not the default —
 * community infrastructure with no service level we are entitled to.
 *
 * Note what a fallback does NOT buy. The escrow address and the
 * order-token policy are published deliberately (§3.2), so sustained
 * queries against them identify this project to whoever serves them,
 * whatever name is on the key. Only our own node avoids that, and that
 * is a provisioning decision rather than a provider string.
 */
export function koiosUrl(network: Network): string {
  const host =
    network === "Mainnet"
      ? "api"
      : network === "Preprod"
        ? "preprod"
        : "preview";
  return `https://${host}.koios.rest/api/v1`;
}

/** Cardanoscan root for a network. */
export function explorerUrl(network: Network): string {
  const sub =
    network === "Mainnet"
      ? ""
      : network === "Preprod"
        ? "preprod."
        : "preview.";
  return `https://${sub}cardanoscan.io`;
}

export const explorerTxUrl = (network: Network, txHash: string): string =>
  `${explorerUrl(network)}/transaction/${txHash}`;

export const explorerAddressUrl = (network: Network, address: string): string =>
  `${explorerUrl(network)}/address/${address}`;

/**
 * The id CIP-30 wallets report: 1 for mainnet, 0 for every testnet.
 *
 * Used to refuse a transaction when the connected wallet is on a different
 * chain than the app — which otherwise fails deep inside tx building with
 * an error nobody can read.
 */
export const networkId = (network: Network): 0 | 1 =>
  network === "Mainnet" ? 1 : 0;

/** Human name for the ada unit on this network, for UI copy. */
export const adaSymbol = (network: Network): string =>
  network === "Mainnet" ? "ADA" : "tADA";
