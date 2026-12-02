// Preprod: nobody accepts their own order.
//
//   user  placeOrder         -> a one-minute accept window
//   user  acceptOrder        -> REFUSED: the merchant key is the buyer's
//   user  cancelUnaccepted   -> after the window, the funds come back
//
// The escrow refuses a merchant equal to the order's user (b5e67f7). One
// wallet trading with itself moves nothing and exists only to be counted,
// and adoption is counted from these transactions.
import { randomBytes } from "node:crypto";
import {
  acceptOrder,
  aidFromKey,
  cancelUnaccepted,
  createClient,
  generateEciesKeys,
  placeOrder,
  settlementFromEnv,
} from "@qrpay/sdk";
import { ed25519 } from "@noble/curves/ed25519.js";
import { paymentCredentialOf } from "@lucid-evolution/lucid";
import { withFreshWallet, scanTx, network, describeSdkError, escrowValidatorFromEnv } from "./lib.mjs";

const POLICY = process.env.TUSDC_POLICY_ID;
const NAME = process.env.TUSDC_ASSET_NAME;
const validator = await escrowValidatorFromEnv(new URL("../escrow/plutus.json", import.meta.url).pathname);

let pass = 0, fail = 0;
const check = (n, ok, extra = "") =>
  ok ? (pass++, console.log(`  PASS  ${n}`)) : (fail++, console.log(`  FAIL  ${n} ${extra}`));

const admin = await withFreshWallet("admin");
const adminAddr = await admin.wallet().address();
const adminPkh = paymentCredentialOf(adminAddr).hash;
const cfg = (lucid) => ({
  lucid,
  validator,
  usdc: { policyId: POLICY, assetName: NAME },
  adminPkh,
  resolvers: settlementFromEnv(process.env, network(), adminPkh).resolvers,
  fee: { bps: Number(process.env.PROTOCOL_FEE_BPS ?? 0), address: adminAddr },
});

const orderId = randomBytes(8).toString("hex");
console.log(`\n=== self-accept on ${network()}, orderId = ${orderId} ===\n`);

const user = createClient(cfg(await withFreshWallet("user")));
const placed = await placeOrder(user).execute({
  orderId,
  usdcAmount: 2_000n,
  fiatAmount: 1_00n,
  fiatCurrency: "INR",
  acceptWindowMin: 1,
  completeWindowMin: 30,
});
if (placed.isErr()) throw new Error(`place failed: ${describeSdkError(placed.error)}`);
console.log(`[place] ${placed.value.txHash}\n      ${scanTx(placed.value.txHash)}`);
await user.waitForStatus(orderId, "Placed");

const own = await acceptOrder(createClient(cfg(await withFreshWallet("user")))).prepare({
  orderId,
  merchantPublicKey: generateEciesKeys().publicKeyHex,
  merchantAid: aidFromKey(ed25519.getPublicKey(ed25519.utils.randomSecretKey())),
  maxOrderUsdc: 100_000_000n,
});
check("the buyer cannot accept their own order", own.isErr(), own.isOk() ? "it built" : "");
if (own.isErr()) console.log(`      refused: ${describeSdkError(own.error).slice(0, 160)}`);

// The window is one minute; the validator reads the transaction's lower
// bound, which the SDK sets a little in the past, so give it room.
console.log("\n  waiting out the accept window…");
await new Promise((r) => setTimeout(r, 5 * 60_000));
let cancelled = null;
for (let attempt = 0; attempt < 6 && !cancelled; attempt++) {
  const r = await cancelUnaccepted(createClient(cfg(await withFreshWallet("user")))).execute({ orderId });
  if (r.isOk()) cancelled = r.value.txHash;
  else await new Promise((s) => setTimeout(s, 30_000));
}
check("the buyer takes the unaccepted order back", !!cancelled);
if (cancelled) console.log(`[cancel] ${cancelled}\n      ${scanTx(cancelled)}`);

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
