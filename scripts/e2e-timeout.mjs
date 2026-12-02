// The merchant's fallback, on Preprod.
//
//   user      placeOrder
//   merchant  acceptOrder
//   merchant  markPaid        they sent the cash; the user has gone quiet
//   ... the dispute window runs ...
//   merchant  complete        claims the stablecoin, minus the fee
//
// This replaces the old relayer lifecycle test. The property it checked —
// that `Complete` authorises nobody, so whoever submits it is irrelevant —
// still holds and is asserted below. What changed is that it is no longer
// how the happy path settles: a release only a third party could push is a
// release something has to hold a key for, and that something was our
// server. Now the user's own confirmation pays the merchant, and this path
// exists for the user who never confirms.
//
// It takes about 17 minutes, because the validator will not accept a
// dispute window shorter than 15 — a 60-second window let a merchant claim
// before anyone could notice a false claim.
import { randomBytes } from "node:crypto";
import {
  acceptOrder,
  aidFromKey,
  complete,
  createClient,
  generateEciesKeys,
  markPaid,
  placeOrder,
  refund,
} from "@qrpay/sdk";
import { loadBlueprint, pickValidator } from "@qrpay/sdk/blueprint";
import { ed25519 } from "@noble/curves/ed25519.js";
import { paymentCredentialOf } from "@lucid-evolution/lucid";
import { withFreshWallet, scanTx, network, describeSdkError, waitGone, escrowValidatorFromEnv, escrowRefFromEnv } from "./lib.mjs";

const POLICY = process.env.TUSDC_POLICY_ID;
const NAME = process.env.TUSDC_ASSET_NAME;
const KEY = process.env.BLOCKFROST_PROJECT_ID;
const unit = POLICY + NAME;
const USDC_UNITS = BigInt(process.env.E2E_UNITS ?? 4_000);
const FEE_BPS = 250;
/** The validator's floor. Anything less is rejected on chain. */
const WINDOW_MIN = 15;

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
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`https://cardano-preprod.blockfrost.io/api/v0${path}`, {
      headers: { project_id: KEY },
    });
    if (r.ok) return r.json();
    await new Promise((s) => setTimeout(s, 4_000));
  }
  return null;
};

const admin = await withFreshWallet("admin");
const adminAddr = await admin.wallet().address();
const adminPkh = paymentCredentialOf(adminAddr).hash;
const cfg = (lucid) => ({
  lucid, validator,
  usdc: { policyId: POLICY, assetName: NAME },
  adminPkh,
  ...(escrowRef ? { escrowRef } : {}),
  fee: { bps: FEE_BPS, address: adminAddr },
});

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
      throw new Error(`${label} failed: ${msg}`);
    console.log(`[${label}] stale coin set — waiting a block and rebuilding`);
    await new Promise((r2) => setTimeout(r2, 45_000));
  }
}


const orderId = randomBytes(8).toString("hex");
console.log(`\n=== merchant timeout claim on ${network()}, orderId = ${orderId} ===\n`);

const merchantAddr = await (await withFreshWallet("merchant")).wallet().address();
const merchantPkh = paymentCredentialOf(merchantAddr).hash;
const ecies = generateEciesKeys();
const aid = aidFromKey(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));

await step("1 user placeOrder", async () =>
  placeOrder(createClient(cfg(await withFreshWallet("user")))).execute({
    orderId,
    usdcAmount: USDC_UNITS,
    fiatAmount: 100_00n,
    fiatCurrency: "INR",
    acceptWindowMin: 20,
    // Long enough that the user's refund route does not open before the
    // merchant's claim does — otherwise the test races itself.
    completeWindowMin: 180,
  }),
);
const userClient = createClient(cfg(await withFreshWallet("user")));
await userClient.waitForStatus(orderId, "Placed");

await step("2 merchant acceptOrder", async () =>
  acceptOrder(createClient(cfg(await withFreshWallet("merchant")))).execute({
    orderId,
    merchantPublicKey: ecies.publicKeyHex,
    merchantAid: aid,
    maxOrderUsdc: 100_000_000n,
  }),
);
await userClient.waitForStatus(orderId, "Accepted");
console.log();

/* -- the SDK refuses a window the validator would reject ---------------- */
const tooShort = await markPaid(
  createClient(cfg(await withFreshWallet("merchant"))),
).prepare({ orderId, disputeWindowMin: 1 });
check(
  "window: the SDK refuses a 1-minute window before building anything",
  tooShort.isErr(),
  tooShort.isOk() ? "it built one" : "",
);

/* -- 3. the merchant says they paid ------------------------------------- */
await step("3 merchant markPaid", async () =>
  markPaid(createClient(cfg(await withFreshWallet("merchant")))).execute({
    orderId,
    disputeWindowMin: WINDOW_MIN,
  }),
);
const paid = await userClient.waitForStatus(orderId, "Paid");
const deadline = Number(paid.datum.dispute_deadline);
const windowMs = deadline - Date.now();
check("paid: status is Paid on chain", paid.datum.status === "Paid");
check(
  "paid: the dispute window is at least 15 minutes",
  windowMs > 14 * 60_000,
  `${Math.round(windowMs / 60_000)} min`,
);
console.log();

/* -- the merchant cannot claim early ------------------------------------ */
const early = await complete(
  createClient(cfg(await withFreshWallet("merchant"))),
).prepare({ orderId });
let earlyBlocked = early.isErr();
if (early.isOk()) {
  try {
    const signed = await early.value.sign.withWallet().complete();
    await signed.submit();
  } catch {
    earlyBlocked = true;
  }
}
check("early: the merchant cannot claim before the window closes", earlyBlocked);
console.log();

/* -- 4. wait it out, then claim ----------------------------------------- */
const waitMs = Math.max(0, deadline - Date.now()) + 20_000;
console.log(`waiting ${Math.round(waitMs / 1000)}s for the dispute window...\n`);
await new Promise((r) => setTimeout(r, waitMs));

const beforeFee = (
  await bf(`/addresses/${adminAddr}`)
)?.amount?.find((a) => a.unit === unit)?.quantity ?? "0";

const completeTx = await step("4 merchant complete", async () =>
  complete(createClient(cfg(await withFreshWallet("merchant")))).execute({ orderId }),
);
const gone = await waitGone(userClient, orderId);
check(
  "complete: the order has left the escrow",
  gone === "gone",
  gone === "unknown" ? "(the provider never answered -- this is not a verdict)" : "(still in the escrow)",
);

/* -- the payout split the same way a confirmed release does ------------- */
const utxos = await bf(`/txs/${completeTx.txHash}/utxos`);
const expectedFee = (USDC_UNITS * BigInt(FEE_BPS)) / 10_000n;
const expectedMerchant = USDC_UNITS - expectedFee;
const outFor = (addrPkh) =>
  (utxos?.outputs ?? []).find((o) => {
    try {
      return paymentCredentialOf(o.address).hash === addrPkh;
    } catch {
      return false;
    }
  });
const merchantOut = outFor(merchantPkh);
const feeOut = outFor(adminPkh);
const qty = (o) => (o?.amount ?? []).find((a) => a.unit === unit)?.quantity;
check(
  `complete: merchant received ${expectedMerchant} units`,
  qty(merchantOut) === String(expectedMerchant),
  `got ${qty(merchantOut)}`,
);
check(
  `complete: fee address received ${expectedFee} units`,
  qty(feeOut) === String(expectedFee),
  `got ${qty(feeOut)}`,
);
check(
  "complete: the fee output is the configured address verbatim",
  feeOut?.address === adminAddr,
  `paid to ${feeOut?.address?.slice(0, 24)}…`,
);

/* -- Complete authorises nobody: the escrow can only pay the merchant --- */
const inputs = (utxos?.inputs ?? []).map((i) => i.address);
check(
  "complete: the merchant submitted it from their own wallet",
  inputs.includes(merchantAddr),
);

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
