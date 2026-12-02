import "server-only";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  Lucid,
  validatorToAddress,
  validatorToScriptHash,
  type LucidEvolution,
} from "@lucid-evolution/lucid";
import {
  assertEscrowHash,
  blockfrostUrl,
  chainProvider,
  createClient,
  keyHashOfAddress,
  resolversFromEnv,
  settlementFromEnv,
  stablecoinsFromEnv,
  identityValidator,
  parseNetwork,
  type Network,
  type QrpayClient,
} from "@qrpay/sdk";
import { escrowValidator, loadBlueprint } from "@qrpay/sdk/blueprint";
import type { WireOrder } from "./wire";

const blueprint = loadBlueprint(blueprintPath());
/** The compiled escrow validator. Exported so the declared footprint can
 *  read its hash from the blueprint rather than restate it. */
/**
 * The escrow, with its deploy-time parameters applied.
 *
 * `pickValidator` would return the UNAPPLIED script, whose hash is not the
 * address anything lives at. The fee address and minimum rate are part of
 * the script's identity: change either and you get a new address, and
 * orders already placed keep settling under the one they were placed with.
 *
 * PROTOCOL_FEE_BPS defaults to 0, which pins the fee ADDRESS but not the
 * RATE — a buyer building their own transaction cannot redirect the fee,
 * but can still set it to nothing. Set it before mainnet.
 */
let _validator: ReturnType<typeof escrowValidator> | null = null;
export function validator(): ReturnType<typeof escrowValidator> {
  // LAZY, and it has to be. Applying the parameters needs ADMIN_ADDRESS,
  // and `next build` imports this module to collect page data in an
  // environment where it is not set. Evaluating at module load turned a
  // missing runtime variable into a build failure.
  if (!_validator) {
    const v = escrowValidator(blueprint, {
      feePkh: adminPkh(),
      minFeeBps: Number(process.env.PROTOCOL_FEE_BPS ?? 0),
      settlement: settlementFromEnv(process.env, network(), adminPkh()),
    });
    // A parameter that differs from the deployment would put new orders
    // at a fresh, empty address. Refuse to serve rather than do that.
    assertEscrowHash(validatorToScriptHash(v), process.env, network());
    _validator = v;
  }
  return _validator;
}

/**
 * The identity state thread's validator.
 *
 * One compiled script serving two purposes: its hash is both the script
 * address threads live at and the policy id of their tokens. Resolved from
 * the same blueprint as the escrow, so a rebuild moves both together.
 */
export const identityScript = identityValidator(blueprint);

function blueprintPath(): string {
  // Try the bundled copy first (Vercel / production), then fall back to
  // the sibling escrow project (local dev).
  const bundled = join(process.cwd(), "plutus.json");
  try {
    readFileSync(bundled);
    return bundled;
  } catch {
    return join(process.cwd(), "..", "escrow", "plutus.json");
  }
}

function assertEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing env: ${name}`);
  return v;
}

/**
 * The chain this deployment talks to. Resolved once, from the environment,
 * and never defaulted — see `parseNetwork`.
 */
export function network(): Network {
  return parseNetwork(assertEnv("CARDANO_NETWORK"));
}

/**
 * The chain API the server reads and submits through. BLOCKFROST_URL
 * points it at any Blockfrost-compatible API, such as Demeter's: Blockfrost
 * closes Preprod on 30 Dec 2026 and Mainnet on 31 Jan 2027.
 */
export function blockfrostBase(): string {
  return process.env.BLOCKFROST_URL?.trim().replace(/\/$/, "") || blockfrostUrl(network());
}

async function mkLucid(): Promise<LucidEvolution> {
  const net = network();
  return await Lucid(
    chainProvider(net, blockfrostBase(), assertEnv("BLOCKFROST_PROJECT_ID")),
    net,
  );
}

function adminPkh(): string {
  return keyHashOfAddress(assertEnv("ADMIN_ADDRESS"), "ADMIN_ADDRESS");
}

/**
 * The stablecoins the escrow accepts, the first one the default. Each order
 * names its own coin; the default only decides what a new order locks when
 * the buyer has not chosen.
 */
export function stablecoins() {
  return stablecoinsFromEnv(process.env, network());
}

function defaultCoin(): { policyId: string; assetName: string } {
  const [c] = stablecoins();
  return { policyId: c.policyId, assetName: c.assetName };
}

/** The protocol fee: the escrow's minimum rate, paid to ADMIN_ADDRESS. */
export function feeConfig(): { bps: number; address: string } | null {
  const bps = Number(process.env.PROTOCOL_FEE_BPS ?? 0);
  if (!Number.isInteger(bps) || bps < 0 || bps >= 10_000)
    throw new Error("PROTOCOL_FEE_BPS must be a whole number of basis points below 10000");
  if (network() === "Mainnet" && process.env.PROTOCOL_FEE_BPS === undefined)
    throw new Error("PROTOCOL_FEE_BPS must be set explicitly on mainnet, even to 0");
  return bps > 0 ? { bps, address: assertEnv("ADMIN_ADDRESS") } : null;
}

/**
 * Who settles disputes on NEW orders, and how many of them must agree.
 *
 * Part of the escrow's parameters (see `settlementFromEnv`), so every order
 * at this address names exactly this set — a buyer cannot choose their own
 * court. Refused on mainnet unless it is a real threshold.
 */
export function resolverConfig(): { keys: string[]; threshold: number } {
  return resolversFromEnv(process.env, network(), adminPkh());
}

/**
 * No signing key is loaded here, and none should be.
 *
 * Every state transition is now built in the browser and signed by the party
 * whose transition it is: the user places, confirms and releases; the
 * merchant accepts. `ConfirmAndRelease` pays the merchant inside the user's
 * own confirmation, which is what removed the need for a relayer to push a
 * fourth transaction — and with it the need for this process to hold a seed
 * at all.
 *
 * The admin key — the only one the validator ever checks, and only on
 * `Resolve` — stays offline. The server knows the admin's public key hash
 * and nothing more.
 *
 * `MarkPaid` + `Complete` remain on chain as the merchant's fallback for a
 * user who never confirms. The merchant pushes that release from their own
 * wallet; the validator asks for no signature on `Complete`, so anyone can,
 * but it is no longer us.
 */

/**
 * Read only qrpay client. No wallet is selected — used for querying escrow
 * UTXOs and reading rates. All state-changing actions happen client-side
 * via CIP-30 signing.
 */
export async function readOnly(): Promise<QrpayClient> {
  const lucid = await mkLucid();
  return createClient({
    lucid,
    validator: validator(),
    usdc: defaultCoin(),
    adminPkh: adminPkh(),
  });
}

/** Expose the compiled validator + policy config to the browser SDK. */
export function serverConfig() {
  return {
    validator: { type: validator().type, script: validator().script },
    usdc: defaultCoin(),
    adminPkh: adminPkh(),
    resolvers: resolverConfig(),
    // What to call things on screen. A testnet's "tUSDM" and "tADA" on a
    // mainnet page would be wrong in the most visible place there is.
    symbols: {
      stable: stablecoins()[0].symbol,
      ada: network() === "Mainnet" ? "ADA" : "tADA",
    },
    // Every coin an order may lock, so the buyer can choose and each order
    // can be shown in its own.
    stablecoins: stablecoins().map(({ symbol, policyId, assetName, decimals }) => ({
      symbol,
      policyId,
      assetName,
      decimals,
    })),
    // The fee the escrow REQUIRES. Without it the browser placed every
    // order at 0 bps, which the minting policy refuses the moment
    // PROTOCOL_FEE_BPS is above zero.
    fee: feeConfig(),
    scriptAddress: validatorToAddress(network(), validator()),
    network: network(),
    // Derived from the configured network, so Preprod and Mainnet need no
    // branching anywhere downstream — the browser is handed an address
    // that already belongs to the chain it is talking to.
    identity: {
      validator: { type: identityScript.type, script: identityScript.script },
      address: validatorToAddress(network(), identityScript),
      policyId: validatorToScriptHash(identityScript),
    },
  };
}

export function toWireOrder(o: {
  utxo: { txHash: string; outputIndex: number };
  datum: {
    order_id: string;
    user: string;
    merchant: string | null;
    merchant_pubkey: string;
    usdc_amount: bigint;
    fiat_currency: string;
    fiat_amount: bigint;
    encrypted_payment_addr: string;
    status: string;
    accept_deadline: bigint;
    complete_deadline: bigint;
    dispute_deadline: bigint;
    resolvers: string[];
    resolver_threshold: bigint;
    resolve_deadline: bigint;
    usdc_policy: string;
    usdc_name: string;
    fee_bps: bigint;
  };
}): WireOrder {
  return {
    orderId: o.datum.order_id,
    txHash: o.utxo.txHash,
    outputIndex: o.utxo.outputIndex,
    user: o.datum.user,
    merchant: o.datum.merchant,
    merchantPubkey: o.datum.merchant_pubkey,
    usdcAmount: o.datum.usdc_amount.toString(),
    fiatCurrency: Buffer.from(o.datum.fiat_currency, "hex").toString("utf8"),
    fiatAmount: o.datum.fiat_amount.toString(),
    encryptedPaymentAddr: o.datum.encrypted_payment_addr,
    status: o.datum.status as WireOrder["status"],
    acceptDeadline: Number(o.datum.accept_deadline),
    completeDeadline: Number(o.datum.complete_deadline),
    disputeDeadline: Number(o.datum.dispute_deadline),
    resolvers: o.datum.resolvers,
    resolverThreshold: Number(o.datum.resolver_threshold),
    resolveDeadline: Number(o.datum.resolve_deadline),
    stablecoin: { policyId: o.datum.usdc_policy, assetName: o.datum.usdc_name },
    feeBps: Number(o.datum.fee_bps),
  };
}
