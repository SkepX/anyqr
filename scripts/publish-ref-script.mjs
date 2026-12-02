// Publish the escrow validator as a reference script, once.
//
// WHY. Every transaction that touches the escrow currently carries the
// full compiled validator inside it: 5,804 bytes, at 44 lovelace a byte,
// which is 0.2554 ADA. Four transactions touch the escrow in a completed
// order, so an order pays that toll four times — about 1.02 ADA to
// re-transmit a program that could sit on chain once.
//
// Measured on Preprod, a completed order cost 1.9446 ADA. The proposal
// models ~1,300 ADA across ~1,400 orders, and the decision-panel response
// says "a completed order pays about 0.95 ADA". This is what closes that
// gap: the script is published once and referenced thereafter.
//
// WHAT IT COSTS. The reference UTxO holds the script, so it owes min-ADA
// proportional to its size — roughly 25-30 ADA for 5.8 KB. That ADA stays
// locked while the UTxO exists, and is recoverable only by spending it,
// which would break every builder pointing at it. Treat it as a deposit,
// not a fee.
//
// WHERE IT GOES. An address with NO spending key that anyone holds would
// lock the deposit forever, and a script address would make it spendable
// by whatever that script allows. It goes to the publisher's own wallet
// address: the UTxO is never spent by the transactions that read it, so
// it persists, and the deposit stays recoverable by the publisher alone.
//
// IDEMPOTENT. Re-running finds the existing reference and refuses rather
// than publishing a second one. Two references for one script is not
// wrong on chain, it just wastes another deposit.
import { escrowValidatorFromEnv, withFreshWallet, scanTx, network, describeSdkError } from "./lib.mjs";
import { validatorToScriptHash } from "@lucid-evolution/lucid";

const bpPath = new URL("../escrow/plutus.json", import.meta.url).pathname;
const validator = await escrowValidatorFromEnv(bpPath);
const hash = validatorToScriptHash(validator);
const bytes = validator.script.length / 2;

const lucid = await withFreshWallet("admin");
const addr = await lucid.wallet().address();

console.log(`\n=== publishing the escrow reference script on ${network()} ===\n`);
console.log(`  script hash   ${hash}`);
console.log(`  script size   ${bytes} bytes`);
console.log(`  inline cost   ${((bytes * 44) / 1e6).toFixed(4)} ADA per transaction that carries it`);
console.log(`  holder        ${addr.slice(0, 24)}…\n`);

// Already published? Look for a UTxO at this address carrying this script.
const existing = (await lucid.utxosAt(addr)).find(
  (u) => u.scriptRef && validatorToScriptHash(u.scriptRef) === hash,
);
if (existing) {
  console.log(`already published:\n  ${existing.txHash}#${existing.outputIndex}\n`);
  console.log(`Set it in the environment and the builders will reference it:\n`);
  console.log(`  ESCROW_REF_TX=${existing.txHash}`);
  console.log(`  ESCROW_REF_IX=${existing.outputIndex}\n`);
  process.exit(0);
}

try {
  const tx = await lucid
    .newTx()
    // Lucid computes the min-ADA this output owes for the script it
    // carries; passing a guess would either fail or overpay.
    .pay.ToAddressWithData(addr, { kind: "inline", value: "d87980" }, {}, validator)
    .complete();
  const signed = await tx.sign.withWallet().complete();
  const txHash = await signed.submit();
  console.log(`[published] ${txHash}`);
  console.log(`      ${scanTx(txHash)}\n`);
  console.log(`Set these and every escrow transaction stops carrying the script:\n`);
  console.log(`  ESCROW_REF_TX=${txHash}`);
  console.log(`  ESCROW_REF_IX=0\n`);
} catch (e) {
  console.error("FAILED:", describeSdkError(e));
  process.exit(1);
}
