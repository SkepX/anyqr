// Step E: measure the anchor fee over N runs through the thread builder.
//
// Reports min / median / max from Blockfrost — the fee the chain actually
// charged, not the one Lucid computed — and splits the open (mint) path
// from the advance (spend) path, because they are different transactions
// and 1,000 anchors across ~25 merchants is mostly advances.
import { randomBytes } from "node:crypto";
import {
  anchorThroughThread, identityValidator, findThread, createClient,
  agentFromEnv, checkAnchorConformance, parseIdentityMetadata,
} from "@qrpay/sdk";
import { loadBlueprint, pickValidator } from "@qrpay/sdk/blueprint";
import { validatorToAddress, validatorToScriptHash, paymentCredentialOf } from "@lucid-evolution/lucid";
import { withFreshWallet, scanTx, network, describeSdkError, escrowValidatorFromEnv, escrowRefFromEnv } from "./lib.mjs";

const N = Number(process.env.N ?? 25);
const KEY = process.env.BLOCKFROST_PROJECT_ID;
const bf = async (p) => {
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`https://cardano-preprod.blockfrost.io/api/v0${p}`, { headers: { project_id: KEY } });
    if (r.ok) return r.json();
    if (r.status === 404) { await new Promise((s) => setTimeout(s, 5000)); continue; }
    await new Promise((s) => setTimeout(s, 3000));
  }
  return null;
};

const bp = loadBlueprint(new URL("../escrow/plutus.json", import.meta.url).pathname);
const escrowValidator = await escrowValidatorFromEnv(
  new URL("../escrow/plutus.json", import.meta.url).pathname,
);
// Read the published validator from chain instead of carrying it in every
// transaction — 5,848 bytes at 44 lovelace a byte, four times per order.
const escrowRef = await escrowRefFromEnv(
  await withFreshWallet("admin"),
  (await import("@lucid-evolution/lucid")).validatorToScriptHash(escrowValidator),
);
const idValidator = identityValidator(bp);
const admin = await withFreshWallet("admin");
const adminAddr = await admin.wallet().address();
const net = network();
const where = {
  address: validatorToAddress(net, idValidator),
  policyId: validatorToScriptHash(idValidator),
  validator: idValidator,
};

const agent = await agentFromEnv(process.env);
if (!agent) { console.error("needs a KERIA agent"); process.exit(2); }

console.log(`\n=== ${N} anchors through the thread on ${net} ===\n`);
const rows = [];
const name = `e-${randomBytes(3).toString("hex")}`;
const aid = await agent.aidFor(name);
console.log(`aid  ${aid}\n`);

for (let i = 0; i < N; i++) {
  const lucid = await withFreshWallet("merchant");
  const client = createClient({
    lucid, validator: escrowValidator,
    usdc: { policyId: process.env.TUSDC_POLICY_ID, assetName: process.env.TUSDC_ASSET_NAME },
    adminPkh: paymentCredentialOf(adminAddr).hash,
    ...(escrowRef ? { escrowRef } : {}),
  ...(escrowRef ? { escrowRef } : {}),
    fee: { bps: 0, address: adminAddr },
  });
  const before = await findThread(client, where, aid);
  const kind = before ? "advance" : "open";
  const r = await anchorThroughThread(client).execute({
    aid, role: "merchant", displayName: `desk ${i}`,
    corridors: [{ rail: "UPI", currency: "INR" }],
    eciesPubkey: "04" + "03".repeat(63), claims: [],
    seal: (d) => agent.anchorSeal(name, d), where,
  });
  if (r.isErr()) { console.log(`  ${i + 1}/${N} FAILED  ${describeSdkError(r.error).split("\n")[0]}`); continue; }
  const tx = await bf(`/txs/${r.value.txHash}`);
  const fee = tx ? Number(tx.fees) : null;
  rows.push({ kind, fee, size: tx?.size, hash: r.value.txHash });
  console.log(`  ${String(i + 1).padStart(2)}/${N}  ${kind.padEnd(7)} ${fee ? (fee / 1e6).toFixed(4) : "   ?  "} ADA  ${tx?.size ?? "?"}B  ${r.value.txHash.slice(0, 12)}…`);
  // A block between anchors: the next spend needs the previous thread UTXO.
  await new Promise((s) => setTimeout(s, 25_000));
}

const stat = (xs) => {
  const f = xs.map((r) => r.fee).filter(Boolean).sort((a, b) => a - b);
  if (!f.length) return null;
  const mid = Math.floor(f.length / 2);
  return {
    n: f.length,
    min: f[0] / 1e6,
    median: (f.length % 2 ? f[mid] : (f[mid - 1] + f[mid]) / 2) / 1e6,
    max: f[f.length - 1] / 1e6,
  };
};
const show = (label, s) =>
  s ? console.log(`  ${label.padEnd(10)} n=${String(s.n).padStart(3)}  min ${s.min.toFixed(4)}  median ${s.median.toFixed(4)}  max ${s.max.toFixed(4)}`)
    : console.log(`  ${label.padEnd(10)} no data`);

console.log(`\n=== fees, from Blockfrost ===\n`);
show("open", stat(rows.filter((r) => r.kind === "open")));
show("advance", stat(rows.filter((r) => r.kind === "advance")));
show("all", stat(rows));

// Conformance on the last anchor: expensive and unparseable is worthless.
const last = rows[rows.length - 1];
if (last) {
  const meta = await bf(`/txs/${last.hash}/metadata`);
  const asObj = {};
  for (const m of meta ?? []) asObj[String(m.label)] = m.json_metadata;
  const anchored = parseIdentityMetadata(last.hash, asObj);
  const defects = anchored ? checkAnchorConformance(anchored) : ["did not parse"];
  console.log(`\ncheckAnchorConformance(${last.hash.slice(0, 12)}…) -> ${JSON.stringify(defects)}`);
  console.log(`  ${scanTx(last.hash)}`);
}
console.log("");
