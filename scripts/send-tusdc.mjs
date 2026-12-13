// Send the settlement stablecoin between demo wallets, or to any address.
// Usage: node send-tusdc.mjs <address> <amount> [fromWallet]
//        fromWallet defaults to "user"; "merchant" and "admin" also exist.
import { withWallet, scanTx } from "./lib.mjs";

const addr = process.argv[2];
const amountStr = process.argv[3];
const from = process.argv[4] ?? "user";
if (!addr || !amountStr) {
  console.error("usage: node send-tusdc.mjs <address> <amount> [fromWallet]");
  process.exit(1);
}

const POLICY = process.env.TUSDC_POLICY_ID;
const NAME = process.env.TUSDC_ASSET_NAME;
if (!POLICY || !NAME) throw new Error("TUSDC_POLICY_ID/TUSDC_ASSET_NAME not set");
const unit = POLICY + NAME;

const units = BigInt(Math.round(Number(amountStr) * 1_000_000));

const lucid = await withWallet(from);
const tx = await lucid.newTx().pay.ToAddress(addr, { [unit]: units }).complete();
const signed = await tx.sign.withWallet().complete();
const hash = await signed.submit();
console.log(`sent ${amountStr} tUSDM from ${from} to ${addr}`);
console.log(`tx: ${hash}`);
console.log(`scan: ${scanTx(hash)}`);
