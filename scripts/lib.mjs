import { readFileSync } from "node:fs";
import { Koios, Lucid } from "@lucid-evolution/lucid";
import { blockfrostUrl, chainProvider, explorerTxUrl, koiosUrl, parseNetwork } from "@qrpay/sdk";

/** The chain these scripts act on. Never defaulted — see parseNetwork. */
export const network = () => parseNetwork(process.env.CARDANO_NETWORK);

export function loadSeed(name) {
  const path = new URL(`../.wallets/${name}.seed`, import.meta.url).pathname;
  return readFileSync(path, "utf8").trim();
}

/**
 * A Lucid client, preferring Blockfrost and falling back to Koios.
 *
 * WHY A FALLBACK EXISTS. Blockfrost's free tier answers a day's requests
 * and then returns 402 "Project Over Limit" to everything. Lucid asks for
 * protocol parameters while it is being constructed, so the quota failure
 * arrives as `TypeError: Cannot convert undefined to a BigInt` from inside
 * `getProtocolParameters` — a message that names neither Blockfrost nor
 * the quota, in a stack that looks like a bug in whichever script ran.
 * One exhausted key stopped every e2e suite at once.
 *
 * Koios needs no key, so there is no account to attach our queries to and
 * no one else's quota to spend. It is second, not first: community
 * infrastructure with no service level we are owed.
 *
 * SET `CARDANO_PROVIDER=koios` to skip Blockfrost entirely.
 *
 * This does not make our traffic anonymous. The escrow address and the
 * order-token policy are published on purpose, so sustained queries
 * against them identify this project to whoever serves them, under any
 * key or none. Only running our own node changes that.
 */
export async function mkLucid() {
  const net = network();
  const forced = (process.env.CARDANO_PROVIDER ?? "").toLowerCase();
  const key = process.env.BLOCKFROST_PROJECT_ID;

  const koios = async () => {
    const lucid = await Lucid(new Koios(koiosUrl(net)), net);
    if (!quiet) console.warn(`[provider] using Koios (${koiosUrl(net)})`);
    return lucid;
  };

  if (forced === "koios") return await koios();
  if (!key) {
    if (!quiet) console.warn("[provider] BLOCKFROST_PROJECT_ID not set");
    return await koios();
  }

  try {
    return await Lucid(chainProvider(net, bfApi(), key), net);
  } catch (e) {
    // Any construction failure here means we could not read protocol
    // parameters, which is what a spent quota looks like. Falling back is
    // right whatever the cause, but say which cause it was.
    const why = /BigInt|undefined/.test(String(e?.message ?? e))
      ? "Blockfrost returned no protocol parameters (quota exhausted or key rejected)"
      : String(e?.message ?? e).slice(0, 160);
    if (!quiet) console.warn(`[provider] Blockfrost unavailable: ${why}`);
    return await koios();
  }
}

/** Suppress the provider notice in scripts that parse their own output. */
const quiet = process.env.QRPAY_QUIET === "1";

export async function withWallet(name) {
  // The .wallets/ seeds are plaintext test keys, shared by every e2e
  // suite. On mainnet that is real money behind a file on a laptop, so
  // only an operator who says so — for one named wallet — may use one.
  if (network() === "Mainnet" && process.env.ALLOW_MAINNET_SEED_FILE !== name)
    throw new Error(
      `refusing to load .wallets/${name}.seed on mainnet. Set ALLOW_MAINNET_SEED_FILE=${name} if you really mean to sign from that file.`,
    );
  const lucid = await mkLucid();
  lucid.selectWallet.fromSeed(loadSeed(name));
  return lucid;
}

/** Blockfrost's API root for the configured network. */
/** Blockfrost's API root, or any Blockfrost-compatible one in BLOCKFROST_URL. */
export const bfApi = () => process.env.BLOCKFROST_URL?.trim().replace(/\/$/, "") || blockfrostUrl(network());

/**
 * A wallet whose coin set is the provider's CONFIRMED view.
 *
 * Lucid's wallet caches its UTxOs, so a wallet handle taken shortly after
 * one of its own transactions still lists the inputs that transaction
 * consumed. Building on those produces a transaction the node rejects for
 * spending phantom inputs — which surfaces as an opaque `TxSubmitError`
 * several steps later, in a script that looks like it should work.
 *
 * Any step that follows another transaction from the same wallet should use
 * this rather than `withWallet`. The app does the same thing in
 * `refreshWalletView`.
 */
export async function withFreshWallet(name) {
  const lucid = await withWallet(name);
  const addr = await lucid.wallet().address();
  const utxos = await lucid.utxosAt(addr);
  if (utxos.length) lucid.overrideUTxOs(utxos);
  return lucid;
}

export function scanTx(hash) {
  return explorerTxUrl(network(), hash);
}

/**
 * What actually went wrong, as text.
 *
 * SdkError extends Error, so its `message` carries the node's own words —
 * and `Error.prototype.message` is NOT enumerable, so JSON.stringify drops
 * it. Six suites printed `JSON.stringify(error)` and so printed everything
 * except the reason: e2e:timeout failed after a fifteen-minute wait with
 * `{"_tag":"TxSubmitError"}` and an empty cause, which says only that a
 * submit failed. Walk the cause chain for the strings, then append the raw
 * JSON, because a BadInputsUTxO names the offending input in fields no
 * message repeats.
 */
export function describeSdkError(e) {
  const seen = new Set();
  const parts = [];
  const walk = (x, depth) => {
    if (x == null || depth > 6) return;
    if (typeof x === "string") {
      if (x.trim()) parts.push(x.trim());
      return;
    }
    if (typeof x !== "object" || seen.has(x)) return;
    seen.add(x);
    for (const k of ["message", "reason", "detail", "_tag"]) {
      const v = x[k];
      if (typeof v === "string" && v.trim()) parts.push(v.trim());
    }
    for (const k of ["cause", "failure", "error", "defect"]) walk(x[k], depth + 1);
    if (Array.isArray(x.errors)) for (const sub of x.errors) walk(sub, depth + 1);
  };
  walk(e, 0);
  let raw;
  try {
    raw = JSON.stringify(e);
  } catch {
    raw = "<unserialisable>";
  }
  const code = e?.code ? `${e.code}: ` : "";
  return `${code}${[...new Set(parts)].join(" | ") || "no message"}\n      raw: ${raw}`;
}

/**
 * Wait for an order to leave the escrow, and distinguish the three answers.
 *
 * The version this replaces lived in three suites and read:
 *
 *     const r = await client.findOrderById(orderId);
 *     if (r.isErr()) return true;
 *
 * Any error meant gone. But ORDER_NOT_FOUND and PROVIDER_ERROR are
 * separate codes for a reason: the first is the chain saying the UTxO is
 * spent, the second is Blockfrost failing to answer. Reading the second as
 * the first means a DNS outage reports a successful settlement — which is
 * exactly what happened here, and it fails in the generous direction,
 * where a wrong answer looks like a pass.
 *
 * Returns "gone", "present" (still there when the window closed) or
 * "unknown" (the provider never answered). A caller must not treat
 * "unknown" as either of the others.
 */
export async function waitGone(client, orderId, timeoutMs = 180_000) {
  const start = Date.now();
  let asked = false;
  while (Date.now() - start < timeoutMs) {
    const r = await client.findOrderById(orderId);
    if (r.isOk()) {
      asked = true;
    } else if (r.error?.code === "ORDER_NOT_FOUND") {
      return "gone";
    } else {
      // A provider that cannot answer tells us nothing about the chain.
      // Keep asking; it may come back inside the window.
      console.log(`      waitGone: provider did not answer (${r.error?.code})`);
    }
    await new Promise((s) => setTimeout(s, 5_000));
  }
  return asked ? "present" : "unknown";
}

/**
 * The escrow validator with its deploy-time parameters applied.
 *
 * The escrow is parameterised by where the protocol fee goes and the least
 * it may be. `pickValidator` alone returns the UNAPPLIED script, whose
 * hash is not the address anything lives at — so every script loads it
 * through here instead.
 *
 * MIN_FEE_BPS DEFAULTS TO 0, AND THAT MATTERS. At zero, the policy pins
 * the fee ADDRESS but not the RATE: a buyer building their own transaction
 * cannot redirect the fee to themselves, but can still set it to nothing.
 * Closing that half needs a real minimum, which is a business number, not
 * a technical one. Set PROTOCOL_FEE_BPS before mainnet or half the hole
 * stays open.
 */
export async function escrowValidatorFromEnv(blueprintPath, { checkHash = true } = {}) {
  const { loadBlueprint, escrowValidator } = await import("@qrpay/sdk/blueprint");
  const { keyHashOfAddress, settlementFromEnv, assertEscrowHash } = await import("@qrpay/sdk");
  const { validatorToScriptHash } = await import("@lucid-evolution/lucid");
  const addr = process.env.ADMIN_ADDRESS;
  if (!addr) throw new Error("ADMIN_ADDRESS not set — it is the fee address parameter");
  const feePkh = keyHashOfAddress(addr, "ADMIN_ADDRESS");
  // The same reader the app uses, so the two cannot build different escrows.
  const validator = escrowValidator(loadBlueprint(blueprintPath), {
    feePkh,
    minFeeBps: Number(process.env.PROTOCOL_FEE_BPS ?? 0),
    settlement: settlementFromEnv(process.env, network(), feePkh),
  });
  // Skipped only by escrow-hash.mjs, which exists to compute the pin.
  if (checkHash) assertEscrowHash(validatorToScriptHash(validator), process.env, network());
  return validator;
}

/**
 * The published escrow reference script, if this deployment has one.
 *
 * Returns undefined when ESCROW_REF_TX is unset, and the builders then
 * fall back to carrying the validator inline — correct, just 0.2554 ADA
 * more per transaction. Throws if the variables name a UTxO that does not
 * exist or does not carry the script: a reference that is configured but
 * wrong must not silently become "no reference", because the symptom
 * would be a quiet 4x fee increase nobody notices.
 */
export async function escrowRefFromEnv(lucid, expectedHash) {
  const txHash = process.env.ESCROW_REF_TX;
  if (!txHash) return undefined;
  const ix = Number(process.env.ESCROW_REF_IX ?? 0);
  const [utxo] = await lucid.utxosByOutRef([{ txHash, outputIndex: ix }]);
  if (!utxo)
    throw new Error(
      `ESCROW_REF_TX names ${txHash}#${ix}, which does not exist — ` +
        "refusing to fall back to inline scripts silently",
    );
  if (!utxo.scriptRef)
    throw new Error(`${txHash}#${ix} carries no reference script`);
  const { validatorToScriptHash } = await import("@lucid-evolution/lucid");
  const got = validatorToScriptHash(utxo.scriptRef);
  if (expectedHash && got !== expectedHash)
    throw new Error(
      `${txHash}#${ix} holds script ${got.slice(0, 16)}… but this build is ` +
        `${expectedHash.slice(0, 16)}… — republish the reference`,
    );
  return utxo;
}

/**
 * A transaction's metadata, as `{ "<label>": json }`, from whichever
 * provider answers.
 *
 * WHY THIS IS NOT ON THE LUCID CLIENT. No Lucid provider exposes metadata
 * queries, so every caller reached for Blockfrost's REST API directly and
 * hardcoded both its host and its response shape. When the quota went, the
 * read-back half of e2e:keri failed while the write half still worked:
 * the attestation reached the chain, the KEL advanced, and five checks
 * reported the chain had no record of it.
 *
 * It retried a 402 twenty-four times over two minutes first. A spent quota
 * is not a transient error, so a 402 or 403 falls through immediately; a
 * 404 is retried, because a transaction that was just submitted has not
 * been indexed yet.
 *
 * The two shapes differ and both are normalised here:
 *   Blockfrost  [{ label, json_metadata }]
 *   Koios       [{ tx_hash, metadata: { label: json } }]
 */
export async function txMetadata(txHash, { tries = 24, waitMs = 5_000 } = {}) {
  const net = network();
  const key = process.env.BLOCKFROST_PROJECT_ID;
  const forced = (process.env.CARDANO_PROVIDER ?? "").toLowerCase();

  const fromBlockfrost = async () => {
    for (let i = 0; i < tries; i++) {
      const r = await fetch(`${bfApi()}/txs/${txHash}/metadata`, {
        headers: { project_id: key },
      }).catch(() => null);
      if (r?.ok) {
        const rows = await r.json();
        const out = {};
        for (const row of rows ?? []) out[String(row.label)] = row.json_metadata;
        return out;
      }
      // Quota or a rejected key. Waiting cannot fix either.
      if (r && (r.status === 402 || r.status === 403)) return null;
      await new Promise((s) => setTimeout(s, waitMs));
    }
    return null;
  };

  const fromKoios = async () => {
    for (let i = 0; i < tries; i++) {
      const r = await fetch(`${koiosUrl(net)}/tx_metadata`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ _tx_hashes: [txHash] }),
      }).catch(() => null);
      if (r?.ok) {
        const rows = await r.json();
        const md = rows?.[0]?.metadata;
        // An empty array means not indexed yet, which is worth waiting on.
        if (md) {
          const out = {};
          for (const [label, json] of Object.entries(md)) out[String(label)] = json;
          return out;
        }
      }
      await new Promise((s) => setTimeout(s, waitMs));
    }
    return null;
  };

  if (forced === "koios") return await fromKoios();
  if (key) {
    const bf = await fromBlockfrost();
    if (bf) return bf;
    if (!quiet) console.warn("[provider] metadata via Koios (Blockfrost unavailable)");
  }
  return await fromKoios();
}
