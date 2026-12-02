// Create anyqr's issuer identity and its credential registry.
//
// An AUTH_BEGIN publishes the credential chain that establishes why an AID
// may attest. Someone has to issue that credential, and it must not be the
// desk it vouches for — a credential you grant yourself establishes that
// you are willing to say so, which the attestation already said.
//
// So there are two controllers, deliberately asymmetric:
//
//   the merchant's desk   its passcode is derived in their browser from a
//                         signature by their own wallet, and never leaves
//                         it. We cannot sign as them, by construction.
//
//   anyqr's issuer        its passcode is a secret we hold, because the
//                         assertion is OURS: "this desk is one we
//                         recognise". It can issue and revoke credentials
//                         and nothing else — it cannot seal a merchant's
//                         attestations, move funds, or act on an escrow.
//                         That is a different class of key from the
//                         relayer this project removed, and worth keeping
//                         clear about.
//
// Both can live on the same KERIA server. Separation is at the controller,
// not the host: what matters is that the merchant's passcode is never ours
// to use.
//
// Idempotent. Run it on every deploy; it creates on the first and reports
// on the rest.
//
//   ANYQR_ISSUER_BRAN=<21 chars> \
//   KERIA_URL=… KERIA_BOOT_URL=… KERI_WITNESSES=… KERI_WITNESS_OOBIS=… \
//   ANYQR_SCHEMA_OOBI=… \
//   node scripts/issuer-bootstrap.mjs
import { signifyAgent } from "@qrpay/sdk";

const BRAN = process.env.ANYQR_ISSUER_BRAN?.trim();
const URL_ = process.env.KERIA_URL?.trim();
const BOOT = process.env.KERIA_BOOT_URL?.trim();
const SCHEMA_OOBI = process.env.ANYQR_SCHEMA_OOBI?.trim();
const NAME = process.env.ANYQR_ISSUER_NAME ?? "anyqr-issuer";
const REGISTRY = process.env.ANYQR_ISSUER_REGISTRY ?? "anyqr-desks";

const witnesses = (process.env.KERI_WITNESSES ?? "")
  .split(",")
  .map((w) => w.trim())
  .filter(Boolean);
const witnessOobis = (process.env.KERI_WITNESS_OOBIS ?? "")
  .split(",")
  .map((w) => w.trim())
  .filter(Boolean);

const missing = Object.entries({
  ANYQR_ISSUER_BRAN: BRAN,
  KERIA_URL: URL_,
  KERIA_BOOT_URL: BOOT,
  ANYQR_SCHEMA_OOBI: SCHEMA_OOBI,
})
  .filter(([, v]) => !v)
  .map(([k]) => k);

if (missing.length) {
  console.error(`missing: ${missing.join(", ")}\n`);
  console.error(
    "Generate a passcode with:\n" +
      "  node -e \"const c=require('crypto');\" \\\n" +
      "    -e \"console.log(c.randomBytes(16).toString('base64url').slice(0,21))\"\n\n" +
      "Store it as a secret. It is the whole of the issuer's authority:\n" +
      "lose it and no desk can be vouched for again without re-issuing\n" +
      "every credential; leak it and someone else can vouch as anyqr.",
  );
  process.exit(2);
}

if (BRAN.length !== 21) {
  console.error(`ANYQR_ISSUER_BRAN must be exactly 21 characters, got ${BRAN.length}`);
  process.exit(2);
}

if (witnesses.length === 0) {
  console.error(
    "KERI_WITNESSES is empty. An identifier with no witnesses has a key\n" +
      "event log only this agent can serve, so nobody can verify a seal\n" +
      "without asking us — which is not verification.",
  );
  process.exit(2);
}

console.log("\n=== anyqr issuer bootstrap ===\n");
console.log(`agent     ${URL_}`);
console.log(`witnesses ${witnesses.length} (${witnesses.map((w) => w.slice(0, 12) + "…").join(", ")})`);
console.log(`schema    ${SCHEMA_OOBI}\n`);

const agent = await signifyAgent({
  url: URL_,
  bootUrl: BOOT,
  bran: BRAN,
  witnesses,
  witnessOobis,
  toad: process.env.KERI_TOAD ? Number(process.env.KERI_TOAD) : undefined,
});

// The schema has to be resolvable before a credential can be issued
// against it, and the agent caches it per client — so this runs here even
// though the merchant's agent resolves it too.
await agent.resolveSchema(SCHEMA_OOBI);
console.log("schema resolved");

const issuerAid = await agent.aidFor(NAME);
console.log(`issuer AID   ${issuerAid}`);

const registry = await agent.registryFor(NAME, REGISTRY);
console.log(`registry     ${registry}`);

// A registry is the transaction event log issuance and revocation are
// written to. Without one a credential could never be withdrawn, which
// matters more than it sounds: a desk that turns out to be fraudulent
// needs its credential revoked, and an AUTH_END published.
console.log(
  `\nSet these where the app issues credentials:\n` +
    `  ANYQR_ISSUER_BRAN=<the secret you generated>\n` +
    `  ANYQR_ISSUER_AID=${issuerAid}\n` +
    `  ANYQR_ISSUER_REGISTRY=${registry}\n` +
    `  ANYQR_SCHEMA_SAID=${SCHEMA_OOBI.split("/").pop()}\n`,
);
console.log(
  "The issuer's passcode is a server secret and the merchants' are not.\n" +
    "If a change ever makes the server able to derive a merchant's\n" +
    "passcode, that is a redesign and not an optimisation.",
);
