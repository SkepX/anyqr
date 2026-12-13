// Every order path against the live Preprod contract, in rounds run hours
// apart, with what happened kept for a report.
//
//   node --env-file=.env scripts/e2e-rounds.mjs --round 3 --out <dir> [--site <url>]
//
// The contract, coin and fee come from the site's own /api/config, so a
// round tests what the site runs, not a copy built from local settings.
//
// Each round:
//   1. checks the site: its pages and APIs answer, and /api/config builds
//      the contract its footprint declares;
//   2. finishes the orders earlier rounds left waiting on a deadline:
//        refund   accepted, never marked paid: the buyer takes it back
//                 after the complete deadline (30 minutes)
//        claim    marked paid, the buyer silent: the merchant takes it
//                 after the dispute window (15 minutes)
//        timeout  disputed, nobody rules: a third party pushes the buyer's
//                 refund after 48 hours, and keeps nothing for it
//   3. runs a completed order, a cancel, and a dispute ruled two-of-three
//      through the site's own propose and co-sign endpoints, then starts
//      the waiting kinds (one 48-hour order at a time);
//   4. checks the site's order board lists what is still open.
//
// Buyers rotate over .wallets/buyer2..5. Results append to
// <out>/rounds.jsonl, one line per round; orders still waiting live in
// <out>/pending.json. Testnet only.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { paymentCredentialOf, validatorToScriptHash } from "@lucid-evolution/lucid";
import {
  acceptOrder,
  aidFromKey,
  cancelUnaccepted,
  complete,
  confirmAndRelease,
  createClient,
  encryptForMerchant,
  generateEciesKeys,
  markPaid,
  placeOrder,
  raiseDispute,
  refund,
  resolveDispute,
  setPaymentAddr,
  timeoutRefund,
} from "@qrpay/sdk";
import { describeSdkError, network, waitGone, withFreshWallet, withWallet } from "./lib.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const ROUND = Number(flag("round", "1"));
const OUT = flag("out", "rounds");
const SITE = flag("site", "https://anyqr-preprod.vercel.app").replace(/\/$/, "");
const KOIOS = "https://preprod.koios.rest/api/v1";
const BUYERS = ["buyer2", "buyer3", "buyer4", "buyer5"];
const UNITS = 100_000n; // 0.1 of the coin per order
const SHOP_QR = "upi://pay?pa=democafe@anyqr&pn=Demo%20Cafe&am=10.00&cu=INR";
const SCENARIO_LIMIT_MS = 25 * 60_000;
const TRANSIENT =
  /ConnectionError|fetch failed|ECONNRESET|socket hang up|timed out|\b(429|502|503|504)\b|ORDER_NOT_FOUND|BadInputsUTxO|unknown UTxO|Unexpected end of JSON/i;

if (network() === "Mainnet") throw new Error("rounds run on Preprod only");
mkdirSync(OUT, { recursive: true });
const PENDING = join(OUT, "pending.json");

/* -- the site, and the contract it runs --------------------------------- */

async function api(path, body) {
  const r = await fetch(`${SITE}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${path}: ${json.error ?? r.status}`);
  return json;
}

const config = await api("/api/config");
if (config.network !== network()) throw new Error(`${SITE} runs ${config.network}, this runs ${network()}`);
const coin = config.usdc;
const unit = coin.policyId + coin.assetName;
const FEE_BPS = BigInt(config.fee?.bps ?? 0);
const clientOf = (lucid) =>
  createClient({
    lucid,
    validator: config.validator,
    usdc: config.usdc,
    adminPkh: config.adminPkh,
    resolvers: config.resolvers,
    fee: config.fee ?? undefined,
  });

const wallets = {};
/** Every wallet handle this round made, so a retry can re-read their coins. */
const live = new Set();
async function wallet(name) {
  const lucid = await withFreshWallet(name);
  const address = await lucid.wallet().address();
  wallets[name] = address;
  // withFreshWallet pins the coins it read. A view taken a block behind
  // stays a block behind on every retry unless it is read again.
  const refresh = async () => {
    const utxos = await lucid.utxosAt(address);
    if (utxos.length) lucid.overrideUTxOs(utxos);
  };
  const w = { lucid, address, client: clientOf(lucid), refresh };
  live.add(w);
  return w;
}

/* -- the chain, read independently of the SDK --------------------------- */

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

async function koios(path, body) {
  for (let i = 0; ; i++) {
    const r = await fetch(`${KOIOS}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    }).catch(() => null);
    if (r?.ok) return r.json();
    if (i >= 5) throw new Error(`Koios ${path}: ${r?.status ?? "no answer"}`);
    await sleep(3_000 * (i + 1));
  }
}

/** A confirmed transaction's inputs, outputs, fee, mint and tag. */
async function txInfo(hash) {
  for (let i = 0; i < 40; i++) {
    const [t] = await koios("/tx_info", {
      _tx_hashes: [hash],
      _inputs: true,
      _metadata: true,
      _assets: true,
    });
    if (t) return t;
    await sleep(5_000);
  }
  throw new Error(`${hash} never appeared on Koios`);
}

const coinIn = (o) =>
  BigInt((o.asset_list ?? []).find((a) => a.policy_id + a.asset_name === unit)?.quantity ?? 0);
const outsTo = (t, address) => t.outputs.filter((o) => o.payment_addr.bech32 === address);
const sum = (xs, f) => xs.reduce((n, x) => n + f(x), 0n);
/** The coin an address gained (or lost) in a transaction: a builder's own
 *  coins come back as change, so outputs alone overstate it. */
const netCoin = (t, address) =>
  sum(outsTo(t, address), coinIn) -
  sum(t.inputs.filter((i) => i.payment_addr.bech32 === address), coinIn);
const tagOf = (t) => t.metadata?.["674"]?.msg ?? null;
const burned = (t, orderId) =>
  (t.assets_minted ?? []).some(
    (m) => m.asset_name === orderId && BigInt(m.quantity) === -1n,
  );
/** ADA that left (negative) or reached an address across transactions. */
async function netLovelace(hashes, address) {
  let n = 0n;
  for (const h of hashes) {
    const t = await txInfo(h);
    n += sum(outsTo(t, address), (o) => BigInt(o.value));
    n -= sum(
      t.inputs.filter((i) => i.payment_addr.bech32 === address),
      (i) => BigInt(i.value),
    );
  }
  return n;
}

/* -- one scenario's record ---------------------------------------------- */

function scenario(name, buyer) {
  const rec = { name, buyer, orderId: null, ok: true, checks: [], steps: [], error: null, startedAt: Date.now() };
  return {
    rec,
    check(label, ok, detail = "") {
      rec.checks.push({ label, ok: !!ok, detail: String(detail).slice(0, 300) });
      if (!ok) rec.ok = false;
    },
    async step(label, run) {
      const t0 = Date.now();
      // A provider that is down, or a view a block behind, is retried; a
      // refusal for any other reason is the result.
      for (let attempt = 1; ; attempt++) {
        const r = await run();
        if (r.isOk()) {
          rec.steps.push({ label, txHash: r.value.txHash, ms: Date.now() - t0, attempts: attempt });
          return r.value.txHash;
        }
        const msg = describeSdkError(r.error);
        if (attempt >= 4 || !TRANSIENT.test(msg)) throw new Error(`${label}: ${msg}`);
        rec.retries = (rec.retries ?? 0) + 1;
        rec.retryReasons = [...(rec.retryReasons ?? []), `${label}: ${msg.slice(0, 160)}`];
        await sleep(20_000 * attempt);
        for (const w of live) await w.refresh().catch(() => {});
      }
    },
  };
}

async function within(rec, run) {
  let timer;
  try {
    await Promise.race([
      run(),
      new Promise((_, no) => {
        timer = setTimeout(() => no(new Error(`gave up after ${SCENARIO_LIMIT_MS / 60_000} minutes`)), SCENARIO_LIMIT_MS);
      }),
    ]);
  } catch (e) {
    rec.ok = false;
    rec.error = String(e?.message ?? e).slice(0, 2_000);
  } finally {
    clearTimeout(timer);
    rec.endedAt = Date.now();
    // Network fees, for the report's cost per path.
    for (const s of rec.steps)
      try {
        s.fee = (await txInfo(s.txHash)).fee;
      } catch {
        /* reported without a fee */
      }
  }
  return rec;
}

/* -- the steps every path shares ---------------------------------------- */

const merchantKeys = () => ({
  ecies: generateEciesKeys(),
  aid: aidFromKey(ed25519.getPublicKey(ed25519.utils.randomSecretKey())),
});
const newOrderId = () => randomBytes(8).toString("hex");
const expectedFee = (units) => (units * FEE_BPS) / 10_000n;

async function place(s, buyerName) {
  const orderId = newOrderId();
  s.rec.orderId = orderId;
  const b = await wallet(buyerName);
  await s.step("place", () =>
    placeOrder(b.client).execute({
      orderId,
      usdcAmount: UNITS,
      fiatAmount: 1_000n,
      fiatCurrency: "INR",
      acceptWindowMin: 10,
      completeWindowMin: 30,
    }),
  );
  const o = await b.client.waitForStatus(orderId, "Placed", { timeoutMs: 300_000 });
  s.check("placed: the escrow holds the coin", o.datum.usdc_amount === UNITS, o.datum.usdc_amount);
  s.check("placed: the fee is the site's", BigInt(o.datum.fee_bps) === FEE_BPS, o.datum.fee_bps);
  return { orderId, buyer: b };
}

async function accept(s, orderId) {
  const m = await wallet("merchant");
  // The merchant's own view, which can be a block behind the buyer's.
  await m.client.waitForStatus(orderId, "Placed", { timeoutMs: 300_000 });
  const keys = merchantKeys();
  await s.step("accept", () =>
    acceptOrder(m.client).execute({
      orderId,
      merchantPublicKey: keys.ecies.publicKeyHex,
      merchantAid: keys.aid,
      maxOrderUsdc: 100_000_000n,
    }),
  );
  const o = await m.client.waitForStatus(orderId, "Accepted", { timeoutMs: 300_000 });
  return { merchant: m, keys, order: o };
}

async function sendShop(s, orderId, buyerName, merchantPubkey) {
  const b = await wallet(buyerName);
  await b.client.waitForStatus(orderId, "Accepted", { timeoutMs: 300_000 });
  const encrypted = encryptForMerchant(SHOP_QR, merchantPubkey);
  await s.step("set-addr", () => setPaymentAddr(b.client).execute({ orderId, encrypted }));
  await b.client.waitForOrder(orderId, (o) => o.datum.encrypted_payment_addr === encrypted, {
    timeoutMs: 300_000,
    describe: "the shop's code on chain",
  });
}

async function dispute(s, orderId, buyerName) {
  const b = await wallet(buyerName);
  await b.client.waitForOrder(orderId, (o) => o.datum.encrypted_payment_addr?.length > 0, {
    timeoutMs: 300_000,
    describe: "the shop's code on chain",
  });
  await s.step("dispute", () => raiseDispute(b.client).execute({ orderId }));
  return b.client.waitForStatus(orderId, "Disputed", { timeoutMs: 300_000 });
}

async function siteSeesDispute(orderId, timeoutMs = 300_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await api(`/api/disputes/state?orderId=${orderId}`);
    } catch (e) {
      if (!/not disputed|no such order/.test(String(e?.message)) || Date.now() > until) throw e;
      await sleep(10_000);
    }
  }
}

async function gone(s, client, orderId) {
  const g = await waitGone(client, orderId, 300_000);
  s.check("the order has left the escrow", g === "gone", g);
}

/* -- the paths ---------------------------------------------------------- */

async function completedOrder(buyerName) {
  const s = scenario("completed order", buyerName);
  return within(s.rec, async () => {
    const { orderId, buyer } = await place(s, buyerName);
    const { merchant, order } = await accept(s, orderId);
    await sendShop(s, orderId, buyerName, order.datum.merchant_pubkey);
    const release = await s.step("confirm-release", async () => {
      const b = await wallet(buyerName);
      await b.client.waitForOrder(orderId, (o) => o.datum.encrypted_payment_addr?.length > 0, {
        timeoutMs: 300_000,
        describe: "the shop's code on chain",
      });
      return confirmAndRelease(b.client).execute({ orderId, merchantAddress: merchant.address });
    });
    await gone(s, buyer.client, orderId);
    const t = await txInfo(release);
    const fee = expectedFee(UNITS);
    s.check("merchant paid the amount less the fee", netCoin(t, merchant.address) === UNITS - fee, netCoin(t, merchant.address));
    s.check(`anyqr's fee is ${FEE_BPS} bps`, netCoin(t, config.fee.address) === fee, netCoin(t, config.fee.address));
    s.check("the order token is burned", burned(t, orderId));
    s.check("tagged confirm-release", tagOf(t)?.[1] === "confirm-release", tagOf(t));
    const hashes = s.rec.steps.map((x) => x.txHash);
    s.rec.buyerNetLovelace = String(await netLovelace(hashes, buyer.address));
    s.rec.merchantNetLovelace = String(await netLovelace(hashes, merchant.address));
  });
}

async function cancelled(buyerName) {
  const s = scenario("cancel before acceptance", buyerName);
  return within(s.rec, async () => {
    const { orderId, buyer } = await place(s, buyerName);
    const h = await s.step("cancel", async () => {
      const b = await wallet(buyerName);
      await b.client.waitForStatus(orderId, "Placed", { timeoutMs: 300_000 });
      return cancelUnaccepted(b.client).execute({ orderId });
    });
    await gone(s, buyer.client, orderId);
    const t = await txInfo(h);
    s.check("the buyer has the whole coin back", netCoin(t, buyer.address) === UNITS, netCoin(t, buyer.address));
    s.check("the order token is burned", burned(t, orderId));
    s.rec.buyerNetLovelace = String(await netLovelace(s.rec.steps.map((x) => x.txHash), buyer.address));
  });
}

async function ruled(buyerName) {
  const s = scenario("dispute ruled two of three", buyerName);
  return within(s.rec, async () => {
    const { orderId, buyer } = await place(s, buyerName);
    const { order } = await accept(s, orderId);
    await sendShop(s, orderId, buyerName, order.datum.merchant_pubkey);
    const disputed = await dispute(s, orderId, buyerName);
    // From here the order is locked until a ruling or the resolve deadline.
    // If the ruling fails, a later round still has to push its timeout
    // refund, so it is queued now and dropped once the ruling lands.
    s.rec.pending = {
      kind: "timeout",
      orderId,
      buyer: buyerName,
      dueAt: Number(disputed.datum.resolve_deadline),
      startedRound: ROUND,
      note: "left Disputed when the round's ruling failed",
    };
    // A resolver acts on what the site lists, and the site's view can be a
    // block behind the buyer's. Proposing before it sees the dispute is
    // refused ("this order is not disputed"), so wait for it as /admin would.
    await siteSeesDispute(orderId);
    const r1 = await wallet("resolver1");
    const r2 = await wallet("resolver2");
    const [k1, k2] = [paymentCredentialOf(r1.address).hash, paymentCredentialOf(r2.address).hash];
    // Resolver 1 builds and proposes through the site; resolver 2 co-signs
    // there; the site submits once the threshold has signed.
    const built = await resolveDispute(r1.client).prepare({
      orderId,
      toMerchant: false,
      targetAddress: buyer.address,
      signers: [k1, k2],
    });
    if (built.isErr()) throw new Error(`ruling: ${describeSdkError(built.error)}`);
    const proposed = await api("/api/disputes/propose", {
      orderId,
      txCbor: built.value.toCBOR(),
      witness: await built.value.partialSign.withWallet(),
    });
    s.check("proposed: one resolver alone is not enough", proposed.proposal?.missing?.length === 1, JSON.stringify(proposed.proposal?.missing));
    const { proposal } = await api(`/api/disputes/state?orderId=${orderId}`);
    await api("/api/disputes/cosign", {
      orderId,
      proposalId: proposal.id,
      witness: await r2.lucid.fromTx(proposal.txCbor).partialSign.withWallet(),
    });
    // A submit that failed is retried through the site, as a resolver would
    // from /admin, and the retry is recorded.
    let submitted = null;
    let resubmits = 0;
    for (let i = 0; i < 40 && !submitted; i++) {
      const st = await api(`/api/disputes/state?orderId=${orderId}`);
      submitted = st.proposal?.submittedTxHash ?? null;
      if (submitted) break;
      if (st.proposal?.submitError) {
        const why = JSON.stringify(st.proposal.submitError).slice(0, 400);
        if (resubmits >= 3) throw new Error(`the site could not submit the ruling: ${why}`);
        resubmits++;
        s.rec.retries = (s.rec.retries ?? 0) + 1;
        s.rec.retryReasons = [...(s.rec.retryReasons ?? []), `site submit: ${why.slice(0, 160)}`];
        await sleep(30_000);
        await api("/api/disputes/submit", { orderId, proposalId: proposal.id }).catch(() => null);
        continue;
      }
      await sleep(3_000);
    }
    if (!submitted) throw new Error("the site never submitted the ruling");
    s.rec.steps.push({ label: "ruling (submitted by the site)", txHash: submitted, ms: 0 });
    await gone(s, buyer.client, orderId);
    delete s.rec.pending;
    const t = await txInfo(submitted);
    const toBuyer = outsTo(t, buyer.address);
    s.check("the buyer has the whole coin back", netCoin(t, buyer.address) === UNITS);
    s.check(
      "the buyer has the order's ADA less the fee, in one output",
      toBuyer.length === 1 && BigInt(toBuyer[0].value) === BigInt(disputed.utxo.assets.lovelace) - BigInt(t.fee),
      `${toBuyer.map((o) => o.value)} of ${disputed.utxo.assets.lovelace}, fee ${t.fee}`,
    );
    s.check(
      "neither resolver paid in or took out",
      ![r1.address, r2.address].some((a) => outsTo(t, a).length || t.inputs.some((i) => i.payment_addr.bech32 === a)),
    );
    s.check("the ruling records no-evidence", tagOf(t)?.[3] === "no-evidence", tagOf(t));
    s.check("the order token is burned", burned(t, orderId));
  });
}

/* Paths that wait on a deadline: started now, finished in a later round. */

async function startRefund(buyerName) {
  const s = scenario("merchant no-show: started", buyerName);
  return within(s.rec, async () => {
    const { orderId } = await place(s, buyerName);
    const { order } = await accept(s, orderId);
    s.rec.pending = { kind: "refund", orderId, buyer: buyerName, dueAt: Number(order.datum.complete_deadline), startedRound: ROUND };
  });
}

async function startClaim(buyerName) {
  const s = scenario("buyer silent: started", buyerName);
  return within(s.rec, async () => {
    const { orderId } = await place(s, buyerName);
    const { merchant, order } = await accept(s, orderId);
    await sendShop(s, orderId, buyerName, order.datum.merchant_pubkey);
    await s.step("mark-paid", async () => {
      const m = await wallet("merchant");
      await m.client.waitForOrder(orderId, (o) => o.datum.encrypted_payment_addr?.length > 0, {
        timeoutMs: 300_000,
        describe: "the shop's code on chain",
      });
      return markPaid(m.client).execute({ orderId, disputeWindowMin: 15 });
    });
    const paid = await merchant.client.waitForStatus(orderId, "Paid", { timeoutMs: 300_000 });
    s.rec.pending = { kind: "claim", orderId, buyer: buyerName, dueAt: Number(paid.datum.dispute_deadline), startedRound: ROUND };
  });
}

async function startTimeout(buyerName) {
  const s = scenario("nobody rules: started", buyerName);
  return within(s.rec, async () => {
    const { orderId } = await place(s, buyerName);
    const { order } = await accept(s, orderId);
    await sendShop(s, orderId, buyerName, order.datum.merchant_pubkey);
    const d = await dispute(s, orderId, buyerName);
    s.rec.pending = { kind: "timeout", orderId, buyer: buyerName, dueAt: Number(d.datum.resolve_deadline), startedRound: ROUND };
  });
}

async function finish(p) {
  const names = {
    refund: "merchant no-show: buyer refunded",
    claim: "buyer silent: merchant claims",
    timeout: "nobody rules: refunded after 48 hours",
  };
  const s = scenario(names[p.kind], p.buyer);
  s.rec.orderId = p.orderId;
  s.rec.startedRound = p.startedRound;
  s.rec.waitedMinutes = Math.round((Date.now() - p.dueAt) / 60_000);
  return within(s.rec, async () => {
    const b = await wallet(p.buyer);
    const before = await b.client
      .waitForOrder(p.orderId, () => true, { timeoutMs: 120_000, describe: "the order in the escrow" })
      .catch(() => null);
    if (!before) throw new Error("the order is no longer in the escrow");
    if (p.kind === "refund") {
      const h = await s.step("refund", () => refund(b.client).execute({ orderId: p.orderId }));
      await gone(s, b.client, p.orderId);
      const t = await txInfo(h);
      s.check("the buyer has the whole coin back", netCoin(t, b.address) === UNITS, netCoin(t, b.address));
      s.check("the order token is burned", burned(t, p.orderId));
    } else if (p.kind === "claim") {
      const m = await wallet("merchant");
      const h = await s.step("complete", () => complete(m.client).execute({ orderId: p.orderId }));
      await gone(s, b.client, p.orderId);
      const t = await txInfo(h);
      const fee = expectedFee(UNITS);
      s.check("merchant paid the amount less the fee", netCoin(t, m.address) === UNITS - fee, netCoin(t, m.address));
      s.check(`anyqr's fee is ${FEE_BPS} bps`, netCoin(t, config.fee.address) === fee, netCoin(t, config.fee.address));
      s.check("the order token is burned", burned(t, p.orderId));
    } else {
      // Pushed by someone who is neither party, to show anyone may, and
      // that they keep nothing for it.
      const pusher = await wallet("admin");
      const h = await s.step("timeout-refund (pushed by a third party)", () =>
        timeoutRefund(pusher.client).execute({ orderId: p.orderId, targetAddress: b.address }),
      );
      await gone(s, b.client, p.orderId);
      const t = await txInfo(h);
      const toBuyer = outsTo(t, b.address);
      s.check("the buyer has the whole coin back", netCoin(t, b.address) === UNITS);
      s.check(
        "the buyer has the order's ADA less the fee, in one output",
        toBuyer.length === 1 && BigInt(toBuyer[0].value) === BigInt(before.utxo.assets.lovelace) - BigInt(t.fee),
      );
      s.check(
        "the pusher paid in and took out nothing",
        !outsTo(t, pusher.address).length && !t.inputs.some((i) => i.payment_addr.bech32 === pusher.address),
      );
      s.check("the order token is burned", burned(t, p.orderId));
    }
  });
}

/* -- the site ----------------------------------------------------------- */

async function siteChecks() {
  const pages = ["/", "/start", "/home", "/pay", "/scan", "/merchant", "/admin", "/stats"];
  const apis = ["/api/config", "/api/footprint", "/api/orders/list", "/api/indexer"];
  const out = { pages: {}, apis: {}, contract: null };
  for (const p of [...pages, ...apis]) {
    const t0 = Date.now();
    const r = await fetch(`${SITE}${p}`).catch(() => null);
    (pages.includes(p) ? out.pages : out.apis)[p] = { status: r?.status ?? 0, ms: Date.now() - t0 };
  }
  const fp = await api("/api/footprint");
  out.contract = {
    declared: fp.escrow.scriptHash,
    built: validatorToScriptHash(config.validator),
  };
  return out;
}

/**
 * Open orders of the test buyers that pending.json never heard of.
 *
 * A path records its follow-up only once its last wait succeeds, so one that
 * gives up after its transaction landed (round 19's mark-paid went through
 * while the Mac slept) leaves an order nothing will close. Queue each such
 * order by what the chain says it waits for, so a later round still does.
 */
async function adoptStranded(pending) {
  const waitsFor = {
    Accepted: ["refund", "completeDeadline"],
    Paid: ["claim", "disputeDeadline"],
    Disputed: ["timeout", "resolveDeadline"],
  };
  const buyers = {};
  for (const name of BUYERS)
    buyers[paymentCredentialOf(await (await withWallet(name)).wallet().address()).hash] = name;
  const startedIn = {};
  const history = join(OUT, "rounds.jsonl");
  if (existsSync(history))
    for (const line of readFileSync(history, "utf8").split("\n").filter(Boolean)) {
      const r = JSON.parse(line);
      for (const s of r.scenarios ?? []) if (s.orderId) startedIn[s.orderId] ??= r.round;
    }
  const { orders } = await api("/api/orders/list");
  const adopted = [];
  for (const o of orders) {
    const name = buyers[o.user];
    const w = waitsFor[o.status];
    if (!name || !w || pending.some((p) => p.orderId === o.orderId)) continue;
    pending.push({
      kind: w[0],
      orderId: o.orderId,
      buyer: name,
      dueAt: Number(o[w[1]]),
      startedRound: startedIn[o.orderId] ?? null,
      note: `adopted in round ${ROUND}: its path gave up with the order ${o.status}`,
    });
    adopted.push(`${w[0]} ${o.orderId}`);
  }
  if (adopted.length) writeFileSync(PENDING, JSON.stringify(pending, null, 2));
  return adopted;
}

async function boardLists(pending) {
  const want = { refund: "Accepted", claim: "Paid", timeout: "Disputed" };
  const missing = [];
  for (let i = 0; i < 20; i++) {
    const { orders } = await api("/api/orders/list");
    missing.length = 0;
    for (const p of pending) {
      const o = orders.find((x) => x.orderId === p.orderId);
      if (!o || o.status !== want[p.kind]) missing.push(`${p.kind} ${p.orderId}: ${o?.status ?? "absent"}`);
    }
    if (missing.length === 0) return { ok: true, listed: pending.length };
    await sleep(15_000);
  }
  return { ok: false, listed: pending.length - missing.length, missing };
}

/* -- the round ---------------------------------------------------------- */

const round = { round: ROUND, site: SITE, network: network(), startedAt: Date.now(), scenarios: [] };
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), `[round ${ROUND}]`, ...a);
const record = (rec) => {
  round.scenarios.push(rec);
  log(rec.ok ? "PASS" : "FAIL", rec.name, rec.buyer, rec.orderId ?? "", rec.error ?? rec.checks.filter((c) => !c.ok).map((c) => c.label).join("; "));
};

try {
  round.siteChecks = await siteChecks();
  log("site", JSON.stringify(round.siteChecks.contract));
} catch (e) {
  round.siteChecks = { error: String(e?.message ?? e) };
}

let pending = existsSync(PENDING) ? JSON.parse(readFileSync(PENDING, "utf8")) : [];
try {
  round.adopted = await adoptStranded(pending);
  if (round.adopted.length) log("adopted", round.adopted.join(", "));
} catch (e) {
  round.adopted = { error: String(e?.message ?? e) };
}
const due = pending.filter((p) => Date.now() > p.dueAt + 60_000);
for (const p of due) {
  record(await finish(p));
  pending = pending.filter((x) => x !== p);
  writeFileSync(PENDING, JSON.stringify(pending, null, 2));
}

const buyer = (i) => BUYERS[(ROUND + i) % BUYERS.length];
for (const run of [() => completedOrder(buyer(0)), () => cancelled(buyer(1)), () => ruled(buyer(2))]) {
  const rec = await run();
  record(rec);
  // Only a ruling that failed after its dispute leaves something behind.
  if (rec.pending) {
    pending.push(rec.pending);
    writeFileSync(PENDING, JSON.stringify(pending, null, 2));
  }
}
const starts = [() => startRefund(buyer(3)), () => startClaim(buyer(0))];
if (!pending.some((p) => p.kind === "timeout")) starts.push(() => startTimeout(buyer(1)));
for (const run of starts) {
  const rec = await run();
  record(rec);
  if (rec.pending) {
    pending.push(rec.pending);
    writeFileSync(PENDING, JSON.stringify(pending, null, 2));
  }
}

try {
  round.board = await boardLists(pending);
  log("board", JSON.stringify(round.board));
} catch (e) {
  round.board = { ok: false, error: String(e?.message ?? e) };
}

round.endedAt = Date.now();
round.wallets = wallets;
round.pendingAfter = pending.length;
appendFileSync(join(OUT, "rounds.jsonl"), JSON.stringify(round) + "\n");
const failed = round.scenarios.filter((s) => !s.ok).length;
log(`${round.scenarios.length - failed} of ${round.scenarios.length} paths passed, ${pending.length} waiting, ${Math.round((round.endedAt - round.startedAt) / 60_000)} min`);
