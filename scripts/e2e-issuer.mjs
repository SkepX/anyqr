// anyqr's issuer, and the credential it grants a merchant desk.
//
// An AUTH_BEGIN publishes the credential chain establishing why an AID may
// attest, and the point of a chain is that someone OTHER than the desk
// signed it. A credential a desk grants itself establishes that it was
// willing to say so, which the attestation already said.
//
// So the property under test is not "a credential was issued" but "the
// issuer is a different controller from the desk, and the chain proves
// it". Everything else here is the plumbing that has to hold for that to
// be true.
//
// Needs the app running with the issuer configured, plus a KERIA agent:
//
//   pnpm keria:up
//   pnpm issuer:bootstrap          # once, prints the env to set
//   pnpm e2e:issuer
const APP = process.env.APP_URL ?? "http://localhost:3000";

let pass = 0, fail = 0;
const check = (n, ok, extra = "") =>
  ok ? (pass++, console.log(`  PASS  ${n}`)) : (fail++, console.log(`  FAIL  ${n} ${extra}`));

const post = async (body) => {
  const r = await fetch(`${APP}/api/identity/credential`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await r.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text.slice(0, 160) };
  }
  return { status: r.status, body: parsed };
};

// A real transferable AID standing in for a merchant's desk. It does not
// have to be one we control: a credential is a statement ABOUT an
// identifier, and only its controller can use it.
const DESK = "EF5knmQtlZeSrKQgsxZkIvuXf1RP-Mknk9xpB5MuO0gJ";
const PKH = "ab".repeat(28);

console.log("\n=== anyqr issuer ===\n");

const issued = await post({ aid: DESK, pkh: PKH, corridors: ["UPI:INR"] });

if (issued.status === 503) {
  console.log("  SKIP  the issuer is not configured on this app\n");
  console.log(`        ${issued.body?.error ?? ""}\n`);
  console.log("        Run: pnpm issuer:bootstrap, then set what it prints.\n");
  process.exit(0);
}

check("a credential is issued", issued.status === 200, JSON.stringify(issued.body).slice(0, 200));

if (issued.status === 200) {
  const d = issued.body;
  console.log(`        issuer     ${d.issuerAid}`);
  console.log(`        credential ${d.credentialSaid}`);
  console.log(`        chain      ${d.chain.length} bytes\n`);

  // THE point. Everything else is support.
  check(
    "the issuer is a DIFFERENT controller from the desk",
    d.issuerAid !== DESK,
    "a desk vouching for itself establishes nothing",
  );

  check("the chain names the credential", d.chain.includes(d.credentialSaid));
  check("the chain carries the issuer", d.chain.includes(d.issuerAid));
  check("the chain names the desk it is about", d.chain.includes(DESK));
  check("it reports the registry the credential can be revoked against", !!d.registry);
  check("and the schema it was issued under", !!d.schemaSaid);

  // Issuing twice must not reuse a credential: revoking one desk's
  // credential must not revoke another's.
  const again = await post({ aid: DESK, pkh: PKH, corridors: ["UPI:INR"] });
  check(
    "a second issuance is a distinct credential",
    again.status === 200 && again.body.credentialSaid !== d.credentialSaid,
    `${again.body?.credentialSaid} vs ${d.credentialSaid}`,
  );
  check(
    "but from the same issuer and registry",
    again.body?.issuerAid === d.issuerAid && again.body?.registry === d.registry,
  );
}

/* -- what must be refused ------------------------------------------------- */

// A basic prefix has no key event log, so no seal can ever exist for it.
// A credential vouching for one would vouch for something unusable.
const basic = await post({
  aid: "BBilc4-L3tFUnfM_wJr4S4OJanAv_VmF_dJNN6vkf2Ha",
  pkh: PKH,
});
check("a basic B-prefix AID is refused", basic.status === 400, `got ${basic.status}`);
check(
  "and the reason says why",
  (basic.body?.error ?? "").includes("key event log"),
  JSON.stringify(basic.body?.error),
);

check(
  "a malformed identifier is refused",
  (await post({ aid: "nonsense", pkh: PKH })).status === 400,
);
check(
  "a malformed key hash is refused",
  (await post({ aid: DESK, pkh: "nothex" })).status === 400,
);
check("a body that is not JSON is refused", (await post("xx")).status === 400);

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
console.log(
  "\nThe issuer's passcode is a server secret; the merchants' are derived\n" +
    "in their browsers from their own wallets and never reach us. That\n" +
    "asymmetry is what makes the chain worth publishing.",
);
process.exit(fail ? 1 : 0);
