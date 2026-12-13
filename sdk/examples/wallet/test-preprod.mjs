// Pays one QR code on Preprod through pay-a-qr.mjs, as a wallet would: the
// buyer is a CIP-30 wallet, and a stand-in merchant accepts the order, opens
// the shop's code and "pays" it, so the whole order runs on the real escrow.
//
//   BUYER_SEED_FILE=… MERCHANT_SEED_FILE=… node test-preprod.mjs
//
// Optional: BLOCKFROST_URL and BLOCKFROST_PROJECT_ID for a Blockfrost-style
// provider (Koios answers when it fails); Koios alone without them.
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { Koios, Lucid } from "@lucid-evolution/lucid";
import {
  DEPLOYMENTS,
  acceptOrder,
  aidFromKey,
  anyqrClient,
  chainProvider,
  decryptAsMerchant,
  explorerTxUrl,
  generateEciesKeys,
  koiosUrl,
} from "@qrpay/sdk";
import { cip30TestWallet } from "./cip30-test-wallet.mjs";
import { payQr } from "./pay-a-qr.mjs";

const network = "Preprod";
const deployment = DEPLOYMENTS[network];
const provider = process.env.BLOCKFROST_PROJECT_ID
  ? chainProvider(network, process.env.BLOCKFROST_URL, process.env.BLOCKFROST_PROJECT_ID, () => {})
  : new Koios(koiosUrl(network));
const seed = (file) => readFileSync(file, "utf8").trim();
const QR = "upi://pay?pa=democafe@anyqr&pn=Demo%20Cafe&am=10.00&cu=INR";

let failed = 0;
const check = (what, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${what}${ok || !detail ? "" : `  (${detail})`}`);
};
const time = () => new Date().toISOString().slice(11, 19);

/* -- the buyer: a CIP-30 wallet, connected the way a dApp connects Lace ---- */
const buyerWallet = cip30TestWallet({
  name: "test buyer",
  seed: seed(process.env.BUYER_SEED_FILE),
  provider,
  network,
});
const lucid = await Lucid(provider, network);
lucid.selectWallet.fromAPI(await buyerWallet.enable());

/* -- the merchant stand-in: their own CIP-30 wallet and keys --------------- */
const merchantLucid = await Lucid(provider, network);
merchantLucid.selectWallet.fromAPI(
  await cip30TestWallet({
    name: "test merchant",
    seed: seed(process.env.MERCHANT_SEED_FILE),
    provider,
    network,
  }).enable(),
);
const merchant = anyqrClient(merchantLucid);
const merchantAddress = await merchantLucid.wallet().address();
const ecies = generateEciesKeys();
const signing = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" });
const merchantAid = aidFromKey(new Uint8Array(signing.subarray(signing.length - 32)));

const coin = deployment.stablecoins[0];
const unit = coin.policyId + coin.assetName;
const balance = async (address) =>
  (await lucid.utxosAt(address)).reduce((sum, u) => sum + (u.assets[unit] ?? 0n), 0n);
const before = { merchant: await balance(merchantAddress), fee: await balance(deployment.fee.address) };

/* -- the merchant's side, running alongside the buyer's -------------------- */
let placedId;
const placedOrder = new Promise((resolve) => (placedId = resolve));
let paidShop;
const shopPaid = new Promise((resolve) => (paidShop = resolve));
let opened = null;

const merchantSide = (async () => {
  const orderId = await placedOrder;
  await merchant.waitForStatus(orderId, "Placed", { timeoutMs: 300_000, intervalMs: 5_000 });
  console.log(`${time()} merchant  sees order ${orderId} at the escrow`);
  for (let attempt = 0; ; attempt++) {
    const r = await acceptOrder(anyqrClient(merchantLucid)).execute({
      orderId,
      merchantPublicKey: ecies.publicKeyHex,
      merchantAid,
      maxOrderUsdc: 100_000_000n,
    });
    if (r.isOk()) {
      console.log(`${time()} merchant  accepted   ${explorerTxUrl(network, r.value.txHash)}`);
      break;
    }
    if (attempt > 0) throw r.error;
    await new Promise((ok) => setTimeout(ok, 40_000));
  }
  const withCode = await merchant.waitForOrder(orderId, (o) => !!o.datum.encrypted_payment_addr, {
    timeoutMs: 600_000,
    intervalMs: 5_000,
    describe: "the shop's code",
  });
  opened = decryptAsMerchant(withCode.datum.encrypted_payment_addr, ecies.secretKeyHex);
  console.log(`${time()} merchant  opened the shop's code and pays the shop from their bank app`);
  paidShop();
})();

/* -- the buyer's side: the integration under test --------------------------- */
const { rates } = await (await fetch("https://anyqr.cash/api/rates")).json();
console.log(`${time()} buyer     pays ${QR}`);
console.log(`${time()} buyer     at ₹${rates.INR} per dollar, escrow ${deployment.scriptAddress}\n`);

const result = await payQr({
  lucid,
  network,
  qrText: QR,
  localPerUsd: rates.INR,
  shopPaid: () => shopPaid,
  onUpdate: (u) => {
    if (u.step === "priced")
      console.log(`${time()} buyer     priced: ${u.price.usdcUnits} units of ${coin.symbol} (${Number(u.price.usdcUnits) / 1e6})`);
    else if (u.txHash) console.log(`${time()} buyer     ${u.step.padEnd(10)} ${explorerTxUrl(network, u.txHash)}`);
    else console.log(`${time()} buyer     ${u.step}`);
    if (u.step === "placed") placedId(u.orderId);
  },
});
await merchantSide;

/* -- what landed ----------------------------------------------------------- */
console.log();
let gone = false;
for (let i = 0; i < 40 && !gone; i++) {
  gone = (await merchant.findOrderById(result.orderId)).isErr();
  if (!gone) await new Promise((ok) => setTimeout(ok, 5_000));
}
let after = before;
for (let i = 0; i < 40; i++) {
  after = { merchant: await balance(merchantAddress), fee: await balance(deployment.fee.address) };
  if (after.merchant !== before.merchant) break;
  await new Promise((ok) => setTimeout(ok, 5_000));
}
const amount = result.price.usdcUnits;
const fee = (amount * BigInt(deployment.fee.bps)) / 10_000n;
check("the order was paid, not cancelled", result.outcome === "paid", result.outcome);
check("the merchant opened exactly the shop's code", opened === QR, String(opened));
check("the order has left the escrow", gone);
check(
  `the merchant received the order less the fee (${amount - fee})`,
  after.merchant - before.merchant === amount - fee,
  `got ${after.merchant - before.merchant}`,
);
check(
  `the fee address received ${deployment.fee.bps} bps (${fee})`,
  after.fee - before.fee === fee,
  `got ${after.fee - before.fee}`,
);
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
