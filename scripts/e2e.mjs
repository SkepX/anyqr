// End-to-end lifecycle on Cardano Preprod — the happy path, as it now runs.
//
//   user      placeOrder         locks the stablecoin + the agreed fee
//   merchant  acceptOrder        publishes their AID, ECIES key and ceiling
//   user      setPaymentAddr     pushes the shop's QR, encrypted to them
//   user      confirmAndRelease  confirms the cash AND pays the merchant
//
// Three user transactions and one merchant transaction. There is no fourth
// transaction and no relayer: `ConfirmAndRelease` merged the release into
// the user's own confirmation.
//
// This asserts outcomes, not just the absence of an exception. Balances
// before and after, the fee landing where the datum said it would, the
// merchant actually decrypting the address, and the CIP-20 tag on every
// transaction we sent.
import { randomBytes } from "node:crypto";
import {
  acceptOrder,
  confirmAndRelease,
  createClient,
  decryptAsMerchant,
  encryptForMerchant,
  generateEciesKeys,
  aidFromKey,
  isAnyqrMessage,
  orderIdOfMessage,
  placeOrder,
  setPaymentAddr,
  stepOfMessage,
  MESSAGE_LABEL,
  TAG,
} from "@qrpay/sdk";
import { loadBlueprint, pickValidator } from "@qrpay/sdk/blueprint";
import { ed25519 } from "@noble/curves/ed25519.js";
import { paymentCredentialOf, credentialToAddress } from "@lucid-evolution/lucid";
import { bfApi, withWallet, withFreshWallet, scanTx, network, describeSdkError, waitGone, escrowValidatorFromEnv, escrowRefFromEnv } from "./lib.mjs";

const POLICY = process.env.TUSDC_POLICY_ID;
const NAME = process.env.TUSDC_ASSET_NAME;
const KEY = process.env.BLOCKFROST_PROJECT_ID;
if (!POLICY || !NAME) throw new Error("TUSDC_POLICY_ID/TUSDC_ASSET_NAME not set");
const unit = POLICY + NAME;

/** Order size and fee, small enough to run repeatedly on a test float. */
const USDC_UNITS = BigInt(process.env.E2E_UNITS ?? 4_000); // 0.004 tUSDM
const FEE_BPS = 250; // 2.5%
const SHOP_ADDRESS = "chaipoint@okaxis";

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

let pass = 0;
let fail = 0;
const check = (name, ok, extra = "") =>
  ok
    ? (pass++, console.log(`  PASS  ${name}`))
    : (fail++, console.log(`  FAIL  ${name} ${extra}`));

const bf = async (path) => {
  for (let i = 0; i < 20; i++) {
    const r = await fetch(
      `${bfApi()}${path}`,
      { headers: { project_id: KEY } },
    );
    if (r.ok) return r.json();
    await new Promise((s) => setTimeout(s, 4_000));
  }
  return null;
};

/** The stablecoin balance at an address. */
async function balanceOf(lucid, address) {
  const utxos = await lucid.utxosAt(address);
  return utxos.reduce((sum, u) => sum + (u.assets[unit] ?? 0n), 0n);
}

/** Assert a transaction we sent carries our CIP-20 tag and the right step. */
async function checkTag(label, txHash, expectedStep, orderId) {
  const rows = await bf(`/txs/${txHash}/metadata`);
  const meta = {};
  for (const row of rows ?? []) meta[String(row.label)] = row.json_metadata;
  const msg = meta[String(MESSAGE_LABEL)];
  check(`${label}: carries the ${TAG} tag at label ${MESSAGE_LABEL}`, isAnyqrMessage(msg));
  check(`${label}: tag says step "${expectedStep}"`, stepOfMessage(msg) === expectedStep, `got ${stepOfMessage(msg)}`);
  check(`${label}: tag names the order`, orderIdOfMessage(msg) === orderId, `got ${orderIdOfMessage(msg)}`);
}

const adminLucid = await withWallet("admin");
const adminAddr = await adminLucid.wallet().address();
const adminPkh = paymentCredentialOf(adminAddr).hash;

// The fee is paid to the admin address in this test. In production it is
// its own wallet — and an own wallet under the Standard, so its fees never
// count toward adoption.
//
// The FULL address, not a key hash: a fee paid to an enterprise address
// derived from the hash passes validation and then does not appear in the
// holder's wallet. This test caught exactly that.
const feeAddr = adminAddr;

const cfg = (lucid) => ({
  lucid,
  validator,
  usdc: { policyId: POLICY, assetName: NAME },
  adminPkh,
  ...(escrowRef ? { escrowRef } : {}),
  fee: { bps: FEE_BPS, address: feeAddr },
});


/**
 * Wait until an order has genuinely left the escrow.
 *
 * Not a fixed sleep. Blockfrost indexes a block when it indexes it, and a
 * sleep long enough to be reliable is long enough to make the suite
 * tedious — while a short one reports a working release as a failure, which
 * is what happened before this existed.
 */

const orderId = randomBytes(8).toString("hex");
console.log(`\n=== happy path on ${network()}, orderId = ${orderId} ===\n`);

/**
 * Run a step, rebuilding once if the node rejects it for spending coins
 * that are already gone.
 *
 * This is not flakiness to paper over, it is the condition the app lives
 * with. A wallet's coin set comes from a provider's index, and the change
 * from the step before can take a block to appear there — so a handle taken
 * immediately afterwards lists inputs that step already spent, and the node
 * rejects the transaction. The app's answer is `isStaleUtxoError` -> wait a
 * block -> rebuild, and a lifecycle test that did not do the same would
 * fail on timing rather than on behaviour.
 *
 * `build` is a thunk, not a promise, so the retry genuinely rebuilds
 * against a fresh view instead of re-awaiting a transaction already built
 * on the stale one.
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
    const stale = /TxSubmitError|BadInputsUTxO|already been included|All inputs are spent/i.test(msg);
    if (!stale || attempt === 1)
      throw new Error(`${label} failed: ${msg}`);
    console.log(`[${label}] rejected on a stale coin set — waiting a block and rebuilding`);
    await new Promise((r2) => setTimeout(r2, 45_000));
  }
}

/* -- the merchant's keys, as their desk would hold them ----------------- */
const merchantEcies = generateEciesKeys();
const merchantAid = aidFromKey(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));
console.log(`merchant aid   ${merchantAid}`);
console.log(`merchant ecies ${merchantEcies.publicKeyHex.slice(0, 32)}…\n`);

/* -- 1. user places ----------------------------------------------------- */
const userLucid = await withFreshWallet("user");
const userClient = createClient(cfg(userLucid));
const userAddr = await userLucid.wallet().address();
console.log("script address:", userClient.scriptAddress);

const merchantLucidPre = await withWallet("merchant");
const merchantAddr = await merchantLucidPre.wallet().address();

const before = {
  user: await balanceOf(userLucid, userAddr),
  merchant: await balanceOf(merchantLucidPre, merchantAddr),
  fee: await balanceOf(adminLucid, feeAddr),
};
console.log(
  `balances before  user ${before.user}  merchant ${before.merchant}  fee ${before.fee}\n`,
);
if (before.user < USDC_UNITS)
  throw new Error(`user holds ${before.user} units, needs ${USDC_UNITS}`);

const placeTx = await step("1 user placeOrder", async () =>
  placeOrder(createClient(cfg(await withFreshWallet("user")))).execute({
    orderId,
    usdcAmount: USDC_UNITS,
    fiatAmount: 100_00n,
    fiatCurrency: "INR",
    acceptWindowMin: 20,
    completeWindowMin: 60,
  }),
);
const placed = await userClient.waitForStatus(orderId, "Placed");
check("placed: escrow holds the order", placed.datum.usdc_amount === USDC_UNITS, String(placed.datum.usdc_amount));
check("placed: fee agreed at placement", Number(placed.datum.fee_bps) === FEE_BPS, String(placed.datum.fee_bps));
check(
  "placed: fee address fixed at placement",
  placed.datum.fee_addr === paymentCredentialOf(feeAddr).hash,
);
check("placed: no merchant yet", placed.datum.merchant === null);
check("placed: no aid yet", placed.datum.merchant_aid === null);
await checkTag("placed", placeTx.txHash, "place", orderId);
console.log();

/* -- 2. merchant accepts ------------------------------------------------ */
const merchantLucid = await withFreshWallet("merchant");
const merchantClient = createClient(cfg(merchantLucid));
const acceptTx = await step("2 merchant acceptOrder", async () =>
  acceptOrder(createClient(cfg(await withFreshWallet("merchant")))).execute({
    orderId,
    merchantPublicKey: merchantEcies.publicKeyHex,
    merchantAid,
    maxOrderUsdc: 100_000_000n,
  }),
);
const accepted = await merchantClient.waitForStatus(orderId, "Accepted");
const merchantPkh = paymentCredentialOf(merchantAddr).hash;
check("accepted: datum names the merchant", accepted.datum.merchant === merchantPkh);
check(
  "accepted: datum carries the merchant's AID",
  Buffer.from(accepted.datum.merchant_aid, "hex").toString("ascii") === merchantAid,
);
check(
  "accepted: datum carries the ECIES key",
  accepted.datum.merchant_pubkey === merchantEcies.publicKeyHex,
);
check(
  "accepted: ceiling recorded and above the order",
  BigInt(accepted.datum.max_order_usdc) >= USDC_UNITS,
);
await checkTag("accepted", acceptTx.txHash, "accept", orderId);
console.log();

/* -- 3. user pushes the shop's address, encrypted ----------------------- */
const encrypted = encryptForMerchant(SHOP_ADDRESS, accepted.datum.merchant_pubkey);
const addrTx = await step("3 user setPaymentAddr", async () =>
  setPaymentAddr(createClient(cfg(await withFreshWallet("user")))).execute({
    orderId,
    encrypted,
  }),
);
// NOT waitForStatus: this transition is Accepted -> Accepted, so waiting
// on the status returns the provider's pre-transaction view and the test
// would read the old, empty datum.
const withAddr = await userClient.waitForOrder(
  orderId,
  (o) => o.datum.encrypted_payment_addr === encrypted,
  { describe: "the encrypted address on chain" },
);
check(
  "address: ciphertext is on chain",
  withAddr.datum.encrypted_payment_addr === encrypted,
);
check(
  "address: the plaintext is NOT on chain",
  !withAddr.datum.encrypted_payment_addr.includes(
    Buffer.from(SHOP_ADDRESS, "utf8").toString("hex"),
  ),
);
check(
  "address: the merchant decrypts it to the shop's QR",
  decryptAsMerchant(withAddr.datum.encrypted_payment_addr, merchantEcies.secretKeyHex) ===
    SHOP_ADDRESS,
);
let otherFailed = false;
try {
  decryptAsMerchant(
    withAddr.datum.encrypted_payment_addr,
    generateEciesKeys().secretKeyHex,
  );
} catch {
  otherFailed = true;
}
check("address: nobody else can decrypt it", otherFailed);
await checkTag("address", addrTx.txHash, "set-addr", orderId);
console.log();

/* -- 4. user confirms, and the escrow pays out in the same tx ----------- */
const releaseTx = await step("4 user confirmAndRelease", async () =>
  confirmAndRelease(createClient(cfg(await withFreshWallet("user")))).execute({
    orderId,
    merchantAddress: merchantAddr,
  }),
);
await checkTag("release", releaseTx.txHash, "confirm-release", orderId);
const gone = await waitGone(userClient, orderId);
check(
  "release: the order has left the escrow",
  gone === "gone",
  gone === "unknown" ? "(the provider never answered -- this is not a verdict)" : "(still in the escrow)",
);

const after = {
  merchant: await balanceOf(await withWallet("merchant"), merchantAddr),
  fee: await balanceOf(await withWallet("admin"), feeAddr),
};
const expectedFee = (USDC_UNITS * BigInt(FEE_BPS)) / 10_000n;
const expectedMerchant = USDC_UNITS - expectedFee;
console.log(
  `\nbalances after   merchant ${after.merchant} (+${after.merchant - before.merchant})  fee ${after.fee} (+${after.fee - before.fee})`,
);
check(
  `release: merchant received ${expectedMerchant} units`,
  after.merchant - before.merchant === expectedMerchant,
  `got +${after.merchant - before.merchant}`,
);
check(
  `release: fee address received ${expectedFee} units`,
  after.fee - before.fee === expectedFee,
  `got +${after.fee - before.fee}`,
);
check(
  "release: the split sums to what was escrowed",
  after.merchant - before.merchant + (after.fee - before.fee) === USDC_UNITS,
);

// The fee must land at the address we configured, visible to its wallet —
// not at an enterprise address sharing its key hash, which validates and
// then never shows up in a balance.
const relUtxos = await bf(`/txs/${releaseTx.txHash}/utxos`);
const feeOut = (relUtxos?.outputs ?? []).find((o) =>
  (o.amount ?? []).some((a) => a.unit === unit && a.quantity === String(expectedFee)),
);
check(
  "release: the fee output is the configured address verbatim",
  feeOut?.address === feeAddr,
  `paid to ${feeOut?.address?.slice(0, 24)}… wanted ${feeAddr.slice(0, 24)}…`,
);

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
