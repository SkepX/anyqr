// Step C: submit ONE anchor through the thread builder, proving the SHAPE
// before submitting. A transaction that builds, signs and lands at 0.19 is
// a self-payment with metadata wearing a success message.
import { randomBytes } from "node:crypto";
import {
  anchorThroughThread, identityValidator, threadName, findThread,
  createClient, agentFromEnv, aidShape,
} from "@qrpay/sdk";
import { loadBlueprint, pickValidator } from "@qrpay/sdk/blueprint";
import { validatorToAddress, validatorToScriptHash, paymentCredentialOf, CML } from "@lucid-evolution/lucid";
import { withFreshWallet, scanTx, network, describeSdkError, escrowValidatorFromEnv, escrowRefFromEnv } from "./lib.mjs";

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
const lucid = await withFreshWallet("merchant");
const net = network();
const address = validatorToAddress(net, idValidator);
const policyId = validatorToScriptHash(idValidator);

console.log(`\n=== one anchor through the thread, on ${net} ===\n`);
console.log(`identity address  ${address}`);
console.log(`policy id         ${policyId}\n`);

// A real seal needs a live KERIA agent. When there is none we can still
// measure SHAPE and FEE — neither depends on whether the sequence number
// names a real key event — but we must NOT submit, because an anchor with
// an invented sequence is well-formed CESR that no verifier will accept,
// and putting one on chain pollutes the measurement set with something
// that looks like an anchor and is not.
let agent = null;
try {
  agent = await agentFromEnv(process.env);
} catch (e) {
  console.log(`agent unavailable: ${String(e).split("\n")[0]}\n`);
}
const DRY = !agent;
const name = `c-step-${randomBytes(3).toString("hex")}`;
const aid = agent
  ? await agent.aidFor(name)
  : "EB6PUZfA5yQ7lhML13700ocRefhNb9qTtBEH30jvHaau";
if (DRY)
  console.log("DRY RUN: no KERIA agent, so the seal is a stand-in and this\n" +
              "         transaction will be BUILT and MEASURED but NOT submitted.\n");
console.log(`aid               ${aid}  (${aidShape(aid).code ?? "?"})`);
console.log(`thread token      ${policyId}.${threadName(aid)}\n`);

const client = createClient({
  lucid, validator: escrowValidator,
  usdc: { policyId: process.env.TUSDC_POLICY_ID, assetName: process.env.TUSDC_ASSET_NAME },
  adminPkh: paymentCredentialOf(adminAddr).hash,
  ...(escrowRef ? { escrowRef } : {}),
  fee: { bps: 0, address: adminAddr },
});

const where = { address, policyId, validator: idValidator };
const existing = await findThread(client, where, aid);
console.log(`existing thread   ${existing ? `found, anchors=${existing.anchors}` : "none — this anchor opens it"}\n`);

const identity = {
  v: 1, aid, pkh: paymentCredentialOf(await lucid.wallet().address()).hash,
  createdAt: Date.now(), claims: [], role: "merchant",
  displayName: "step C desk", corridors: [{ rail: "UPI", currency: "INR" }],
  eciesPubkey: "04" + "03".repeat(63),
};

const prepared = await anchorThroughThread(client).prepare({
  aid,
  role: "merchant",
  displayName: "step C desk",
  corridors: [{ rail: "UPI", currency: "INR" }],
  eciesPubkey: "04" + "03".repeat(63),
  claims: [],
  seal: (d) => (agent ? agent.anchorSeal(name, d) : Promise.resolve("1")),
  where,
});
if (prepared.isErr()) { console.error("PREPARE FAILED:", describeSdkError(prepared.error)); process.exit(1); }

/* ---- SHAPE ASSERTIONS, before submitting -------------------------------- */
const txComplete = prepared.value;
const cborHex = txComplete.toCBOR();
const tx = CML.Transaction.from_cbor_hex(cborHex);
const body = tx.body();
const wits = tx.witness_set();

let pass = 0, fail = 0;
const check = (n, ok, extra = "") =>
  ok ? (pass++, console.log(`  PASS  ${n}`)) : (fail++, console.log(`  FAIL  ${n} ${extra}`));

// 1. a script input at the identity address (or, on open, a mint under it)
const ins = body.inputs();
let scriptInput = false;
for (let i = 0; i < ins.len(); i++) {
  const u = await lucid.utxosByOutRef([{ txHash: ins.get(i).transaction_id().to_hex(), outputIndex: Number(ins.get(i).index()) }]).catch(() => []);
  if (u[0]?.address === address) scriptInput = true;
}
const mintAmt = body.mint();
const mintsThread = !!mintAmt && mintAmt.policy_count() > 0;
check(
  existing ? "1. a script input at the identity address" : "1. mints the thread under the identity policy",
  existing ? scriptInput : mintsThread,
);

// 2. a redeemer attached
const redeemers = wits.redeemers();
const nRedeemers = redeemers ? (redeemers.as_arr_legacy_redeemer()?.len() ?? redeemers.as_map_redeemer_key_to_redeemer_val()?.len() ?? 0) : 0;
check("2. a redeemer is attached", nRedeemers > 0, `(found ${nRedeemers})`);

// 3. a script witness for the identity policy
const v3 = wits.plutus_v3_scripts();
let witnessed = false;
for (let i = 0; i < (v3?.len() ?? 0); i++)
  if (v3.get(i).hash().to_hex() === policyId) witnessed = true;
check(`3. a PlutusV3 witness for ${policyId.slice(0, 12)}…`, witnessed);

// ex_units declared on the redeemer
if (redeemers) {
  const arr = redeemers.as_arr_legacy_redeemer();
  if (arr) for (let i = 0; i < arr.len(); i++) {
    const r = arr.get(i), u = r.ex_units();
    console.log(`\n  ex_units declared  mem=${u.mem()}  steps=${u.steps()}`);
  }
}
const feeL = BigInt(body.fee().toString());
console.log(`  tx size            ${cborHex.length / 2} bytes`);
console.log(`\n  FEE                ${(Number(feeL) / 1e6).toFixed(4)} ADA   (${feeL} lovelace)`);
// What the fee is made of, so a reviewer can see which lever moved it.
const A = 44n, B = 155381n;
const sizePart = A * BigInt(cborHex.length / 2) + B;
console.log(`    size component   ${(Number(sizePart) / 1e6).toFixed(4)} ADA  (44/byte + 155381 flat)`);
console.log(`    execution        ${(Number(feeL - sizePart) / 1e6).toFixed(4)} ADA  (declared ex_units)`);

if (fail > 0) { console.log(`\n=== ${pass} passed, ${fail} FAILED — shape is wrong, not submitting ===\n`); process.exit(1); }

/* ---- submit -------------------------------------------------------------- */
if (DRY) {
  console.log("\n=== shape proved, fee measured, NOT submitted (no agent) ===\n");
  process.exit(0);
}
const signed = await txComplete.sign.withWallet().complete();
const hash = await signed.submit();
console.log(`\n[anchor] ${hash}\n      ${scanTx(hash)}`);
console.log(`\nAID ${aid}\n`);
