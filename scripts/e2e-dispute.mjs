// Dispute and arbitration on Preprod.
//
//   user      placeOrder
//   merchant  acceptOrder
//   user      raiseDispute      -> Disputed, frozen for both sides
//   resolvers resolveDispute    -> pays one side in full, no fee taken,
//                                 signed by a threshold of resolvers
//
// The assertions that matter are the refusals: once frozen, neither party
// can move the escrow, and one resolver alone cannot end it.
//
// Set RESOLVER_PKHS to the .wallets/resolver{1,2,3} keys (and
// RESOLVER_THRESHOLD=2) to run the real 2-of-3; unset, the resolver set is
// the admin alone and the ruling is a single signature.
import { createHash, randomBytes } from "node:crypto";
import {
  acceptOrder,
  aidFromKey,
  confirmAndRelease,
  createClient,
  generateEciesKeys,
  missingSigners,
  raiseDispute,
  resolveDispute,
  settlementFromEnv,
  withWitnesses,
} from "@qrpay/sdk";
import { loadBlueprint, pickValidator } from "@qrpay/sdk/blueprint";
import { ed25519 } from "@noble/curves/ed25519.js";
import { paymentCredentialOf, walletFromSeed } from "@lucid-evolution/lucid";
import { bfApi, loadSeed, withFreshWallet, scanTx, network, describeSdkError, waitGone, escrowValidatorFromEnv, escrowRefFromEnv } from "./lib.mjs";

const POLICY = process.env.TUSDC_POLICY_ID;
const NAME = process.env.TUSDC_ASSET_NAME;
const unit = POLICY + NAME;
const USDC_UNITS = BigInt(process.env.E2E_UNITS ?? 4_000);
const FEE_BPS = 250;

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

const KEY = process.env.BLOCKFROST_PROJECT_ID;
const bf = async (path) => {
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`${bfApi()}${path}`, {
      headers: { project_id: KEY },
    });
    if (r.ok) return r.json();
    await new Promise((s) => setTimeout(s, 4_000));
  }
  return null;
};

let pass = 0, fail = 0;
const check = (n, ok, extra = "") =>
  ok ? (pass++, console.log(`  PASS  ${n}`)) : (fail++, console.log(`  FAIL  ${n} ${extra}`));

const admin = await withFreshWallet("admin");
const adminAddr = await admin.wallet().address();
const adminPkh = paymentCredentialOf(adminAddr).hash;
// The same set the validator was parameterised with, or every placeOrder
// would be refused at mint for naming a different court.
const RESOLVERS = settlementFromEnv(process.env, network(), adminPkh).resolvers;
const cfg = (lucid) => ({
  lucid, validator,
  usdc: { policyId: POLICY, assetName: NAME },
  adminPkh,
  resolvers: RESOLVERS,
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


/**
 * Wait until an order has genuinely left the escrow.
 *
 * Not a fixed sleep. Blockfrost indexes a block when it indexes it, and a
 * sleep long enough to be reliable is long enough to make the suite
 * tedious — while a short one reports a working release as a failure, which
 * is what happened before this existed.
 */

const orderId = randomBytes(8).toString("hex");
console.log(`\n=== dispute and arbitration on ${network()}, orderId = ${orderId} ===\n`);

const merchantAddr = await (await withFreshWallet("merchant")).wallet().address();
const ecies = generateEciesKeys();
const aid = aidFromKey(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));

await step("1 user placeOrder", async () =>
  (await import("@qrpay/sdk")).placeOrder(
    createClient(cfg(await withFreshWallet("user"))),
  ).execute({
    orderId,
    usdcAmount: USDC_UNITS,
    fiatAmount: 100_00n,
    fiatCurrency: "INR",
    acceptWindowMin: 20,
    completeWindowMin: 60,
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

/* -- the user freezes it ------------------------------------------------ */
await step("3 user raiseDispute", async () =>
  raiseDispute(createClient(cfg(await withFreshWallet("user")))).execute({ orderId }),
);
const disputed = await userClient.waitForStatus(orderId, "Disputed");
check("disputed: status is Disputed on chain", disputed.datum.status === "Disputed");
check("disputed: the escrow still holds the funds", disputed.datum.usdc_amount === USDC_UNITS);
check("disputed: the merchant is still named", disputed.datum.merchant !== null);
check("disputed: the fee terms are untouched", Number(disputed.datum.fee_bps) === FEE_BPS);
console.log();

// Leave it frozen for the resolvers instead of ruling here: for exercising
// /admin or `pnpm resolve` against a deployment on the same escrow.
if (process.env.E2E_STOP_AFTER_DISPUTE) {
  console.log(`left frozen for the resolvers: ${orderId}`);
  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
  process.exit(fail ? 1 : 0);
}

/* -- neither party can move it ------------------------------------------ */
const userRelease = await confirmAndRelease(
  createClient(cfg(await withFreshWallet("user"))),
).prepare({ orderId, merchantAddress: merchantAddr });
let userBlocked = userRelease.isErr();
if (!userRelease.isErr()) {
  try {
    const signed = await userRelease.value.sign.withWallet().complete();
    await signed.submit();
  } catch {
    userBlocked = true;
  }
}
check("frozen: the user cannot release it to the merchant", userBlocked);

const merchantResolve = await resolveDispute(
  createClient(cfg(await withFreshWallet("merchant"))),
).prepare({ orderId, toMerchant: true, targetAddress: merchantAddr });
let merchantBlocked = merchantResolve.isErr();
if (!merchantResolve.isErr()) {
  try {
    const signed = await merchantResolve.value.sign.withWallet().complete();
    await signed.submit();
  } catch {
    merchantBlocked = true;
  }
}
check("frozen: the merchant cannot resolve it in their own favour", merchantBlocked);
console.log();

/* -- the resolvers rule for the buyer ----------------------------------- */
// The winner's FULL address. Rebuilding one from the datum's key hash
// produces an enterprise address the buyer's wallet does not track, so the
// refund would be theirs and invisible — which is exactly what this test
// caught on Preprod.
const userAddr = await (await withFreshWallet("user")).wallet().address();
// What the ruling commits to. In the app it is the hash of the evidence
// record; here any 32 bytes show that it rides on chain.
const EVIDENCE = createHash("sha256").update(`e2e evidence ${orderId}`).digest("hex");
let resolveTx;
if (RESOLVERS.threshold === 1 && RESOLVERS.keys[0] === adminPkh) {
  resolveTx = await step("4 admin resolveDispute -> buyer", async () =>
    resolveDispute(createClient(cfg(await withFreshWallet("admin")))).execute({
      orderId,
      toMerchant: false,
      targetAddress: userAddr,
      evidenceHash: EVIDENCE,
    }),
  );
} else {
  // The co-signing path the app takes: one wallet builds and pays the fee,
  // naming the resolvers who will sign; each adds a partial signature; the
  // witnesses are joined by the same helper the server uses.
  const keyOf = {};
  for (const n of ["resolver1", "resolver2", "resolver3"]) {
    const w = walletFromSeed(loadSeed(n), { network: network() });
    keyOf[paymentCredentialOf(w.address).hash] = w.paymentKey;
  }
  const signers = RESOLVERS.keys.filter((k) => keyOf[k]).slice(0, RESOLVERS.threshold);
  check("co-sign: this run holds enough resolver keys", signers.length === RESOLVERS.threshold);
  const builderLucid = await withFreshWallet("admin");
  const built = await resolveDispute(createClient(cfg(builderLucid))).prepare({
    orderId,
    toMerchant: false,
    targetAddress: userAddr,
    signers,
    evidenceHash: EVIDENCE,
  });
  if (built.isErr()) throw new Error(`resolve build failed: ${describeSdkError(built.error)}`);
  const txCbor = built.value.toCBOR();
  const feeWitness = await built.value.partialSign.withWallet();
  const resolverWitnesses = [];
  for (const k of signers) resolverWitnesses.push(await built.value.partialSign.withPrivateKey(keyOf[k]));
  check(
    "co-sign: every named resolver is missing before they sign",
    missingSigners(txCbor, [feeWitness]).length === signers.length,
  );
  const provider = builderLucid.config().provider;
  // The refusal that matters: a ruling with one resolver's signature where
  // the order needs two must not land.
  let shortRefused = false;
  try {
    await provider.submitTx(withWitnesses(txCbor, [feeWitness, resolverWitnesses[0]]));
  } catch {
    shortRefused = true;
  }
  check(`co-sign: one resolver alone cannot settle a ${RESOLVERS.threshold}-of-${RESOLVERS.keys.length}`, shortRefused);
  check("co-sign: nobody is missing once the threshold has signed", missingSigners(txCbor, resolverWitnesses).length === 0);
  const txHash = await provider.submitTx(withWitnesses(txCbor, [feeWitness, ...resolverWitnesses]));
  console.log(`[4 resolvers ${RESOLVERS.threshold}-of-${RESOLVERS.keys.length} resolveDispute -> buyer] ${txHash}`);
  console.log(`      ${scanTx(txHash)}`);
  resolveTx = { txHash };
}
const gone = await waitGone(userClient, orderId);
check(
  "resolved: the order has left the escrow",
  gone === "gone",
  gone === "unknown" ? "(the provider never answered -- this is not a verdict)" : "(still in the escrow)",
);

// The refund must land at the buyer's own address, visible to their wallet.
const relUtxos = await bf(`/txs/${resolveTx.txHash}/utxos`);
const refundOut = (relUtxos?.outputs ?? []).find((o) =>
  (o.amount ?? []).some((a) => a.unit === unit && a.quantity === String(USDC_UNITS)),
);
check(
  "resolved: the refund is the buyer's own address verbatim",
  refundOut?.address === userAddr,
  `paid to ${refundOut?.address?.slice(0, 24)}… wanted ${userAddr.slice(0, 24)}…`,
);

// Arbitration pays the winner in full and takes no fee, so the buyer gets
// back the fee portion they had locked too.
//
// Asserted on the transaction's own output rather than on a wallet balance:
// a balance can move for reasons unrelated to the order — a top-up landing
// mid-run read as a failure here before this changed — whereas the output
// is what the validator actually enforced.
const refundAmount = (refundOut?.amount ?? []).find((a) => a.unit === unit)?.quantity;
check(
  "resolved: the buyer was refunded in full, no fee taken",
  refundAmount === String(USDC_UNITS),
  `refunded ${refundAmount}, escrowed ${USDC_UNITS}`,
);
check(
  "resolved: the escrow produced no fee output",
  (relUtxos?.outputs ?? []).filter((o) =>
    (o.amount ?? []).some((a) => a.unit === unit),
  ).length === 1,
);

// The order's own ADA, the deposits the buyer and merchant put in, follows
// the coins: the buyer gets all of it less the network fee, and the wallet
// that built the ruling pays nothing and keeps nothing. It used to keep the
// change, which on a mainnet ruling was 1.88 ADA of the order's 3.56.
const lovelaceOf = (o) => Number((o?.amount ?? []).find((a) => a.unit === "lovelace")?.quantity ?? 0);
const resolveInfo = await bf(`/txs/${resolveTx.txHash}`);
const escrowIn = (relUtxos?.inputs ?? []).filter((i) => !i.collateral && (i.amount ?? []).some((a) => a.unit === unit));
// Blockfrost lists the collateral return among the outputs, flagged; it
// exists only if the scripts fail, and goes back to the builder.
const buyerOuts = (relUtxos?.outputs ?? []).filter((o) => !o.collateral && o.address === userAddr);
const toBuyer = buyerOuts.reduce((n, o) => n + lovelaceOf(o), 0);
check(
  "resolved: the order's ADA goes to the buyer, less the fee, in one output",
  escrowIn.length === 1 && buyerOuts.length === 1 && toBuyer === lovelaceOf(escrowIn[0]) - Number(resolveInfo?.fees),
  `buyer got ${toBuyer} in ${buyerOuts.length} output(s), order held ${lovelaceOf(escrowIn[0])}, fee ${resolveInfo?.fees}`,
);
check(
  "resolved: a failed ruling would return the collateral to its builder",
  (relUtxos?.outputs ?? []).filter((o) => o.collateral).every((o) => o.address === adminAddr),
);
check(
  "resolved: the ruling's builder neither paid in nor took out",
  !(relUtxos?.inputs ?? []).some((i) => !i.collateral && i.address === adminAddr) &&
    !(relUtxos?.outputs ?? []).some((o) => !o.collateral && o.address === adminAddr),
);

// The ruling's evidence hash is on chain, in the transaction the resolvers
// signed — so it cannot later be attached to evidence it did not see.
const meta = await bf(`/txs/${resolveTx.txHash}/metadata`);
const msg = (meta ?? []).find((m) => String(m.label) === "674")?.json_metadata?.msg;
check("resolved: the ruling commits to its evidence on chain", msg?.[3] === EVIDENCE, `msg[3] = ${msg?.[3]}`);

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
