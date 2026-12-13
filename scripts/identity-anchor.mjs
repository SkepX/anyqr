// Anchor a buyer and a merchant identity on Preprod as CIP-0170
// attestations, then read both back off the chain and verify them.
//
// The read-back is the point. Writing metadata proves nothing on its own;
// reconstructing the same record from a block, recomputing its digest and
// getting the same answer is what makes it an attestation.
//
// WHAT THIS DOES AND DOES NOT PROVE.
//
// CIP-0170 authenticates an ATTEST through a SEAL, not a signature in the
// envelope: the controller anchors the digest `d` in their key event log at
// sequence `s`, and a verifier fetches that KEL and looks for it. An
// AUTH_BEGIN publishing the credential chain is a prerequisite.
//
// We have no KEL, because that needs a KERIA agent. So this script checks
// everything that can be checked without one — the envelope shape, the CESR
// encoding, and above all that the digest recomputes over the record read
// back off the chain — and then says plainly which verification steps remain
// unchecked. Anchors written by this script are NOT yet qualifying CIP-0170
// attestations, and the script says so rather than printing a clean pass.
import {
  createClient,
  anchorIdentity,
  parseIdentityMetadata,
  checkAnchorConformance,
  unverifiableOffline,
  encodeMatter,
  blockfrostUrl,
  MtrDex,
  CIP170_LABEL,
  ANYQR_LABEL,
} from "@qrpay/sdk";
import { blake3 } from "@noble/hashes/blake3.js";
import { loadBlueprint, pickValidator } from "@qrpay/sdk/blueprint";
import { paymentCredentialOf } from "@lucid-evolution/lucid";
import { withWallet, scanTx, network, describeSdkError, escrowValidatorFromEnv, escrowRefFromEnv } from "./lib.mjs";

const KEY = process.env.BLOCKFROST_PROJECT_ID;
const POLICY = process.env.TUSDC_POLICY_ID;
const NAME = process.env.TUSDC_ASSET_NAME;
const bp = loadBlueprint(new URL("../escrow/plutus.json", import.meta.url).pathname);
const validator = await escrowValidatorFromEnv(
  new URL("../escrow/plutus.json", import.meta.url).pathname,
);
// Read the published validator from chain instead of carrying it in every
// transaction — 5,848 bytes at 44 lovelace a byte, four times per order.
const escrowRef = await escrowRefFromEnv(
  await withFreshWallet("admin"),
  (await import("@lucid-evolution/lucid")).validatorToScriptHash(validator),
);

const adminLucid = await withWallet("admin");
const adminPkh = paymentCredentialOf(await adminLucid.wallet().address()).hash;
const mk = (lucid) =>
  createClient({ lucid, validator, usdc: { policyId: POLICY, assetName: NAME }, adminPkh });

const bf = async (path) => {
  for (let i = 0; i < 24; i++) {
    const r = await fetch(`${blockfrostUrl(network())}${path}`, {
      headers: { project_id: KEY },
    });
    if (r.ok) return r.json();
    await new Promise((s) => setTimeout(s, 5_000));
  }
  return null;
};

/** Blockfrost returns [{label, json_metadata}]; we want {label: json}. */
const metadataOf = async (txHash) => {
  const rows = await bf(`/txs/${txHash}/metadata`);
  if (!rows) return null;
  const out = {};
  for (const row of rows) out[String(row.label)] = row.json_metadata;
  return out;
};

/**
 * A stand-in for an agent-issued AID: a self-addressing (E) prefix, which
 * is what KERIA returns. Structurally correct and repeatable, but there is
 * no inception event or KEL behind it — which is exactly the gap this
 * script reports rather than papering over.
 */
const standInAid = (label) =>
  encodeMatter(
    blake3(new TextEncoder().encode(`anyqr-cip170-standin:${label}`)),
    MtrDex.Blake3_256,
  );

/** Sequence number we would quote if a KEL event existed. */
// A stand-in SEALER, not a stand-in sequence: the SDK now takes the seal
// as a callback so it can digest the record it is about to publish and
// seal that. This script has no agent, so it reports a fixed sequence —
// which is exactly why its attestations are not verifiable, as the banner
// above says. `e2e:keri` is the suite that uses a real one.
const standInSealer = async () => "1";

let pass = 0, fail = 0;
const check = (name, cond, extra = "") =>
  cond ? (pass++, console.log(`  PASS  ${name}`)) : (fail++, console.log(`  FAIL  ${name} ${extra}`));

async function anchor(walletName, params) {
  const lucid = await withWallet(walletName);
  // Read the confirmed coin set; a cached view here spends phantom inputs.
  const addr = await lucid.wallet().address();
  const utxos = await lucid.utxosAt(addr);
  if (utxos.length) lucid.overrideUTxOs(utxos);

  const r = await anchorIdentity(mk(lucid)).execute(params);
  if (r.isErr()) throw new Error(`${walletName} anchor failed: ${describeSdkError(r.error)}`);
  console.log(`  [${params.role}] ${r.value.txHash}`);
  console.log(`            ${scanTx(r.value.txHash)}`);
  await lucid.awaitTx(r.value.txHash);
  return { txHash: r.value.txHash, pkh: paymentCredentialOf(addr).hash };
}

console.log("\n=== 1. anchor a buyer ===");
const buyerAid = standInAid("buyer");
console.log(`  aid ${buyerAid}  (stand-in, no KEL)`);
const buyer = await anchor("user", {
  aid: buyerAid,
  seal: standInSealer,
  role: "buyer",
  displayName: "adnan",
});

console.log("\n=== 2. anchor a merchant ===");
const merchantAid = standInAid("merchant");
console.log(`  aid ${merchantAid}  (stand-in, no KEL)`);
const merchant = await anchor("merchant", {
  aid: merchantAid,
  seal: standInSealer,
  role: "merchant",
  displayName: "mumbai-desk",
  corridors: [
    { rail: "UPI", currency: "INR" },
    { rail: "PIX", currency: "BRL" },
  ],
  eciesPubkey: "ab".repeat(64),
  claims: [
    { kind: "payment_account", provider: "upi-vpa", identifier: "0x" + "11".repeat(16) },
    { kind: "p2p_history", provider: "binance-p2p", identifier: "0x" + "22".repeat(16) },
  ],
});

console.log("\n=== 3. read both back from chain ===");
for (const [label, who] of [["buyer", buyer], ["merchant", merchant]]) {
  const labels = await metadataOf(who.txHash);
  if (!labels) { check(`${label}: metadata indexed`, false, "not returned by Blockfrost"); continue; }

  check(`${label}: label ${CIP170_LABEL} present`, Boolean(labels[String(CIP170_LABEL)]));
  check(`${label}: label ${ANYQR_LABEL} present`, Boolean(labels[String(ANYQR_LABEL)]));

  const env = labels[String(CIP170_LABEL)];
  check(`${label}: envelope is an ATTEST`, env?.t === "ATTEST", `got ${env?.t}`);
  check(`${label}: envelope carries a digest`, typeof env?.d === "string" && env.d.length > 8);
  check(`${label}: envelope declares a CIP version`, env?.v?.v === "1.0", JSON.stringify(env?.v));

  const id = parseIdentityMetadata(who.txHash, labels);
  check(`${label}: round-trips through the parser`, id !== null);
  if (!id) continue;
  check(`${label}: role survived`, id.role === label, `got ${id.role}`);
  check(`${label}: pkh matches the signer`, id.pkh === who.pkh, `${id.pkh} vs ${who.pkh}`);
  const expectedAid = label === "buyer" ? buyerAid : merchantAid;
  check(`${label}: aid survived`, id.aid === expectedAid, `${id.aid} vs ${expectedAid}`);
  check(`${label}: aid is valid CESR qb64`, id.aidValid === true);
  check(`${label}: aid is a self-addressing prefix (code E)`, id.aidCode === "E", `got ${id.aidCode}`);
  check(`${label}: digest at d is a code-E Blake3-256`, id.digest.startsWith("E") && id.digest.length === 44, id.digest);
  // The load-bearing assertion: a verifier recomputes `d` from metadata it
  // read off the chain. If our serialisation were not canonical, or the
  // record were altered after signing, this is where it would show.
  check(`${label}: digest recomputes over the record read back`, id.digestValid === true);
  check(`${label}: sequence is a hex string`, /^[0-9a-f]+$/.test(id.sequence), id.sequence);
  check(`${label}: no offline-detectable defects`, checkAnchorConformance(id).length === 0, checkAnchorConformance(id).join("; "));
  if (label === "merchant") {
    check("merchant: corridors survived", id.corridors.join(",") === "UPI:INR,PIX:BRL", id.corridors.join(","));
    check("merchant: both claims survived", id.claims.length === 2, `got ${id.claims.length}`);
    check(
      "merchant: claim kinds survived",
      id.claims.map((c) => c.kind).sort().join(",") === "p2p_history,payment_account",
      id.claims.map((c) => c.kind).join(","),
    );
  }
  console.log(`        aid ${id.aid}  (${id.aidCode})  anchored ${new Date(id.anchoredAt).toISOString()}`);
}

console.log("\n=== 4. what is still unverified ===");
console.log("  These anchors are well-formed CIP-0170 envelopes whose digests");
console.log("  round-trip. They are NOT yet qualifying attestations: a verifier");
console.log("  must also confirm, against the AID's key event log, that");
for (const step of unverifiableOffline()) console.log(`    - ${step}`);
console.log("  None of which exists until AIDs are issued through an agent.");

console.log(`\n${pass} passed, ${fail} failed, 3 unverifiable offline`);
process.exit(fail ? 1 : 0);
