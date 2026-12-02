// Rate quotes and reputation on Preprod.
//
// Both are CIP-0170 attestations, like an identity anchor, so they carry
// the same caveat: well-formed and not yet verifiable, because an ATTEST is
// authenticated by a seal in the signer's key event log and there is no
// agent to issue one. The AIDs here are stand-ins — structurally correct
// self-addressing prefixes with no KEL behind them — exactly as
// identity-anchor.mjs uses.
//
// What this proves is everything either side of that gap: the envelopes are
// written correctly, they read back off the chain, their digests recompute,
// the cheapest live quote wins, and a score derived from real on-chain
// attestations lands where the scoring says it should — including the cliff.
import { randomBytes } from "node:crypto";
import {
  ANYQR_LABEL,
  MtrDex,
  bestQuote,
  computeScore,
  createClient,
  encodeMatter,
  liveQuotes,
  parseQuoteMetadata,
  parseReputationMetadata,
  publishQuote,
  publishReputation,
  tierFor,
} from "@qrpay/sdk";
import { loadBlueprint, pickValidator } from "@qrpay/sdk/blueprint";
import { blake3 } from "@noble/hashes/blake3.js";
import { paymentCredentialOf } from "@lucid-evolution/lucid";
import { withFreshWallet, scanTx, network, describeSdkError, escrowValidatorFromEnv, escrowRefFromEnv } from "./lib.mjs";

const POLICY = process.env.TUSDC_POLICY_ID;
const NAME = process.env.TUSDC_ASSET_NAME;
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

const metadataOf = async (txHash) => {
  const rows = await bf(`/txs/${txHash}/metadata`);
  if (!rows) return null;
  const out = {};
  for (const row of rows) out[String(row.label)] = row.json_metadata;
  return out;
};

/** A structurally valid self-addressing AID with no KEL behind it. */
const standInAid = (label) =>
  encodeMatter(
    blake3(new TextEncoder().encode(`anyqr-standin:${label}:${Date.now()}`)),
    MtrDex.Blake3_256,
  );

const admin = await withFreshWallet("admin");
const adminAddr = await admin.wallet().address();
const adminPkh = paymentCredentialOf(adminAddr).hash;
const cfg = (lucid) => ({
  lucid, validator,
  usdc: { policyId: POLICY, assetName: NAME },
  adminPkh,
});

/**
 * Run a step, rebuilding once on a stale coin set.
 *
 * Every wallet here publishes several attestations in a row, so each one
 * follows its own previous transaction — exactly the window where the
 * provider's index has not caught up and the wallet still lists inputs it
 * has already spent. Same handling as the escrow suites.
 */
async function step(label, build) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await build();
    if (r.isOk()) {
      console.log(`[${label}] ${r.value.txHash}`);
      console.log(`      ${scanTx(r.value.txHash)}`);
      return r.value;
    }
    const msg = describeSdkError(r.error);
    if (!/TxSubmitError|BadInputsUTxO|already been included|All inputs are spent/i.test(msg) || attempt === 1)
      throw new Error(`${label} failed: ${msg.slice(0, 300)}`);
    console.log(`[${label}] stale coin set — waiting a block and rebuilding`);
    await new Promise((r2) => setTimeout(r2, 45_000));
  }
}

console.log(`\n=== attestations on ${network()} ===\n`);

const CORRIDOR = "UPI:INR";
const merchantAid = standInAid("merchant");
const adminAid = standInAid("admin2");

/* ====================================================================== */
/* The gate: a basic prefix cannot carry a seal                            */
/* ====================================================================== */

const basicAid = "B" + "A".repeat(43);
const gated = await publishQuote(createClient(cfg(await withFreshWallet("merchant")))).prepare({
  aid: basicAid,
  seal: async () => "1",
  corridor: CORRIDOR,
  spreadBps: 100,
  referenceRate: 94.26,
  maxOrderUsdc: 100_000_000n,
});
check(
  "gate: a basic-prefix AID cannot publish a quote",
  gated.isErr(),
  gated.isOk() ? "it built one" : "",
);

const gatedRep = await publishReputation(
  createClient(cfg(await withFreshWallet("merchant"))),
).prepare({
  aid: basicAid,
  seal: async () => "1",
  orderId: "x",
  subject: adminPkh,
  role: "merchant",
  outcome: "settled",
  settleMs: 1000,
  usdcAmount: 1_000_000n,
  fiatCurrency: "INR",
});
check("gate: a basic-prefix AID cannot publish reputation", gatedRep.isErr());
console.log();

/* ====================================================================== */
/* Quotes: two merchants compete                                           */
/* ====================================================================== */

const dearTx = await step("1 merchant publishes 2.50%", async () =>
  publishQuote(createClient(cfg(await withFreshWallet("merchant")))).execute({
    aid: merchantAid,
    seal: async () => "1",
    corridor: CORRIDOR,
    spreadBps: 250,
    referenceRate: 94.262076,
    validForMin: 120,
    maxOrderUsdc: 100_000_000n,
  }),
);

const cheapTx = await step("2 second desk publishes 1.40%", async () =>
  publishQuote(createClient(cfg(await withFreshWallet("admin")))).execute({
    aid: adminAid,
    seal: async () => "1",
    corridor: CORRIDOR,
    spreadBps: 140,
    referenceRate: 94.262076,
    validForMin: 120,
    // Deliberately small: it must win on price yet be refused for a
    // bigger order, which is the case a buyer has to be protected from.
    maxOrderUsdc: 20_000_000n,
  }),
);
console.log();

const quotes = [];
for (const [label, tx] of [["dear", dearTx], ["cheap", cheapTx]]) {
  const meta = await metadataOf(tx.txHash);
  const q = meta ? parseQuoteMetadata(tx.txHash, meta) : null;
  check(`${label}: reads back off the chain as a quote`, q !== null);
  if (!q) continue;
  check(`${label}: digest recomputes over the record`, q.digestValid === true);
  check(`${label}: corridor survived`, q.corridor === CORRIDOR);
  quotes.push(q);
}

check("board: both quotes are live", liveQuotes(quotes, { corridor: CORRIDOR }).length === 2);
check(
  "board: cheapest first",
  liveQuotes(quotes, { corridor: CORRIDOR })[0]?.spreadBps === 140,
);

const smallOrder = bestQuote(quotes, { corridor: CORRIDOR, usdcUnits: 10_000_000n });
check("buyer: a small order takes the 1.40% quote", smallOrder?.spreadBps === 140);

const bigOrder = bestQuote(quotes, { corridor: CORRIDOR, usdcUnits: 50_000_000n });
check(
  "buyer: an order above the cheap quote's cap takes the 2.50% one",
  bigOrder?.spreadBps === 250,
  `got ${bigOrder?.spreadBps}`,
);

const hugeOrder = bestQuote(quotes, { corridor: CORRIDOR, usdcUnits: 500_000_000n });
check("buyer: an order above every cap takes none of them", hugeOrder === null);
check(
  "buyer: another corridor's quotes are not offered",
  bestQuote(quotes, { corridor: "PIX:BRL", usdcUnits: 1_000_000n }) === null,
);
console.log();

/* ====================================================================== */
/* Reputation: attestations, a score, and the cliff                        */
/* ====================================================================== */

const subject = paymentCredentialOf(
  await (await withFreshWallet("merchant")).wallet().address(),
).hash;

// The admin desk rates the merchant on two settled orders.
const repTxs = [];
for (const [i, settleMs] of [60_000, 120_000].entries()) {
  const tx = await step(`3.${i + 1} admin rates the merchant: settled`, async () =>
    publishReputation(createClient(cfg(await withFreshWallet("admin")))).execute({
      aid: adminAid,
      seal: async () => String(i + 2),
      orderId: randomBytes(6).toString("hex"),
      subject,
      role: "merchant",
      outcome: "settled",
      settleMs,
      usdcAmount: 25_000_000n,
      fiatCurrency: "INR",
    }),
  );
  repTxs.push(tx);
}
console.log();

const attestations = [];
for (const tx of repTxs) {
  const meta = await metadataOf(tx.txHash);
  const a = meta ? parseReputationMetadata(tx.txHash, meta) : null;
  check("reputation: reads back off the chain", a !== null);
  if (a) {
    check("reputation: digest recomputes", a.digestValid === true);
    attestations.push(a);
  }
}

const score = computeScore(subject, attestations);
check("score: counted both attestations", score.orders === 2, String(score.orders));
check("score: both settled", score.settled === 2);
check("score: volume summed from the chain", score.volumeUsdc === "50000000", score.volumeUsdc);
check("score: above zero", score.score > 0, String(score.score));
check("score: a new merchant starts at the base tier", score.tier === "new" || score.tier === "bronze");
check(
  "score: ceiling is bounded",
  BigInt(score.maxOrderUsdc) > 0n && BigInt(score.maxOrderUsdc) <= 5_000_000_000n,
);

// Stake gates the higher tiers, independently of score.
check(
  "score: stake does not grant a tier the score has not earned",
  tierFor(score.score, 10_000_000_000n) !== "gold" || score.score >= 700,
);

// The cliff, computed over real on-chain attestations plus one that says
// arbitration found against them.
const withTheft = [
  ...attestations,
  { ...attestations[0], orderId: "theft", outcome: "resolved_against", txHash: "local", digestValid: true },
];
const after = computeScore(subject, withTheft);
check("cliff: one resolved_against zeroes the score", after.score === 0, String(after.score));
check("cliff: and drops them to the base ceiling", after.tier === "new");

// A subject cannot lift themselves.
const selfRated = [
  ...attestations,
  { ...attestations[0], orderId: "self", rater: subject, txHash: "local", digestValid: true },
];
check(
  "score: a self-rating is ignored",
  computeScore(subject, selfRated).orders === attestations.length,
);

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
console.log(
  "\nNote: these attestations are well-formed and NOT yet verifiable — an\n" +
  "ATTEST is authenticated by a seal in the signer's key event log, which\n" +
  "needs an agent. The AIDs above are stand-ins.",
);
process.exit(fail ? 1 : 0);
