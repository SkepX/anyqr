import type { LucidEvolution, UTxO } from "@lucid-evolution/lucid";
import { validatorToScriptHash } from "@lucid-evolution/lucid";
import { createClient } from "./client.js";
import { applyEscrowParams } from "./escrow.js";
import { ESCROW_CODE } from "./escrow-code.js";
import type { StablecoinInfo } from "./settlement.js";

/**
 * anyqr's live escrows, so a wallet or an app can place and settle orders
 * with this package and a Cardano provider alone: no anyqr server, no
 * config endpoint, nothing to trust but the chain.
 *
 * Every value here is a parameter the escrow was built with, so a wrong one
 * cannot misdirect an order: it builds a different script, and
 * `anyqrClient` refuses to run unless the result is `scriptHash`, the
 * escrow the merchants watch. Checked against the chain on 13 December 2026.
 */
export interface Deployment {
  network: "Mainnet" | "Preprod";
  /** The escrow's script hash, which is also the order token's policy id. */
  scriptHash: string;
  scriptAddress: string;
  /** Live since (UTC date). An escrow is replaced, never changed. */
  since: string;
  /**
   * The key the protocol fee is paid to. It is also the escrow's fee
   * parameter and the datum's `admin` field, which nothing acts on.
   */
  adminPkh: string;
  /** The fee every order agrees at placement, and the full address it is paid to. */
  fee: { bps: number; address: string };
  /** The coins an order may lock. The first is the default. */
  stablecoins: readonly StablecoinInfo[];
  /** The keys that rule on a dispute, and how many must sign. */
  resolvers: { keys: readonly string[]; threshold: number };
}

export const DEPLOYMENTS: Readonly<Record<Deployment["network"], Deployment>> = {
  Mainnet: {
    network: "Mainnet",
    scriptHash: "43bcfa82718af47cec3f871d4cb0aecdbaa204780290b759faee5123",
    scriptAddress: "addr1w9pme75zwx90gl8v87r36n9s4mxm4gsy0qpfpd6elth9zgczmnakp",
    since: "2026-12-12",
    adminPkh: "78c9b42eefa3387239c8c94d1bcc7aabb7aa49a850ca6f4f37cd11a4",
    fee: {
      bps: 25,
      address:
        "addr1q9uvndpwa73nsu3eery56x7v024m02jf4pgv5m60xlx3rf9w3sfj7hpynka36ysnvmg4wq9nfd9ewkkfa43fyatekzysc6ezeg",
    },
    stablecoins: [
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
    resolvers: {
      keys: [
        "7c3bbe0b91aa4d01aab1b1aed94663ef70276d71fb70cd37d46436bf",
        "5d1babce57ba9e86eab846e42a9e7364e7dc7a0854bd5ba60fbb932b",
        "55df308b9c1d7bedd35696cb4f595c005f94403c56d5925eb99fe2b6",
      ],
      threshold: 2,
    },
  },
  Preprod: {
    network: "Preprod",
    scriptHash: "ebdc8744301d125e25ce4bdabff08cbfca60c8d3f6e30b271d104148",
    scriptAddress: "addr_test1wr4aep6yxqw3yh39ee9a40ls3jlu5cxg60mwxze8r5gyzjqanvmhn",
    since: "2026-12-12",
    adminPkh: "49cc702cbbe6b13923f521bd3c64db98b651d8ebe15f0febb87d7122",
    fee: {
      bps: 25,
      address:
        "addr_test1qpyucupvh0ntzwfr75sm60rymwvtv5wca0s47rlthp7hzgnezu2pxa9s83gtcxtgpsafqlp4yhlyl00j5q2fwkrj38xs38xupq",
    },
    stablecoins: [
      {
        symbol: "tUSDM",
        policyId: "e675b46e4d2242c991a8932a99db3044e80515ae14b4c4ccf6b3f4c9",
        assetName: "0014df10745553444d",
        decimals: 6,
        issuer: "anyqr (test coin)",
      },
      {
        symbol: "USDCx",
        policyId: "31dde3db98ad05feb688d4dbb146b3b6054e1246cbcef98c79b0bf66",
        assetName: "5553444378",
        decimals: 6,
        issuer: "Circle (xReserve testnet)",
      },
    ],
    resolvers: {
      keys: [
        "ba67adbf49e86cbe537ade000619e5700a14b48fb5d10df7ac1cd569",
        "9b5a62cc8c967889ce09b848117bebf6b1f6ab2fa29d67a25dbcef54",
        "4e19eaacbf56df386746d0113f99daa262024cd4ae7a553734759468",
      ],
      threshold: 2,
    },
  },
};

/** The escrow a deployment runs, built from the code in this package. */
export function deploymentValidator(d: Deployment) {
  return applyEscrowParams(ESCROW_CODE, {
    feePkh: d.adminPkh,
    minFeeBps: d.fee.bps,
    settlement: { stablecoins: d.stablecoins, resolvers: d.resolvers },
  });
}

export interface AnyqrClientOptions {
  /** The default coin by symbol ("USDM", "USDCx", "tUSDM"). The first listed if omitted. */
  stablecoin?: string;
  /** A UTxO holding the escrow as a reference script, if one is published. */
  escrowRef?: UTxO;
}

/**
 * A client for anyqr's live escrow on the Lucid instance's network.
 *
 * The wallet is whatever the Lucid instance has selected: a CIP-30 wallet
 * through `lucid.selectWallet.fromAPI(await window.cardano.<name>.enable())`,
 * or a seed on a server. Orders placed through it are the orders anyqr's
 * merchants see and accept, because they sit at the same address.
 *
 * Throws if the network has no deployment, or if the escrow built here is
 * not the one at `scriptHash`: an order sent to any other script would sit
 * where no merchant looks.
 */
export function anyqrClient(lucid: LucidEvolution, opts: AnyqrClientOptions = {}) {
  const network = lucid.config().network;
  const d = network === "Mainnet" || network === "Preprod" ? DEPLOYMENTS[network] : null;
  if (!d) throw new Error(`anyqr has no escrow on ${network ?? "an unnamed network"}`);
  const validator = deploymentValidator(d);
  const hash = validatorToScriptHash(validator);
  if (hash !== d.scriptHash)
    throw new Error(
      `the escrow built from this package is ${hash}, but ${network}'s is ${d.scriptHash}: update the package`,
    );
  const coin = opts.stablecoin
    ? d.stablecoins.find((c) => c.symbol === opts.stablecoin)
    : d.stablecoins[0];
  if (!coin)
    throw new Error(
      `${network} settles ${d.stablecoins.map((c) => c.symbol).join(" and ")}, not ${opts.stablecoin}`,
    );
  return createClient({
    lucid,
    validator,
    usdc: { policyId: coin.policyId, assetName: coin.assetName },
    adminPkh: d.adminPkh,
    resolvers: d.resolvers,
    fee: d.fee,
    ...(opts.escrowRef ? { escrowRef: opts.escrowRef } : {}),
  });
}
