// Routing by reputation, against the live board.
//
// Two rules, failing in different directions:
//
//   ELIGIBILITY — a desk is not offered an order above the ceiling its
//   reputation has earned. Permanent while the score stands.
//
//   HEAD START — among desks that could take it, better reputation looks
//   first. Temporary by design: after the slowest tier's delay the order
//   reaches everyone eligible, so nothing starves.
//
// This asserts the rule as an INVARIANT over whatever is on the board,
// rather than staging a scenario:
//
//   an order appears on the routed board
//     iff  its size is within the desk's ceiling
//     and  its age is at least the desk's head start
//
// Written that way for two reasons. The first attempt placed orders with a
// 20-minute accept window and then waited; they aged out mid-run and
// vanished, and the suite called it a routing failure when the board was
// simply correct. The second is funding: proving the ceiling half means
// placing an order ABOVE it, the smallest tier ceiling is 50 tUSDM, and
// the settlement token is Mehen's tUSDM on Preprod, which our keys cannot
// mint — it comes from a faucet. An invariant over the existing board
// needs neither a scenario nor a top-up, and it checks the same
// implication in both directions for every order present.
//
// `routing.test.ts` covers the rule's own arithmetic, boundaries
// included. What only a live run can show is that the board applies it.
//
// Needs the app running (pnpm -C app dev).
import { randomBytes } from "node:crypto";
import { paymentCredentialOf } from "@lucid-evolution/lucid";
import {
  OBSERVABILITY_FLOOR_MS,
  TIER_CEILING,
  createClient,
  headStartFor,
  placeOrder,
} from "@qrpay/sdk";
import { loadBlueprint, pickValidator } from "@qrpay/sdk/blueprint";
import { withFreshWallet, scanTx, network, describeSdkError, escrowValidatorFromEnv, escrowRefFromEnv } from "./lib.mjs";

const APP = process.env.APP_URL ?? "http://localhost:3000";
const POLICY = process.env.TUSDC_POLICY_ID;
const NAME = process.env.TUSDC_ASSET_NAME;
if (!POLICY || !NAME) throw new Error("TUSDC_POLICY_ID/TUSDC_ASSET_NAME not set");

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

const lucid = await withFreshWallet("user");
const userAddr = await lucid.wallet().address();
const adminPkh = paymentCredentialOf(
  await (await withFreshWallet("admin")).wallet().address(),
).hash;
const merchantPkh = paymentCredentialOf(
  await (await withFreshWallet("merchant")).wallet().address(),
).hash;

const client = createClient({
  lucid,
  validator,
  usdc: { policyId: POLICY, assetName: NAME },
  adminPkh,
});

console.log(`\n=== routing by reputation on ${network()} ===\n`);
console.log(`desk pkh    ${merchantPkh}`);

/* -- the desk's standing, as the server computes it ---------------------- */
// Read rather than assumed: the demo merchant accumulates settled orders
// as these suites run, so its tier moves.
const rep = await fetch(`${APP}/api/reputation?pkh=${merchantPkh}`).then((r) => r.json());
const tier = rep?.score?.tier;
const ceiling = BigInt(rep?.score?.maxOrderUsdc ?? "0");
const delay = headStartFor(tier);
console.log(
  `desk tier   ${tier}  ceiling ${ceiling} units  head start ${delay / 1000}s  ` +
    `(${rep?.score?.orders} orders)\n`,
);
check("standing: the server reports a tier", typeof tier === "string");
check(
  "standing: the ceiling matches the tier table",
  ceiling === TIER_CEILING[tier],
  `${ceiling} vs ${TIER_CEILING[tier]}`,
);

const board = async (pkh) => {
  const url = pkh ? `${APP}/api/orders/list?pkh=${pkh}` : `${APP}/api/orders/list`;
  return await fetch(url, { cache: "no-store" }).then((r) => r.json());
};
const ids = (b) => new Set((b.orders ?? []).map((o) => o.orderId));

/* -- place one if we can, so there is something fresh to stage ----------- */
const unit = POLICY + NAME;
const held = (await lucid.utxosAt(userAddr)).reduce(
  (t, u) => t + BigInt(u.assets[unit] ?? 0n),
  0n,
);
console.log(`buyer holds ${held} units of the settlement token`);

const place = async (label, units) => {
  const orderId = randomBytes(8).toString("hex");
  const r = await placeOrder(client).execute({
    orderId,
    usdcAmount: units,
    fiatAmount: 100_00n,
    fiatCurrency: "INR",
    // Hours, not minutes, for the reason in the header.
    acceptWindowMin: 180,
    completeWindowMin: 240,
  });
  if (r.isErr()) throw new Error(`${label} failed: ${describeSdkError(r.error)}`);
  console.log(`[${label}] ${orderId}  ${units} units`);
  console.log(`      ${scanTx(r.value.txHash)}`);
  // The board reads the chain, so it cannot see the order until the place
  // transaction is indexed.
  await client.waitForStatus(orderId, "Placed");
  return { orderId, txHash: r.value.txHash };
};

/**
 * Wait until the buyer's coin set reflects a submitted transaction.
 *
 * Re-reading UTxOs straight after a submit is not enough: the provider
 * still reports the spent input as unspent and the change output does not
 * exist yet, so the next transaction is built on inputs already consumed
 * and rejected with "All inputs are spent". Poll the address index until
 * the change output appears instead.
 */
const settle = async (hash) => {
  await lucid.awaitTx(hash);
  for (let i = 0; i < 30; i++) {
    const utxos = await lucid.utxosAt(userAddr);
    if (utxos.some((u) => u.txHash === hash)) {
      lucid.overrideUTxOs(utxos);
      return;
    }
    await new Promise((r) => setTimeout(r, 5_000));
  }
  throw new Error(`coin set never reflected ${hash}`);
};

// Small, and safely inside every tier's ceiling: this order is here to
// test the head start, not the ceiling.
const small = ceiling / 10n < 1_000_000n ? ceiling / 10n : 1_000_000n;

// Above the LOWEST tier's ceiling and below this desk's. One order, two
// desks, opposite answers — which is the part worth proving: the ceiling
// is per-reputation, not a global filter on the board. Sized against the
// bottom tier so it locks 51 rather than 201 units.
const straddle = TIER_CEILING.new + 1_000_000n;

let freshId = null;
let straddleId = null;
let lastTx = null;
if (held >= small) {
  const placed = await place("head-start order", small);
  freshId = placed.orderId;
  lastTx = placed.txHash;
  check("setup: the small order is inside this desk's ceiling", small <= ceiling);
} else {
  console.log(
    "\n  NOTE  the buyer wallet holds no settlement token, so no fresh\n" +
      "        order is staged. The invariant below still runs over the\n" +
      "        existing board.",
  );
}

if (held >= small + straddle && straddle <= ceiling) {
  if (lastTx) await settle(lastTx);
  straddleId = (await place("straddling order", straddle)).orderId;
  console.log(
    `      above the 'new' ceiling (${TIER_CEILING.new}) and inside this ` +
      `desk's (${ceiling})`,
  );
} else {
  console.log(
    `\n  SKIP  the ceiling check — it needs ${small + straddle} units and a\n` +
      `        desk ceiling above ${straddle}; held ${held}, ceiling ${ceiling}.`,
  );
}

/* -- 1. the unrouted board is the whole board ---------------------------- */
const all = await board(null);
check("unrouted: reports itself unrouted", all.routed === false);
if (freshId) check("unrouted: shows the small order", ids(all).has(freshId));
if (straddleId) check("unrouted: shows the straddling order", ids(all).has(straddleId));

const open = (all.orders ?? []).filter((o) => o.status === "Placed");
console.log(`\n${open.length} unclaimed order(s) on the board\n`);

/* -- 2. the routed board, checked against the rule ----------------------- */
const routedBoard = await board(merchantPkh);
check("routed: reports itself routed", routedBoard.routed === true);

const shown = ids(routedBoard);
const now = Date.now();

// The head start is DEMAND-SENSITIVE. Staggering only buys fairness when
// desks are competing; with nobody else watching it just delays the buyer,
// who is standing at a shop counter. So the effective delay depends on
// what the board reports about contention, and this suite — a single desk
// polling alone — usually sees none. Asserting the delay unconditionally
// is what this check used to do, and it encoded a rule the product no
// longer follows.
const rivals = routedBoard.contention ?? 0;
const effectiveDelay = rivals === 0 ? 0 : delay;
console.log(
  `${rivals} other desk(s) watching, so the head start in force is ` +
    `${effectiveDelay / 1000}s (this desk's tier would give ${delay / 1000}s)\n`,
);

const disagreements = [];
for (const o of open) {
  const age = now - (o.placedAt ?? now);
  const expected = BigInt(o.usdcAmount) <= ceiling && age >= effectiveDelay;
  if (shown.has(o.orderId) !== expected)
    disagreements.push(
      `${o.orderId} age ${Math.round(age / 1000)}s size ${o.usdcAmount} ` +
        `expected ${expected} got ${shown.has(o.orderId)}`,
    );
}
check(
  `invariant: all ${open.length} unclaimed order(s) match the rule`,
  disagreements.length === 0,
  disagreements.join("; "),
);

/* -- 3. the same order, two desks, opposite answers ---------------------- */
//
// The ceiling is the half of this rule that bites permanently, and the
// claim is that it is derived from a desk's own reputation. A fresh key
// hash has no attestations about it, so it scores as `new` with a 50-unit
// ceiling; the demo desk has settled trades and carries more. An order
// between the two must be offered to one and withheld from the other, and
// it is the SAME order on the SAME board — so nothing but reputation can
// account for the difference.
if (straddleId) {
  const strangerPkh = randomBytes(28).toString("hex");
  const strangerRep = await fetch(`${APP}/api/reputation?pkh=${strangerPkh}`).then((r) =>
    r.json(),
  );
  const strangerCeiling = BigInt(strangerRep?.score?.maxOrderUsdc ?? "0");
  console.log(
    `\na desk with no history: tier ${strangerRep?.score?.tier} ` +
      `ceiling ${strangerCeiling}\n`,
  );
  check("stranger: a desk with no history scores as new", strangerRep?.score?.tier === "new");
  check(
    "stranger: and gets the base ceiling",
    strangerCeiling === TIER_CEILING.new,
    `${strangerCeiling} vs ${TIER_CEILING.new}`,
  );

  const strangerBoard = await board(strangerPkh);
  check(
    "ceiling: the straddling order is NOT offered to the desk with no history",
    !ids(strangerBoard).has(straddleId),
    `${straddle} units against a ${strangerCeiling} ceiling`,
  );

  // And the same order IS within this desk's ceiling, so once it has aged
  // past the head start it must appear. Checked after the wait below.
  check(
    "ceiling: it is inside this desk's ceiling, so the rule differs by desk alone",
    straddle <= ceiling,
  );
}

/* -- 4. the head start, on the order just placed ------------------------- */
if (freshId) {
  const row = open.find((o) => o.orderId === freshId);
  const age = row ? now - (row.placedAt ?? now) : null;
  console.log(
    `\nthe order just placed is ${age === null ? "?" : Math.round(age / 1000)}s old; ` +
      `this desk waits ${delay / 1000}s\n`,
  );

  if (age !== null && age < delay) {
    // CREATE CONTENTION FIRST. The head start is demand-sensitive now: it
    // is withheld only when another desk is competing for the same order,
    // so a suite polling alone would see no stagger and conclude the rule
    // had vanished. A rival desk has to keep polling for the whole wait,
    // because presence expires — one poll at the start would lapse and the
    // order would be released early for the wrong reason.
    const rivalPkh = randomBytes(28).toString("hex");
    await board(rivalPkh);
    const heartbeat = setInterval(() => {
      board(rivalPkh).catch(() => {});
    }, 10_000);

    try {
      const contested = await board(merchantPkh);
      check(
        "head start: a rival desk watching is what puts the stagger in force",
        (contested.contention ?? 0) > 0,
        `contention ${contested.contention}`,
      );
      check(
        "head start: a young order is withheld while a rival is watching",
        !ids(contested).has(freshId),
      );

      const waitMs = delay - age + 20_000;
      console.log(`waiting ${Math.round(waitMs / 1000)}s for the head start to elapse...\n`);
      await new Promise((r) => setTimeout(r, waitMs));

      // The board caches its chain scan, so poll rather than assume the
      // next call is fresh.
      let later = await board(merchantPkh);
      for (let i = 0; i < 12 && !ids(later).has(freshId); i++) {
        await new Promise((r) => setTimeout(r, 10_000));
        later = await board(merchantPkh);
      }
      check(
        "head start: nothing starves — it arrives once the delay passes",
        ids(later).has(freshId),
      );
    } finally {
      clearInterval(heartbeat);
    }

    // The straddling order is about the CEILING, not the head start, so
    // it is checked with the rival gone. Holding it inside the contended
    // window made it fail for the wrong reason: the stagger the heartbeat
    // was keeping in force applies to every order on the board, and that
    // one is younger than the one we just waited out.
    if (straddleId) {
      let after = await board(merchantPkh);
      for (let i = 0; i < 12 && !ids(after).has(straddleId); i++) {
        await new Promise((r) => setTimeout(r, 10_000));
        after = await board(merchantPkh);
      }
      check(
        "ceiling: and the straddling order reaches THIS desk, which can take it",
        ids(after).has(straddleId),
        "same order the desk with no history was refused",
      );
    }
  } else {
    // Stated rather than silently skipped: this latency is what the head
    // start has to be sized against, and the reason a 45-second step was
    // not a step at all.
    console.log(
      `  NOTE  it was already past this desk's delay by the time it became\n` +
        `        observable. An order is first visible about ` +
        `${OBSERVABILITY_FLOOR_MS / 1000}s after its\n` +
        `        block time, so any head start under that never gets a turn\n` +
        `        to wait. The withheld case cannot be staged for a ${tier}\n` +
        `        desk from here; routing.test.ts covers it.`,
    );
    check("head start: an order past the delay is offered", shown.has(freshId));
  }
}

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
console.log(
  "\nAny order placed here is left open on purpose: it expires at its\n" +
    "accept deadline and the buyer can refund. Nothing here accepts a trade.",
);
process.exit(fail ? 1 : 0);
