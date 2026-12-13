import "server-only";
import { validatorToScriptHash } from "@lucid-evolution/lucid";
import { ANYQR_LABEL, CIP170_LABEL, MESSAGE_LABEL, TAG } from "@qrpay/sdk";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { network, serverConfig, validator } from "./server";

/**
 * The declared footprint: everything that identifies an anyqr transaction.
 *
 * This is the list Catalyst measures adoption against, and the reason it
 * lives in code rather than a document is that a document drifts. The
 * script hash is read from the compiled blueprint and the assets from the
 * environment, so a redeploy or an asset change updates the declaration
 * instead of silently invalidating it.
 *
 * WHAT MAKES A TRANSACTION COUNT. Per the Standard, the stablecoin's policy
 * id identifies the asset but does not make a transaction ours — a
 * transaction counts because it runs the escrow script. So the script hash
 * and address are the operative identifiers, and the CIP-20 message tag is
 * what attributes a transaction to a specific step of the flow and survives
 * a script-hash change.
 *
 * OWN WALLETS. Any wallet we control is excluded from adoption counts, and
 * listing them is our obligation, not an optimisation. The admin key is one
 * by definition. `ANYQR_TEAM_WALLETS` carries any others — a fee address, a
 * faucet, a test wallet — as a comma-separated list of bech32 addresses.
 */
export interface Footprint {
  network: string;
  escrow: { scriptHash: string; address: string };
  /**
   * The order-token policy.
   *
   * Catalyst counts a fee "when the transaction actually runs your
   * integration: your contract executes, your token is minted or moved",
   * and their mail says explicitly that transactions count because they
   * run "the escrow script OR order-token policy". Minting and burning
   * the token is one of those, so the policy id is a declared identifier
   * in its own right — the same script hash as the escrow, because one
   * multi-purpose validator serves both, but it must be named rather
   * than left implied.
   */
  orderToken: { policyId: string; assetNameIs: string };
  /** The identity state thread's validator and its token policy. */
  identity: { scriptHash: string; address: string };
  /**
   * The ACDC schema every identity's credential is issued against, by
   * SAID.
   *
   * Declared because §3.2 commits to it and because a credential naming
   * a schema nobody can resolve is not checkable. The SAID is the file's
   * own name — it is self-addressing, so a schema served under a
   * different SAID is a different schema.
   */
  schemaSaid: string | null;
  /**
   * anyqr's issuer AID: the identifier that signs the credential each
   * AUTH_BEGIN publishes. A verifier checks the chain's issuer against
   * this rather than taking our word for who vouched.
   */
  issuerAid: string | null;
  assets: Array<{ policyId: string; assetName: string; label: string }>;
  metadataLabels: Array<{ label: number; purpose: string }>;
  messageTag: string;
  /** Wallets we control. Their fees never count toward adoption. */
  ownWallets: string[];
}

/** Addresses we control, from the environment plus the admin. */
export function ownWallets(): string[] {
  const extra = (process.env.ANYQR_TEAM_WALLETS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const admin = process.env.ADMIN_ADDRESS?.trim();
  const all = [...(admin ? [admin] : []), ...extra];
  return [...new Set(all)];
}

export function footprint(): Footprint {
  const cfg = serverConfig();
  return {
    network: network(),
    escrow: {
      scriptHash: validatorToScriptHash(validator()),
      address: cfg.scriptAddress,
    },
    orderToken: {
      // The escrow validator is multi-purpose: its hash IS the policy id.
      policyId: validatorToScriptHash(validator()),
      assetNameIs: "the order id, so one order has exactly one token",
    },
    identity: {
      scriptHash: cfg.identity.policyId,
      address: cfg.identity.address,
    },
    schemaSaid: schemaSaid(),
    issuerAid: process.env.ANYQR_ISSUER_AID?.trim() || null,
    // Every coin an order may lock: volume in any of them is anyqr's.
    assets: cfg.stablecoins.map((c) => ({
      policyId: c.policyId,
      assetName: c.assetName,
      label: `settlement stablecoin (${c.symbol})`,
    })),
    metadataLabels: [
      { label: MESSAGE_LABEL, purpose: "CIP-20 message tag on every anyqr tx" },
      { label: CIP170_LABEL, purpose: "CIP-0170 attestation envelope" },
      { label: ANYQR_LABEL, purpose: "anyqr identity record" },
    ],
    messageTag: TAG,
    ownWallets: ownWallets(),
  };
}

/**
 * The ACDC schema's SAID.
 *
 * From `ANYQR_SCHEMA_SAID`, the setting credentials are actually issued
 * against, so the declaration and the issuance cannot disagree. A
 * deployment uploads `app/` alone, so the generated file under
 * `scripts/schema` is not there to read: reading it is the fallback for
 * running from the repository, where the filename IS the SAID.
 *
 * Null rather than a guess when neither is there: a footprint that names
 * a schema which does not exist is worse than one that admits it has none.
 */
export function schemaSaid(): string | null {
  const set = process.env.ANYQR_SCHEMA_SAID?.trim();
  if (set) return set;
  try {
    const dir = join(process.cwd(), "..", "scripts", "schema");
    const found = readdirSync(dir).find((f) => f.endsWith(".json"));
    return found ? found.replace(/\.json$/, "") : null;
  } catch {
    return null;
  }
}
