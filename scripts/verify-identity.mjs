// Verify one CIP-0170 attestation from public data: all four steps.
//
//   node --env-file=.env scripts/verify-identity.mjs <attestation tx hash>
//
// An attestation is an identity anchor, a rate quote or a reputation stamp.
// The four steps CIP-0170 defines:
//
//   1. an AUTH_BEGIN for the AID is on chain and no AUTH_END superseded it
//   2. the digest `d` recomputes over the attested record
//   3. the AID's key event log holds an interaction event at sequence `s`
//      whose seal is `d`
//   4. the attestation falls between that AUTH_BEGIN and any AUTH_END
//
// Where each answer comes from, so nothing rests on anyqr's say-so:
//
//   the chain        any Blockfrost-compatible API (BLOCKFROST_URL and
//                    BLOCKFROST_PROJECT_ID, as every other script here)
//   the key event    the public witnesses, each asked separately; an event
//   log              counts only when enough of them serve the same one
//   the credential   read out of the AUTH_BEGIN itself and checked against
//                    the schema and issuer anyqr declares in its footprint
//                    (override with ANYQR_SCHEMA_SAID and ANYQR_ISSUER_AID)
//
// WHAT THIS DOES NOT DO. It checks every event's self-addressing digest,
// but not the controller's or the issuer's signatures over them: that is
// KERI's own verification, which a KERI implementation (keripy, signify)
// performs when it resolves the identifier. It says so in its output rather
// than reporting a pass it did not check.
import {
  ANYQR_LABEL,
  CIP170_LABEL,
  blake3Digest,
  checkAttestationConformance,
  checkAuthority,
  parseAuthorityMetadata,
} from "@qrpay/sdk";
import { bfApi, network } from "./lib.mjs";

const TX = process.argv[2]?.trim();
if (!TX || !/^[0-9a-f]{64}$/.test(TX)) {
  console.error("usage: node --env-file=.env scripts/verify-identity.mjs <attestation tx hash>");
  process.exit(2);
}
const KEY = process.env.BLOCKFROST_PROJECT_ID;
const SITE =
  process.env.ANYQR_SITE ??
  (network() === "Mainnet" ? "https://anyqr.cash" : "https://anyqr-preprod.vercel.app");
const WITNESS_URLS = (
  process.env.KERI_WITNESS_URLS ??
  "https://wit1.anyqr.cash,https://wit2.anyqr.cash,https://wit3.anyqr.cash"
)
  .split(",")
  .map((s) => s.trim().replace(/\/$/, ""))
  .filter(Boolean);
/** Receipts an event needs: a majority of the witnesses, as the agent sets it. */
const TOAD = Number(process.env.KERI_TOAD ?? Math.floor(WITNESS_URLS.length / 2) + 1);

let failed = 0;
const step = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

/** What `bf` answers when the provider refuses to page any deeper. */
const SCAN_LIMIT = Symbol("scan limit");

async function bf(path, { pagesDeep = false } = {}) {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(`${bfApi()}${path}`, { headers: KEY ? { project_id: KEY } : {} });
    if (r.ok) return r.json();
    if (r.status === 404) return null;
    // Demeter refuses pages past 3,000 rows with a 400. That answer is
    // final, not a hiccup worth retrying.
    if (pagesDeep && r.status === 400) return SCAN_LIMIT;
    await new Promise((s) => setTimeout(s, 2_000 * (i + 1)));
  }
  throw new Error(`chain read failed: ${path}`);
}
const labelsOf = async (hash) => {
  const out = {};
  for (const row of (await bf(`/txs/${hash}/metadata`)) ?? []) out[String(row.label)] = row.json_metadata;
  return out;
};
/** Where a transaction sits in the chain, as an order that breaks ties within a block. */
const positionOf = async (hash) => {
  const t = await bf(`/txs/${hash}`);
  if (!t) throw new Error(`transaction not found: ${hash}`);
  return { order: t.block_height * 100_000 + t.index, at: t.block_time * 1000 };
};

/**
 * The JSON bodies in a CESR stream: KERI events and ACDC credentials.
 *
 * Each body's version string carries its exact size in hex, so a body is
 * cut by that size rather than by guessing where the JSON ends.
 */
function bodies(stream) {
  const out = [];
  const re = /\{"v":"(KERI|ACDC)10JSON([0-9a-f]{6})_"/g;
  let m;
  while ((m = re.exec(stream))) {
    const raw = stream.slice(m.index, m.index + parseInt(m[2], 16));
    try {
      out.push({ proto: m[1], raw, ked: JSON.parse(raw) });
    } catch {
      /* not a whole body: skip it */
    }
    re.lastIndex = m.index + 1;
  }
  return out;
}

/**
 * Whether a body's `d` is the digest of the body itself.
 *
 * KERI and ACDC compute it over the body with `d` (and, for a
 * self-addressing inception, `i`) replaced by '#' of the same length, so
 * the size in the version string still holds. Key order is the writer's,
 * which the parse keeps.
 */
function saidHolds(ked) {
  const dummy = "#".repeat(String(ked.d).length);
  const copy = { ...ked, d: dummy };
  if ((ked.t === "icp" || ked.t === "dip") && ked.i === ked.d) copy.i = dummy;
  return blake3Digest(new TextEncoder().encode(JSON.stringify(copy))) === ked.d;
}

/**
 * The label-170 authority events for an AID, read from the chain, oldest first.
 *
 * Read newest first, as the app does. Label 170 is shared with every other
 * CIP-0170 user, and on mainnet it is past 3,000 transactions, deeper than
 * Demeter will page: reading from the oldest end never reached a December
 * AUTH_BEGIN. From the top, a recent authority is on the first pages; one
 * older than the deepest readable page is missed, and the output says so.
 */
let scanLimitedAt = 0;
async function authoritiesFor(aid) {
  const out = [];
  for (let page = 1; page <= 200; page++) {
    const rows = await bf(`/metadata/txs/labels/${CIP170_LABEL}?order=desc&count=100&page=${page}`, {
      pagesDeep: true,
    });
    if (rows === SCAN_LIMIT) {
      scanLimitedAt = page - 1;
      break;
    }
    if (!rows || rows.length === 0) break;
    for (const row of rows) {
      const env = row.json_metadata;
      if (!env || (env.t !== "AUTH_BEGIN" && env.t !== "AUTH_END")) continue;
      const who = Array.isArray(env.i) ? env.i.join("") : String(env.i ?? "");
      if (who !== aid) continue;
      const pos = await positionOf(row.tx_hash);
      const parsed = parseAuthorityMetadata(row.tx_hash, { [CIP170_LABEL]: env }, pos.order);
      if (parsed) out.push(parsed);
    }
    if (rows.length < 100) break;
  }
  return out.reverse();
}

console.log(`\n=== CIP-0170 verification on ${network()} ===\n`);
console.log(`attestation  ${TX}`);

// A transaction submitted moments ago is not readable until it is in a
// block and indexed: wait for it rather than report it missing.
for (let i = 0; !(await bf(`/txs/${TX}`)); i++) {
  if (i === 0) console.log("waiting for it to be on chain…");
  if (i >= 30) {
    console.log("  FAIL  the transaction is not on chain after five minutes");
    process.exit(1);
  }
  await new Promise((s) => setTimeout(s, 10_000));
}

const labels = await labelsOf(TX);
const env = labels[String(CIP170_LABEL)];
const app = labels[String(ANYQR_LABEL)];
if (!env || env.t !== "ATTEST") {
  console.log("  FAIL  this transaction carries no CIP-0170 ATTEST at label 170");
  process.exit(1);
}
const join = (v) => (Array.isArray(v) ? v.join("") : String(v ?? ""));
const aid = join(env.i);
const digest = join(env.d);
const sequence = String(env.s ?? "");
console.log(`kind         ${app?.kind ?? "(no anyqr record)"}`);
console.log(`aid          ${aid}`);
console.log(`digest       ${digest}`);
console.log(`sequence     ${sequence}\n`);

const footprint = await fetch(`${SITE}/api/footprint`).then((r) => r.json()).catch(() => ({}));
const schemaSaid = process.env.ANYQR_SCHEMA_SAID ?? footprint.schemaSaid ?? null;
const issuerAid = process.env.ANYQR_ISSUER_AID ?? footprint.issuerAid ?? null;

/* -- step 2: the digest --------------------------------------------------- */
const problems = checkAttestationConformance(TX, labels);
step("2. the digest recomputes over the attested record", problems.length === 0, problems.join("; "));

/* -- step 3: the seal, from the witnesses --------------------------------- */
const sealedBy = [];
for (const url of WITNESS_URLS) {
  try {
    const r = await fetch(`${url}/oobi/${aid}`);
    if (!r.ok) continue;
    const kel = bodies(await r.text()).filter((b) => b.proto === "KERI");
    const icp = kel.find((b) => b.ked.t === "icp" && b.ked.i === aid);
    const event = kel.find((b) => b.ked.t === "ixn" && b.ked.i === aid && b.ked.s === sequence);
    const seals = Array.isArray(event?.ked.a) ? event.ked.a : [];
    if (icp && saidHolds(icp.ked) && event && saidHolds(event.ked) && seals.some((s) => s.d === digest))
      sealedBy.push(url);
  } catch {
    /* an unreachable witness just does not count */
  }
}
step(
  `3. the key event log holds this digest as a seal at sequence ${sequence}`,
  sealedBy.length >= TOAD,
  `${sealedBy.length} of ${WITNESS_URLS.length} witnesses serve it, ${TOAD} needed`,
);

/* -- steps 1 and 4: the authority ------------------------------------------ */
const authorities = await authoritiesFor(aid);
if (scanLimitedAt)
  console.log(`  (label 170 read for its newest ${scanLimitedAt * 100} events; the provider pages no deeper)`);
const attested = await positionOf(TX);
const verdict = checkAuthority(aid, attested.order, authorities);
step(
  "1. an AUTH_BEGIN for this aid is on chain and not superseded",
  authorities.some((a) => a.t === "AUTH_BEGIN"),
  verdict.begin ? `AUTH_BEGIN ${verdict.begin.txHash}` : verdict.reasons.join("; "),
);
step(
  "4. the attestation falls inside that authority period",
  verdict.authorised,
  verdict.authorised ? "after the AUTH_BEGIN, before any AUTH_END" : verdict.reasons.join("; "),
);

/* -- what the AUTH_BEGIN's credential says ---------------------------------- */
if (verdict.begin) {
  console.log("\nthe credential the AUTH_BEGIN publishes:");
  const chain = bodies(verdict.begin.credentialChain);
  const acdc = chain.find((b) => b.proto === "ACDC" && b.ked.a?.i === aid);
  step("  it carries a credential about this aid", Boolean(acdc));
  if (acdc) {
    step("  the credential's own digest holds", saidHolds(acdc.ked));
    step(
      "  it is issued against anyqr's declared schema",
      schemaSaid !== null && acdc.ked.s === schemaSaid && verdict.begin.schemaSaid === schemaSaid,
      `credential ${acdc.ked.s}, declared ${schemaSaid ?? "none"}`,
    );
    step(
      "  by anyqr's declared issuer",
      issuerAid !== null && acdc.ked.i === issuerAid,
      `issuer ${acdc.ked.i}, declared ${issuerAid ?? "none"}`,
    );
    const issuerIcp = chain.find((b) => b.proto === "KERI" && b.ked.t === "icp" && b.ked.i === acdc.ked.i);
    step("  the issuer's inception event travels with it", Boolean(issuerIcp && saidHolds(issuerIcp.ked)));
    console.log(`  role ${acdc.ked.a.role ?? "?"}, pkh ${acdc.ked.a.pkh ?? "?"}`);
  }
}

console.log(
  "\nNot checked here: the signatures over these events, which KERI itself verifies\n" +
    "when an implementation resolves the identifier from its witnesses.",
);
console.log(failed ? `\n${failed} check(s) failed` : "\nall four steps verified");
process.exit(failed ? 1 : 0);
