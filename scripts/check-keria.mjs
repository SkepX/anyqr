// Is a KERIA deployment actually usable?
//
// Reachability is not the question. A stack can answer on every port and
// still be unable to produce a verifiable attestation, which is the only
// thing it exists for. Each check below corresponds to something that
// silently broke during the local build:
//
//   - the witness serving its own KEL but with no endpoint records, so a
//     resolving agent fetches the log and then has nowhere to send
//     events, and inception hangs forever waiting for a receipt;
//   - endpoint records pointing at 127.0.0.1, correct locally and
//     useless once anyone else needs to reach it;
//   - the schema served under a SAID that no longer matches its bytes,
//     so every credential issued against it stops validating.
//
// Run against a deployment before pointing the app at it:
//
//   KERIA_URL=https://keria.anyqr.cash \
//   KERIA_BOOT_URL=https://keria-boot.anyqr.cash \
//   KERI_WITNESS_URL=https://witness.anyqr.cash \
//   ANYQR_SCHEMA_OOBI=https://schemas.anyqr.cash/oobi/<said> \
//   node scripts/check-keria.mjs
const KERIA = (process.env.KERIA_URL ?? "").replace(/\/$/, "");
const BOOT = (process.env.KERIA_BOOT_URL ?? "").replace(/\/$/, "");
const WITNESSES = (process.env.KERI_WITNESS_URL ?? "")
  .split(",")
  .map((w) => w.trim().replace(/\/$/, ""))
  .filter(Boolean);
const SCHEMA = (process.env.ANYQR_SCHEMA_OOBI ?? "").replace(/\/$/, "");

let pass = 0, fail = 0, warn = 0;
const check = (n, ok, extra = "") =>
  ok ? (pass++, console.log(`  PASS  ${n}`)) : (fail++, console.log(`  FAIL  ${n} ${extra}`));
const caution = (n, extra = "") => {
  warn++;
  console.log(`  WARN  ${n} ${extra}`);
};

const get = async (url, opts = {}) => {
  try {
    const r = await fetch(url, { redirect: "follow", ...opts });
    return { ok: r.ok, status: r.status, text: await r.text() };
  } catch (e) {
    return { ok: false, status: 0, text: "", error: String(e instanceof Error ? e.message : e) };
  }
};

if (!KERIA || !BOOT || WITNESSES.length === 0) {
  console.error(
    "needs KERIA_URL, KERIA_BOOT_URL and KERI_WITNESS_URL\n" +
      "(the last may be a comma-separated list of witnesses).\n" +
      "ANYQR_SCHEMA_OOBI is optional but checked when set.",
  );
  process.exit(2);
}

console.log("\n=== KERIA deployment check ===\n");
console.log(`agent   ${KERIA}`);
console.log(`boot    ${BOOT}`);
console.log(`witnesses ${WITNESSES.join(", ")}`);
console.log(`schema  ${SCHEMA || "(not checked)"}\n`);

/* -- everything is TLS ---------------------------------------------------- */
// A browser on https cannot call a plain-http agent, and the failure is a
// mixed-content block with nothing in the server logs.
for (const [name, url] of [
  ["agent", KERIA],
  ["boot", BOOT],
  ...WITNESSES.map((w, i) => [`witness ${i + 1}`, w]),
]) {
  check(`${name}: served over https`, url.startsWith("https://"), url);
}

/* -- the witnesses -------------------------------------------------------- */
// Each one separately, then the thing that only shows when you compare
// them.
const witAids = [];
for (const [i, url] of WITNESSES.entries()) {
  const label = `witness ${i + 1}`;
  const wit = await get(`${url}/oobi`);
  check(`${label}: answers`, wit.status !== 0, wit.error ?? "");
  if (wit.status === 0) continue;

  const aid = wit.text.match(/"i":"(B[A-Za-z0-9_-]{43})"/)?.[1] ?? null;
  check(`${label}: serves a KEL with a non-transferable AID`, !!aid, wit.text.slice(0, 100));
  if (!aid) continue;
  witAids.push(aid);
  console.log(`        ${label} AID ${aid}`);

  const oobi = await get(`${url}/oobi/${aid}/controller`);
  check(`${label}: its controller OOBI resolves`, oobi.ok, `status ${oobi.status}`);

  // The failure that cost the most time locally: everything looks
  // healthy and inception simply hangs, because the agent fetches the
  // KEL and then has nowhere to POST events.
  check(
    `${label}: the OOBI carries endpoint records`,
    /loc|"scheme"/.test(oobi.text),
    "no loc-scheme in the stream",
  );
  check(
    `${label}: endpoints are NOT loopback`,
    !/127\.0\.0\.1|localhost|0\.0\.0\.0/.test(oobi.text),
    "publishes an address only it can reach",
  );
  if (!oobi.text.includes(new URL(url).hostname))
    caution(
      `${label}: endpoint records do not mention this hostname`,
      "— correct only if deliberately advertised under another name",
    );
  check(
    `${label}: its key event log looks complete`,
    oobi.text.length > 800,
    `${oobi.text.length} bytes — a bare inception is about 400`,
  );
}

// Three containers sharing a salt share an identifier, which is one
// witness wearing three hats: toad 2 would then be satisfied by a single
// machine, defeating the only reason to run three.
if (witAids.length > 1) {
  check(
    "witnesses: each has a DISTINCT identifier",
    new Set(witAids).size === witAids.length,
    `${witAids.length} witnesses, ${new Set(witAids).size} identifiers — check the salts differ`,
  );
} else if (WITNESSES.length > 1) {
  // Not a pass. Comparing identifiers needs identifiers, and reporting
  // "distinct" over an empty set is the kind of green tick that hides a
  // dead deployment.
  caution(
    "witnesses: cannot compare identifiers",
    `${witAids.length} of ${WITNESSES.length} answered`,
  );
}
if (witAids.length < 3)
  caution(
    `only ${witAids.length} witness(es) answered`,
    "— toad is a majority, so fewer than three leaves little margin",
  );

/* -- the agent ------------------------------------------------------------ */
const boot = await get(`${BOOT}/boot`, { method: "OPTIONS" });
check("boot: reachable", boot.status !== 0, boot.error ?? "");

const admin = await get(`${KERIA}/spec.yaml`);
check(
  "agent: the admin interface answers",
  admin.status !== 0 && admin.status !== 502 && admin.status !== 404,
  `status ${admin.status}`,
);

// CORS. Without it the browser cannot reach the agent at all, and the
// only symptom is a console error in someone else's browser — nothing
// reaches the server, so nothing appears in its logs.
const preflight = await fetch(`${KERIA}/spec.yaml`, {
  method: "OPTIONS",
  headers: {
    Origin: "https://anyqr.cash",
    "Access-Control-Request-Method": "GET",
  },
}).catch(() => null);
check(
  "agent: allows cross-origin requests from a browser",
  !!preflight?.headers.get("access-control-allow-origin"),
  "no Access-Control-Allow-Origin — the app cannot call this agent",
);

/* -- the schema ----------------------------------------------------------- */
if (SCHEMA) {
  const said = SCHEMA.split("/").pop();
  const res = await get(SCHEMA);
  check("schema: served", res.ok, `status ${res.status}`);
  if (res.ok) {
    let parsed = null;
    try {
      parsed = JSON.parse(res.text);
    } catch {
      /* reported below */
    }
    check("schema: is JSON", !!parsed);
    // The SAID is a digest of the schema, so this catches a reformatted
    // or edited copy — which would invalidate every credential issued
    // against the original.
    check(
      "schema: its $id matches the SAID it is served under",
      parsed?.$id === said,
      `${parsed?.$id} vs ${said}`,
    );
  }
}

/* -- what to set ---------------------------------------------------------- */
console.log(`\n=== ${pass} passed, ${fail} failed, ${warn} warnings ===`);

if (fail === 0 && witAids.length) {
  console.log(
    "\nSet these in the app's environment:\n" +
      `  NEXT_PUBLIC_KERIA_URL=${KERIA}\n` +
      `  NEXT_PUBLIC_KERIA_BOOT_URL=${BOOT}\n` +
      `  KERI_WITNESSES=${witAids.join(",")}\n` +
      `  KERI_WITNESS_OOBIS=${WITNESSES.map((w, i) => `${w}/oobi/${witAids[i]}/controller`).join(",")}\n` +
      `  KERI_WITNESS_URL=${WITNESSES[0]}\n` +
      `  KERI_TOAD=${Math.floor(witAids.length / 2) + 1}\n` +
      (SCHEMA ? `  ANYQR_SCHEMA_OOBI=${SCHEMA}\n` : "") +
      "\nThen prove it end to end with: pnpm e2e:keri\n" +
      "Reachability is not proof — only a sealed attestation is.",
  );
}

process.exit(fail ? 1 : 0);
