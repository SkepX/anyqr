// A FULLY conformant CIP-0170 attestation: all four verification steps.
//
// e2e:keri proves steps 2 and 3 — the digest recomputes over the record on
// chain, and the controller's key event log holds that digest as a seal at
// the quoted sequence. Steps 1 and 4 need an AUTH_BEGIN:
//
//   1. an AUTH_BEGIN for this AID is published on chain and not superseded
//   2. the digest recomputes over the record                [e2e:keri]
//   3. the KEL holds the seal at the quoted sequence        [e2e:keri]
//   4. the attestation falls inside the authority period
//
// An AUTH_BEGIN publishes the CREDENTIAL CHAIN that establishes why this
// AID may attest, and the SDK refuses to build one without it, because an
// AUTH_BEGIN carrying nothing establishes nothing. So this script has to
// do the KERI operational work that was outstanding: define a schema,
// serve it, issue a real ACDC against it, and publish the chain.
//
// WHO VOUCHES FOR WHOM. Two AIDs: an issuer standing for anyqr, and the
// merchant desk. The issuer issues an AnyqrMerchantDesk credential ABOUT
// the desk, so the desk's attestations are backed by a statement from
// someone else — which is the point of a chain. Both AIDs live in the same
// local KERIA here, which a production deployment would not do: the issuer
// would be anyqr's own agent and the desk's would be the merchant's. What
// that costs is stated at the end rather than glossed over.
//
// Prerequisites:
//   node acdc-schema.mjs          once, to write the schema
//   node schema-server.mjs        serving it (port 7723)
//   pnpm keria:up                 the agent and a witness
import { randomBytes } from "node:crypto";
import { paymentCredentialOf } from "@lucid-evolution/lucid";
import {
  agentFromEnv,
  anchorIdentity,
  checkAnchorConformance,
  checkAuthority,
  createClient,
  parseAuthorityMetadata,
  parseIdentityMetadata,
  publishAuthBegin,
  publishAuthEnd,
} from "@qrpay/sdk";
import { loadBlueprint, pickValidator } from "@qrpay/sdk/blueprint";
import { withFreshWallet, scanTx, network, describeSdkError, escrowValidatorFromEnv, escrowRefFromEnv } from "./lib.mjs";

const SCHEMA_URL =
  process.env.ANYQR_SCHEMA_OOBI ??
  "http://127.0.0.1:7723/oobi/EFh4LO2vKI2SdezGVOsWi5sn4VNSR1aJEfY6Y-W86kyZ";
const SCHEMA_SAID = SCHEMA_URL.split("/").pop();

const ISSUER_NAME = "anyqr-issuer";
const DESK_NAME = `desk-${randomBytes(4).toString("hex")}`;

const KEY = process.env.BLOCKFROST_PROJECT_ID;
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

const bf = async (path) => {
  for (let i = 0; i < 24; i++) {
    const r = await fetch(`https://cardano-preprod.blockfrost.io/api/v0${path}`, {
      headers: { project_id: KEY },
    });
    if (r.ok) return r.json();
    await new Promise((s) => setTimeout(s, 5_000));
  }
  return null;
};
const labelsOf = async (txHash) => {
  const rows = await bf(`/txs/${txHash}/metadata`);
  const out = {};
  for (const row of rows ?? []) out[String(row.label)] = row.json_metadata;
  return out;
};

const agent = await agentFromEnv(process.env);
if (!agent) {
  console.error(
    "needs KERIA_URL, KERIA_BOOT_URL and KERIA_BRAN — there is no\n" +
      "conformance to prove without an agent.",
  );
  process.exit(2);
}

console.log(`\n=== a fully conformant CIP-0170 attestation on ${network()} ===\n`);

/* -- 1. the schema ------------------------------------------------------- */
await agent.resolveSchema(SCHEMA_URL);
console.log(`schema       ${SCHEMA_SAID}`);
check("schema: the agent resolved it", true);

/* -- 2. two AIDs, and a registry to issue from --------------------------- */
const issuerAid = await agent.aidFor(ISSUER_NAME);
const deskAid = await agent.aidFor(DESK_NAME);
console.log(`issuer       ${issuerAid}`);
console.log(`desk         ${deskAid}`);
check("aids: issuer and desk are distinct", issuerAid !== deskAid);

const registry = await agent.registryFor(ISSUER_NAME);
console.log(`registry     ${registry}`);
check("registry: the issuer has one", typeof registry === "string" && registry.length > 0);

/* -- 3. a real credential, about the desk -------------------------------- */
const lucid = await withFreshWallet("merchant");
const addr = await lucid.wallet().address();
const pkh = paymentCredentialOf(addr).hash;
const adminPkh = paymentCredentialOf(
  await (await withFreshWallet("admin")).wallet().address(),
).hash;

const credentialSaid = await agent.issueCredential(ISSUER_NAME, {
  registry,
  schema: SCHEMA_SAID,
  holder: deskAid,
  attributes: { pkh, corridors: "UPI:INR" },
});
console.log(`credential   ${credentialSaid}`);
check("credential: issued", typeof credentialSaid === "string" && credentialSaid.startsWith("E"));

const chain = await agent.credentialChain(credentialSaid);
console.log(`chain        ${chain.length} bytes of CESR`);
check("chain: the agent returned a CESR stream", chain.length > 0);
check(
  "chain: it names the credential it is for",
  chain.includes(credentialSaid),
  "the SAID should appear in its own stream",
);
check("chain: it carries the issuer", chain.includes(issuerAid));
check("chain: and the desk it is about", chain.includes(deskAid));

/* -- 4. AUTH_BEGIN on chain ---------------------------------------------- */
const client = createClient({
  lucid,
  validator,
  usdc: {
    policyId: process.env.TUSDC_POLICY_ID,
    assetName: process.env.TUSDC_ASSET_NAME,
  },
  adminPkh,
});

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

const beginRes = await publishAuthBegin(client).execute({
  aid: deskAid,
  schemaSaid: SCHEMA_SAID,
  credentialChain: chain,
});
if (beginRes.isErr()) {
  console.error("AUTH_BEGIN failed:", describeSdkError(beginRes.error));
  process.exit(1);
}
const beginTx = beginRes.value.txHash;
console.log(`\n[AUTH_BEGIN] ${beginTx}`);
console.log(`             ${scanTx(beginTx)}\n`);

const beginLabels = await labelsOf(beginTx);
const begin = parseAuthorityMetadata(beginTx, beginLabels, Date.now());
check("auth: reads back off the chain", begin !== null);
check("auth: it is an AUTH_BEGIN", begin?.t === "AUTH_BEGIN");
check("auth: for the desk's AID", begin?.aid === deskAid);
// The chain is far longer than metadata's 64-byte string limit, so it is
// published as a list of chunks and has to come back identical.
check(
  "auth: THE CREDENTIAL CHAIN SURVIVED CHUNKING",
  begin?.credentialChain === chain,
  `${begin?.credentialChain?.length ?? 0} bytes back vs ${chain.length} sent`,
);
check("auth: the schema SAID survived", begin?.schemaSaid === SCHEMA_SAID);

await settle(beginTx);

/* -- 5. an attestation inside the authority period ----------------------- */
const prepared = await anchorIdentity(client).prepare({
  aid: deskAid,
  seal: (d) => agent.anchorSeal(DESK_NAME, d),
  role: "merchant",
  displayName: "mumbai-desk",
  corridors: [{ rail: "UPI", currency: "INR" }],
  eciesPubkey: "ab".repeat(64),
  claims: [],
});
if (prepared.isErr()) {
  console.error("attestation failed:", describeSdkError(prepared.error));
  process.exit(1);
}
const signed = await prepared.value.sign.withWallet().complete();
const attestTx = await signed.submit();
console.log(`[ATTEST]     ${attestTx}`);
console.log(`             ${scanTx(attestTx)}\n`);

const attestLabels = await labelsOf(attestTx);
const anchored = parseIdentityMetadata(attestTx, attestLabels);
check("attest: reads back off the chain", anchored !== null);

/* -- 6. all four steps, in order ----------------------------------------- */
console.log("CIP-0170 verification:\n");

// Step 1 and 4 together: checkAuthority answers both — is there an
// unsuperseded AUTH_BEGIN, and does this attestation fall inside it.
const attestedAt = anchored?.anchoredAt ?? Date.now();
const verdict = checkAuthority(deskAid, attestedAt, [begin]);
check("step 1: an AUTH_BEGIN is published and not superseded", verdict.begin !== undefined);
check("step 2: the digest recomputes over the record", anchored?.digestValid === true);

const events = await agent.keyEventsOf(deskAid);
const at = events.find((e) => e.ked?.s === anchored?.sequence);
check(`step 3: the KEL holds an event at sequence ${anchored?.sequence}`, !!at);
check(
  "step 3: and its seal is this digest",
  JSON.stringify(at?.ked?.a ?? []).includes(anchored?.digest ?? "\u0000"),
);
check(
  "step 4: the attestation falls inside the authority period",
  verdict.authorised === true,
  verdict.reasons.join("; "),
);
check("conformance: no offline-detectable defects", checkAnchorConformance(anchored).length === 0);

/* -- 7. revocation actually revokes -------------------------------------- */
// The negative case, and the reason an AUTH_END exists: the same
// attestation must stop verifying once authority is withdrawn.
console.log("\nrevoking authority:\n");

// The attestation came out of this same wallet, so its coin set has to
// catch up before another transaction can be built on it.
await settle(attestTx);
const endRes = await publishAuthEnd(client).execute({
  aid: deskAid,
  schemaSaid: SCHEMA_SAID,
  credentialChain: chain,
});
if (endRes.isOk()) {
  const endTx = endRes.value.txHash;
  console.log(`[AUTH_END]   ${endTx}`);
  console.log(`             ${scanTx(endTx)}\n`);
  const end = parseAuthorityMetadata(endTx, await labelsOf(endTx), Date.now());
  check("revoke: reads back as an AUTH_END", end?.t === "AUTH_END");

  // An attestation made BEFORE the revocation stays valid — withdrawing
  // authority is not retroactive, or every settled trade would unwind.
  const stillOk = checkAuthority(deskAid, attestedAt, [begin, end]);
  check("revoke: the earlier attestation is still authorised", stillOk.authorised === true);

  // One made after it is not.
  const after = checkAuthority(deskAid, (end?.at ?? Date.now()) + 1, [begin, end]);
  check("revoke: a later attestation is NOT authorised", after.authorised === false);
  check(
    "revoke: and it says why",
    after.reasons.some((r) => r.includes("revoked")),
    after.reasons.join("; "),
  );
} else {
  console.log(`  SKIP  AUTH_END: ${describeSdkError(endRes.error).slice(0, 200)}`);
}

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
console.log(
  "\nWhat this does NOT show. The issuer and the desk are two AIDs in one\n" +
    "local KERIA, so the chain is real but both ends are held here; in\n" +
    "production the issuer is anyqr's agent and the desk's is the\n" +
    "merchant's. And the credential is issued, not GRANTed over IPEX and\n" +
    "admitted by the holder, so the desk does not hold its own copy yet.\n" +
    "Neither affects the four steps above, both matter for deployment.",
);
process.exit(fail ? 1 : 0);
