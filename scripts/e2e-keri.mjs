// A CIP-0170 attestation with a REAL key event log behind it.
//
// Every other identity script in this repo writes a well-formed envelope
// and says plainly that it is not verifiable, because an ATTEST is
// authenticated by a seal in the signer's key event log and there was no
// agent to anchor one. This one has an agent.
//
//   1. build the identity record
//   2. take its digest
//   3. anchor that digest in the AID's KEL as an interaction event
//   4. write the ATTEST on Cardano, quoting that event's sequence number
//   5. read it back and perform the verification a verifier performs:
//      recompute the digest, fetch the KEL, find the seal
//
// Requires a KERIA agent and the env below. Without them this exits saying
// so rather than pretending.
//
// WITNESSES. The AID is created with a witness, so its key event log is
// fetchable by anyone who can reach that witness — not just through the
// agent that holds the keys. Step 6 below does exactly that: it asks the
// WITNESS for the KEL and finds the seal there, which is the verification
// a third party actually performs.
import {
  ANYQR_LABEL,
  CIP170_LABEL,
  agentFromEnv,
  aidShape,
  checkAnchorConformance,
  createClient,
  anchorIdentity,
  identityDigest,
  identityMetadata,
  isQb64,
  parseIdentityMetadata,
  parseQuoteMetadata,
  publishQuote,
} from "@qrpay/sdk";
import { loadBlueprint, pickValidator } from "@qrpay/sdk/blueprint";
import { paymentCredentialOf } from "@lucid-evolution/lucid";
import { withFreshWallet, scanTx, network, escrowValidatorFromEnv, escrowRefFromEnv, txMetadata } from "./lib.mjs";

const WITNESS_URL = process.env.KERI_WITNESS_URL;
const KERIA_URL = process.env.KERIA_URL;
const KERIA_BOOT_URL = process.env.KERIA_BOOT_URL;
const KERIA_BRAN = process.env.KERIA_BRAN;
if (!KERIA_URL || !KERIA_BOOT_URL || !KERIA_BRAN) {
  console.error(
    "needs KERIA_URL, KERIA_BOOT_URL and KERIA_BRAN. This script exists to\n" +
      "prove the seal path, and there is nothing to prove without an agent.",
  );
  process.exit(2);
}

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

let pass = 0, fail = 0;
const check = (n, ok, extra = "") =>
  ok ? (pass++, console.log(`  PASS  ${n}`)) : (fail++, console.log(`  FAIL  ${n} ${extra}`));


console.log(`\n=== a conformant CIP-0170 attestation on ${network()} ===\n`);

/* -- 1. the agent --------------------------------------------------------- */
// The SHIPPED agent, from the environment — not a parallel signify client.
// A proof that exercises different code than production ships is not a
// proof of production.
const agent = await agentFromEnv(process.env);
if (!agent) {
  console.error("agentFromEnv returned null: the KERIA_* variables are unset");
  process.exit(2);
}

const AID_NAME = "anyqr-merchant";
const aid = await agent.aidFor(AID_NAME);
console.log(`agent-issued AID  ${aid}`);
check("aid: is valid CESR qb64", isQb64(aid));
check("aid: is a self-addressing prefix, so it has a KEL", aidShape(aid).code === "E");
check("aid: can carry an ATTEST seal", aidShape(aid).needsKel === true);
console.log();

/* -- 2. the record and its digest ---------------------------------------- */
const lucid = await withFreshWallet("merchant");
const addr = await lucid.wallet().address();
const pkh = paymentCredentialOf(addr).hash;
const adminPkh = paymentCredentialOf(
  await (await withFreshWallet("admin")).wallet().address(),
).hash;

const identity = {
  v: 1,
  aid,
  pkh,
  createdAt: Date.now(),
  claims: [],
  role: "merchant",
  displayName: "mumbai-desk",
  corridors: [{ rail: "UPI", currency: "INR" }],
  eciesPubkey: "ab".repeat(64),
};

const digest = identityDigest(identity);
console.log(`record digest     ${digest}`);
check("digest: is a code-E Blake3-256 in qb64", digest.startsWith("E") && digest.length === 44);

/* -- 3. anchor it in the KEL as a seal ----------------------------------- */
const before = await agent.sequenceOf(AID_NAME);
const sequence = await agent.anchorSeal(AID_NAME, digest);
console.log(`sealed at seq     ${before} -> ${sequence}`);
check(
  "seal: the KEL advanced by one event",
  Number.parseInt(sequence, 16) === Number.parseInt(before, 16) + 1,
);

const events = await agent.keyEventsOf(aid);
const sealEvent = events[events.length - 1];
check("seal: the new event is an interaction event", sealEvent.ked?.t === "ixn");
check(
  "seal: the event's data is our digest",
  JSON.stringify(sealEvent.ked?.a ?? []).includes(digest),
);
console.log();

/* -- 4. write the attestation on Cardano --------------------------------- */
const client = createClient({
  lucid,
  validator,
  usdc: {
    policyId: process.env.TUSDC_POLICY_ID,
    assetName: process.env.TUSDC_ASSET_NAME,
  },
  adminPkh,
});

const meta = identityMetadata(identity, { sequence });
check(
  "attest: the envelope quotes the sealed sequence",
  meta[CIP170_LABEL].s === sequence,
  `${meta[CIP170_LABEL].s} vs ${sequence}`,
);
check("attest: the envelope's digest is the sealed digest", meta[CIP170_LABEL].d === digest);

const tx = await lucid
  .newTx()
  .pay.ToAddress(addr, { lovelace: 2_000_000n })
  .attachMetadata(CIP170_LABEL, meta[CIP170_LABEL])
  .attachMetadata(ANYQR_LABEL, meta[ANYQR_LABEL])
  .attachMetadata(674, { msg: ["anyqr/1", "identity"] })
  .complete();
const signed = await tx.sign.withWallet().complete();
const txHash = await signed.submit();
console.log(`\n[attest] ${txHash}`);
console.log(`         ${scanTx(txHash)}\n`);

/**
 * Wait until the wallet's coin set actually reflects a submitted
 * transaction, then pin it.
 *
 * Three things have to line up before a second transaction from the same
 * wallet can be built, and each fails differently:
 *
 *   - Lucid caches its UTxOs, so it would otherwise spend inputs the
 *     first transaction already consumed;
 *   - `awaitTx` returning does not mean the provider's ADDRESS index has
 *     caught up — it tracks the transaction, not the address;
 *   - so re-reading UTxOs the moment it returns can still hand back the
 *     pre-transaction set, which submits and is rejected with
 *     "All inputs are spent. Transaction has probably already been
 *     included" — a message that reads like a double submit and is
 *     really a stale view.
 *
 * So this waits for the transaction, then polls the address index until
 * the change output appears, which is the first moment the set is safe to
 * build on. Polling the index rather than sleeping a fixed interval: a
 * sleep that is long enough today is a flake tomorrow.
 */
const settle = async (hash) => {
  await lucid.awaitTx(hash);
  for (let i = 0; i < 30; i++) {
    const utxos = await lucid.utxosAt(addr);
    if (utxos.some((u) => u.txHash === hash)) {
      lucid.overrideUTxOs(utxos);
      return;
    }
    await new Promise((r) => setTimeout(r, 5_000));
  }
  throw new Error(`coin set never reflected ${hash}`);
};

/* -- 5. verify it the way a verifier would ------------------------------- */
// Whichever provider answers. This used to call Blockfrost's REST API
// directly: when its quota went, the attestation still reached the chain
// and five checks reported that the chain had no record of it.
const labels = (await txMetadata(txHash)) ?? {};

const anchored = parseIdentityMetadata(txHash, labels);
check("verify: reads back off the chain", anchored !== null);
check("verify: the aid survived", anchored?.aid === aid);
check("verify: the aid is valid", anchored?.aidValid === true);
// Step 2 of CIP-0170 verification: recompute the digest over the record.
check("verify: the digest recomputes over the record on chain", anchored?.digestValid === true);
check("verify: no offline-detectable defects", checkAnchorConformance(anchored).length === 0);

// Step 3 of CIP-0170 verification, which NO previous run could perform:
// fetch the AID's key event log and find an event at the quoted sequence
// whose seal is the attested digest.
const kel = await agent.keyEventsOf(anchored.aid);
const quoted = Number.parseInt(anchored.sequence, 16);
const atSequence = kel.find((e) => Number.parseInt(e.ked?.s ?? "-1", 16) === quoted);
check(
  `verify: the KEL holds an event at sequence ${anchored.sequence}`,
  atSequence !== undefined,
);
check(
  "verify: THAT EVENT'S SEAL IS THIS DIGEST",
  JSON.stringify(atSequence?.ked?.a ?? []).includes(anchored.digest),
);

/* -- 6. the verification a THIRD PARTY performs -------------------------- */
// Everything above read the key event log through the agent that holds the
// keys, which is the easy case. A real verifier has no such access: it
// fetches the log from a witness. This is that.
if (WITNESS_URL) {
  const raw = await fetch(`${WITNESS_URL}/oobi/${anchored.aid}`)
    .then((r) => (r.ok ? r.text() : null))
    .catch(() => null);
  check("third party: the witness serves this AID's KEL", !!raw && raw.includes(anchored.aid));
  // The witnesses this run was configured with, not a hardcoded one. This
  // used to grep for a specific AID left over from a local dev stack, so
  // the check failed against every other deployment while reporting
  // something that sounded like a receipting fault.
  const configured = (process.env.KERI_WITNESSES ?? "")
    .split(",")
    .map((w) => w.trim())
    .filter(Boolean);
  const named = configured.filter((w) => raw?.includes(w));
  check(
    "third party: the KEL names a configured witness, so it was receipted",
    named.length > 0,
    configured.length
      ? `none of ${configured.length} configured witnesses appear in the KEL`
      : "KERI_WITNESSES is unset, so there is nothing to check",
  );
  // toad is a majority, so a KEL naming only one of three is under-witnessed
  // even though the check above passes.
  if (configured.length > 1)
    check(
      "third party: the KEL names a majority of them",
      named.length >= Math.floor(configured.length / 2) + 1,
      `only ${named.length} of ${configured.length} named`,
    );
  // The witness's OOBI serves the KEL as a CESR stream of concatenated
  // events. Finding our digest in it is finding the seal.
  check(
    "third party: THE SEAL IS IN THE WITNESS-SERVED KEL",
    !!raw && raw.includes(anchored.digest),
    raw ? "digest absent from the stream" : "no response",
  );
} else {
  console.log(
    "  SKIP  third-party verification — set KERI_WITNESS_URL to check the\n" +
      "        seal against a witness rather than the agent",
  );
}

/* -- 6. the SAME path the app uses --------------------------------------- */
//
// Everything above builds the record by hand and calls identityMetadata
// directly. The app does not: it calls anchorIdentity().prepare, which
// builds its own record with its own timestamp. For a long time that
// difference hid a real bug — prepare took a sequence NUMBER, so the
// digest it published was over a record nobody had sealed, and this suite
// passed anyway because it never went through prepare. The SDK now takes
// a sealer callback. This section proves the path the app actually runs.

console.log("\n=== the app's own path: anchorIdentity().prepare ===\n");

// The hash the next section has to wait on before it can build.
let lastTxHash = txHash;

await settle(txHash);

const sealed = [];
const prepared = await anchorIdentity(client).prepare({
  aid,
  seal: async (d) => {
    sealed.push(d);
    return await agent.anchorSeal(AID_NAME, d);
  },
  role: "merchant",
  displayName: "mumbai-desk",
  corridors: [{ rail: "UPI", currency: "INR" }],
  eciesPubkey: "ab".repeat(64),
  claims: [],
});
check("prepare: built a transaction", prepared.isOk(), String(prepared.isErr() ? prepared.error?.message : ""));
check("prepare: sealed exactly once", sealed.length === 1, `sealed ${sealed.length} times`);

if (prepared.isOk()) {
  const signed2 = await prepared.value.sign.withWallet().complete();
  const txHash2 = await signed2.submit();
  lastTxHash = txHash2;
  console.log(`[attest via prepare] ${txHash2}`);
  console.log(`         ${scanTx(txHash2)}\n`);

  const labels2 = (await txMetadata(txHash2)) ?? {};
  const anchored2 = parseIdentityMetadata(txHash2, labels2);

  check("prepare: reads back off the chain", anchored2 !== null);
  // The assertion that would have caught the bug: the digest the SDK
  // published has to be the digest it asked to have sealed.
  check(
    "prepare: THE PUBLISHED DIGEST IS THE ONE IT SEALED",
    anchored2?.digest === sealed[0],
    `${anchored2?.digest} vs ${sealed[0]}`,
  );
  check("prepare: the digest recomputes over the record on chain", anchored2?.digestValid === true);

  const events2 = await agent.keyEventsOf(aid);
  const at = events2.find((e) => e.ked?.s === anchored2?.sequence);
  check(`prepare: the KEL holds an event at sequence ${anchored2?.sequence}`, !!at);
  check(
    "prepare: THAT EVENT'S SEAL IS THE PUBLISHED DIGEST",
    JSON.stringify(at?.ked?.a ?? []).includes(anchored2?.digest ?? "\u0000"),
  );
}

/* -- 7. a rate quote, sealed for real ------------------------------------ */
//
// e2e:attestations covers quotes competing and being ranked, but with a
// stand-in sealer, so it never proved a quote's seal. §6.7 counts each
// quote as an identity use, which makes this the attestation the adoption
// target actually leans on — one anchor per merchant against one quote a
// day. If its seal does not check, the volume does not count.

console.log("\n=== a rate quote, with a real seal ===\n");

await settle(lastTxHash);


const qSealed = [];
const qPrepared = await publishQuote(client).prepare({
  aid,
  seal: async (d) => {
    qSealed.push(d);
    return await agent.anchorSeal(AID_NAME, d);
  },
  corridor: "UPI:INR",
  spreadBps: 140,
  // A rate with six decimal places, deliberately: metadata has no float,
  // and this is the shape that once killed a transaction at build time.
  referenceRate: 94.262076,
  validForMin: 60,
  maxOrderUsdc: 50_000_000n,
});
check("quote: built a transaction", qPrepared.isOk(), String(qPrepared.isErr() ? qPrepared.error?.message : ""));
check("quote: sealed exactly once", qSealed.length === 1, `sealed ${qSealed.length} times`);

if (qPrepared.isOk()) {
  const qSigned = await qPrepared.value.sign.withWallet().complete();
  const qHash = await qSigned.submit();
  console.log(`[quote] ${qHash}`);
  console.log(`        ${scanTx(qHash)}\n`);

  const qLabels = (await txMetadata(qHash)) ?? {};
  const quoted = parseQuoteMetadata(qHash, qLabels);

  check("quote: reads back off the chain", quoted !== null);
  check("quote: the corridor survived", quoted?.corridor === "UPI:INR");
  check("quote: the spread survived", quoted?.spreadBps === 140);
  // The rate is an integer on chain. 94.262076 -> 94262076.
  check(
    "quote: the reference rate round-trips as a scaled integer",
    quoted?.referenceRateMicro === 94262076,
    String(quoted?.referenceRateMicro),
  );
  check("quote: the digest recomputes over the body on chain", quoted?.digestValid === true);
  check(
    "quote: THE PUBLISHED DIGEST IS THE ONE IT SEALED",
    quoted?.digest === qSealed[0],
    `${quoted?.digest} vs ${qSealed[0]}`,
  );

  const qEvents = await agent.keyEventsOf(aid);
  const qAt = qEvents.find((e) => e.ked?.s === quoted?.sequence);
  check(`quote: the KEL holds an event at sequence ${quoted?.sequence}`, !!qAt);
  check(
    "quote: THAT EVENT'S SEAL IS THE PUBLISHED DIGEST",
    JSON.stringify(qAt?.ked?.a ?? []).includes(quoted?.digest ?? "\u0000"),
  );

  if (WITNESS_URL) {
    const qRaw = await fetch(`${WITNESS_URL}/oobi/${aid}`)
      .then((r) => (r.ok ? r.text() : null))
      .catch(() => null);
    check(
      "quote: a third party can check the seal from the witness",
      !!qRaw && !!quoted?.digest && qRaw.includes(quoted.digest),
      qRaw ? "digest absent from the stream" : "no response",
    );
  }
}

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
console.log(
  "\nStill outstanding: an AUTH_BEGIN publishing the credential chain, which\n" +
    "is verification steps 1 and 4.",
);
process.exit(fail ? 1 : 0);
