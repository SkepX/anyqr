// Reclaim claim verification, against the running app.
//
// The canonicalisation is pinned by unit tests holding known answers from
// the published Reclaim SDK; this is about the route around it. It signs a
// claim with a throwaway key, configures that key as the attestor, and
// checks the two attacks the route exists to stop:
//
//   - a proof whose STATED identifier is not the one the attestor signed.
//     The signature covers a recomputed identifier, so swapping the field
//     leaves the signature valid — and the field is what gets anchored.
//     Reclaim's own verifier does not compare them.
//
//   - the same proof presented by a different wallet. A proof is a bearer
//     object, so without binding one merchant could anchor another's
//     standing. Binding puts the key hash in the Reclaim context.
//
// Run with the app serving and the test key as the attestor:
//
//   RECLAIM_ATTESTORS=<address printed below> pnpm -C app dev
//   pnpm e2e:claims
//
// With RECLAIM_ATTESTORS unset the route must fail CLOSED, and this
// asserts that instead.
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { reclaimIdentifier, reclaimSignData } from "@qrpay/sdk";

const APP = process.env.APP_URL ?? "http://localhost:3000";
const PKH = "aa".repeat(28);

/* -- a throwaway attestor ------------------------------------------------ */
// Fixed so the address is stable and can be put in the environment.
const PRIV = hexToBytes(
  "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318",
);
const PUB = secp256k1.getPublicKey(PRIV, false);
const ADDRESS = "0x" + bytesToHex(keccak_256(PUB.slice(1))).slice(-40);

/** EIP-191 personal-sign, as the Reclaim attestors produce it. */
function personalSign(message) {
  const body = utf8ToBytes(message);
  const prefix = utf8ToBytes(`\x19Ethereum Signed Message:\n${body.length}`);
  const digest = keccak_256(new Uint8Array([...prefix, ...body]));
  const sig = secp256k1.sign(digest, PRIV, { prehash: false, format: "recovered" });
  // noble returns v‖r‖s; Ethereum wants r‖s‖v with v offset by 27.
  return "0x" + bytesToHex(new Uint8Array([...sig.slice(1), sig[0] + 27]));
}

const PROVIDERS = {
  gmail: "f9f383fd-32d9-4c54-942f-5e9fda349762",
  hdfc: "343537da-09a8-4b34-a1dd-06a1166ff872",
  binance: "2b22db5c-78d9-4d82-84f0-a9e0a4ed0470",
};

let pass = 0, fail = 0;
const check = (n, ok, extra = "") =>
  ok ? (pass++, console.log(`  PASS  ${n}`)) : (fail++, console.log(`  FAIL  ${n} ${extra}`));

const post = async (body) => {
  const r = await fetch(`${APP}/api/claims/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text.slice(0, 200) };
  }
  return { status: r.status, body: parsed };
};

/* -- a well-formed, bound proof ------------------------------------------ */
const claim = {
  provider: "binance-p2p-merchant",
  parameters: '{"minTrades":"50"}',
  // The binding: the key hash travels in the context the proof was
  // requested with, which is what ties it to one wallet.
  context: JSON.stringify({ contextMessage: `anyqr:${PKH}` }),
  owner: ADDRESS,
  timestampS: Math.floor(Date.now() / 1000) - 60,
  epoch: 1,
};
const identifier = reclaimIdentifier(claim);
const proof = {
  identifier,
  claimData: { ...claim, identifier },
  signatures: [personalSign(reclaimSignData(claim))],
  // Deliberately truthful here; a later case lies about it.
  witnesses: [{ id: ADDRESS, url: "https://attestor.example.com" }],
};

console.log("\n=== Reclaim claim verification ===\n");
console.log(`test attestor  ${ADDRESS}`);

const first = await post({ proof, pkh: PKH, kind: "p2p_history", providerId: PROVIDERS.gmail });

if (first.status === 503) {
  console.log(`\nthe app has no RECLAIM_ATTESTORS set\n`);
  check("fails closed with no attestor set configured", true);
  check(
    "and says what is missing",
    /RECLAIM_ATTESTORS/.test(first.body?.error ?? ""),
    JSON.stringify(first.body),
  );
  console.log(
    `\n  To check the rest, restart the app with:\n` +
      `    RECLAIM_ATTESTORS=${ADDRESS} pnpm -C app dev\n`,
  );
} else if (
  first.status === 422 &&
  (first.body?.reasons ?? []).join(" ").includes("no attestor we trust")
) {
  // The app is pointed at Reclaim's REAL attestors, which is the right
  // configuration for production and the wrong one for this script: the
  // throwaway key below is not one of them, and cannot be. What that does
  // prove is the thing that matters most — a proof signed by someone who
  // is not an attestor is refused, however well formed it is.
  console.log("\nthe app trusts the real Reclaim attestors\n");
  check("a proof signed by a non-attestor is refused", true);
  check(
    "and the reason names the trust failure",
    (first.body?.reasons ?? []).join(" ").includes("no attestor we trust"),
    JSON.stringify(first.body?.reasons),
  );
  const replay = await post({ proof, pkh: "bb".repeat(28), kind: "p2p_history", providerId: PROVIDERS.gmail });
  check("an unbound proof is refused too", replay.status === 422, `got ${replay.status}`);
  check(
    "a malformed key hash is still a bad request",
    (await post({ proof, pkh: "nothex", kind: "p2p_history", providerId: PROVIDERS.gmail })).status === 400,
  );
  console.log(
    `\n  The accept path cannot be exercised against the real attestor\n` +
      `  set, because only Reclaim can produce a signature it accepts.\n` +
      `  To exercise it, restart the app with:\n` +
      `    RECLAIM_ATTESTORS=${ADDRESS} pnpm -C app dev\n`,
  );
} else {
  console.log();
  check(
    "a signed, bound proof verifies",
    first.status === 200 && first.body?.valid === true,
    JSON.stringify(first.body).slice(0, 200),
  );
  check("returns the claim", first.body?.claim?.identifier === identifier);
  check("the claim names the kind asked for", first.body?.claim?.kind === "p2p_history");
  // Only the hash goes on chain; the route must not hand the payload back
  // into a page that might log or store it.
  check(
    "nothing of the proof payload comes back",
    !JSON.stringify(first.body).includes("signatures"),
  );

  const forged = "0x" + "11".repeat(32);
  const swapped = await post({
    proof: {
      ...proof,
      identifier: forged,
      claimData: { ...proof.claimData, identifier: forged },
    },
    pkh: PKH,
    kind: "p2p_history",
    providerId: PROVIDERS.gmail,
  });
  check("a swapped identifier is refused", swapped.status === 422, `got ${swapped.status}`);
  check(
    "and the reason names the mismatch",
    (swapped.body?.reasons ?? []).join(" ").includes("does not match"),
    JSON.stringify(swapped.body?.reasons),
  );

  const replay = await post({ proof, pkh: "bb".repeat(28), kind: "p2p_history", providerId: PROVIDERS.gmail });
  check("the same proof fails for another wallet", replay.status === 422, `got ${replay.status}`);
  check(
    "and the reason is that it is unbound",
    (replay.body?.reasons ?? []).join(" ").includes("not bound"),
    JSON.stringify(replay.body?.reasons),
  );

  // Naming yourself as witness buys nothing: trust comes from the
  // server's attestor set, never from the proof.
  const liar = await post({
    proof: {
      ...proof,
      signatures: [personalSign(reclaimSignData({ ...claim, epoch: 99 }))],
      witnesses: [{ id: ADDRESS, url: "https://evil.example.com" }],
    },
    pkh: PKH,
    kind: "p2p_history",
    providerId: PROVIDERS.gmail,
  });
  check("a signature over different data is refused", liar.status === 422, `got ${liar.status}`);

  const stale = await post({
    proof: (() => {
      const old = { ...claim, timestampS: Math.floor(Date.now() / 1000) - 200 * 86_400 };
      const id = reclaimIdentifier(old);
      return {
        identifier: id,
        claimData: { ...old, identifier: id },
        signatures: [personalSign(reclaimSignData(old))],
        witnesses: proof.witnesses,
      };
    })(),
    pkh: PKH,
    kind: "p2p_history",
    providerId: PROVIDERS.gmail,
  });
  check("a proof past the freshness window is refused", stale.status === 422, `got ${stale.status}`);

  check(
    "a malformed key hash is a bad request",
    (await post({ proof, pkh: "nothex", kind: "p2p_history", providerId: PROVIDERS.gmail })).status === 400,
  );
  check(
    "an unknown claim kind is a bad request",
    (await post({ proof, pkh: PKH, kind: "invented", providerId: PROVIDERS.gmail })).status === 400,
  );
  check(
    "something that is not a proof is unprocessable",
    (await post({ proof: { nope: true }, pkh: PKH, kind: "social", providerId: PROVIDERS.gmail })).status === 422,
  );
}

/* -- the request route --------------------------------------------------- */
//
// This talks to Reclaim's live API with the real application credentials,
// so it checks the two things that would be quietly catastrophic: that the
// secret stays on the server, and that the context the browser is handed
// actually carries the binding. A config missing either is still a
// working proof request — it just produces a proof anyone could replay,
// over a digest anyone could guess.

console.log("\n=== the request route ===\n");

const startReq = async (body) => {
  const r = await fetch(`${APP}/api/claims/request`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text.slice(0, 200) };
  }
  return { status: r.status, body: parsed, raw: text };
};

const REAL_PKH = "aa".repeat(28);
const started = await startReq({ providerId: PROVIDERS.gmail, pkh: REAL_PKH });

if (started.status === 503) {
  console.log("  SKIP  RECLAIM_APP_ID / RECLAIM_APP_SECRET are not set\n");
} else {
  check("a proof request starts", started.status === 200, JSON.stringify(started.body).slice(0, 200));

  const secret = process.env.RECLAIM_APP_SECRET ?? "";
  check(
    "the application secret does NOT reach the client",
    secret.length > 10 && !started.raw.includes(secret) && !started.raw.includes(secret.slice(2)),
    secret.length > 10 ? "secret found in the response" : "RECLAIM_APP_SECRET not set here, cannot check",
  );

  let cfg = null;
  try {
    cfg = JSON.parse(started.body?.config ?? "null");
  } catch {
    /* reported by the next check */
  }
  check("the config is signed", !!cfg?.signature);
  check("and names the provider asked for", cfg?.providerId === PROVIDERS.gmail);

  const ctx = JSON.stringify(cfg?.context ?? {});
  check("the context binds the proof to this wallet", ctx.includes(REAL_PKH));
  // Without this the anchored digest is a commitment to low-entropy
  // values — a name, a date of birth — that anyone can attack by guessing.
  check(
    "the context carries a 128-bit nonce",
    /anyqr:[0-9a-f]{56}:[0-9a-f]{32}/.test(ctx),
    ctx.slice(0, 160),
  );

  const second = await startReq({ providerId: PROVIDERS.gmail, pkh: REAL_PKH });
  const nonceOf = (r) =>
    (JSON.stringify(JSON.parse(r.body.config).context).match(/anyqr:[0-9a-f]{56}:([0-9a-f]{32})/) ?? [])[1];
  check("a second request gets a different nonce", nonceOf(started) !== nonceOf(second));

  // Our credentials must only be spendable on providers we have described.
  const foreign = await startReq({
    providerId: "00000000-0000-4000-8000-000000000000",
    pkh: REAL_PKH,
  });
  check("a provider we do not offer is refused", foreign.status === 400, `got ${foreign.status}`);
  check(
    "a malformed key hash is refused before any API call",
    (await startReq({ providerId: PROVIDERS.gmail, pkh: "nothex" })).status === 400,
  );
}

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
