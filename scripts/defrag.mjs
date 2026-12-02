// Sweep each test wallet's change back into one coin.
//
// WHY THIS EXISTS. Every suite run leaves the merchant wallet a little
// more fragmented: each escrow payout, fee output and returned change is
// its own small UTxO. After enough runs the wallet held 35 coins averaging
// about 1.5 ADA, and then `complete` stopped building at all:
//
//   TxBuilderError: Selected 4 inputs as collateral, but max collateral
//   inputs is 3 to cover the 5000000 Lovelace collateral
//
// A Plutus spend needs 5 ADA of collateral and the protocol allows at most
// three collateral inputs. Thirty-five coins of 1.5 ADA cannot satisfy that
// whenever the largest few are already in flight, so the failure moves
// around between runs and reads like a flake. It is not a flake. It is a
// wallet that degrades with use, and it degrades in one direction.
//
// AND NOT ONE COIN EITHER. The first version of this swept each wallet
// down to a single UTxO, which replaced the collateral failure with its
// mirror image:
//
//   ConwayMempoolFailure "All inputs are spent. Transaction has probably
//   already been included"
//
// Ten suites share three wallets, and withFreshWallet reads the coin set
// once at start. With one coin per wallet, every suite's first transaction
// invalidates the next suite's read until a block confirms. Thirty-five
// coins is too fragmented to post collateral; one coin is too few to run
// two transactions in a row. The target is neither.
//
// So: a handful of coins, each one large enough to post the whole 5 ADA
// collateral by itself. That makes collateral selection a single input
// whatever else is in flight, and leaves spare coins for the next suite to
// spend while the previous block settles.
//
// This is maintenance, not a test. Inputs are chunked because a
// transaction has a size limit and forty inputs with their witnesses will
// exceed it. Native tokens ride in the change output — splitting them
// across outputs buys nothing and each would then owe its own min-ADA.
import { readdirSync } from "node:fs";
import { withFreshWallet, scanTx, network, describeSdkError } from "./lib.mjs";

const CHUNK = 20;
const COLLATERAL = 5_000_000n;

// Each coin posts the full collateral alone, with room to spare so a coin
// that also pays a fee is still above the floor.
const PER_COIN = 9_000_000n;
const TARGET = 6n;

/** Is this wallet already the shape we want? */
const healthy = (lovelace) =>
  lovelace.length >= 3 &&
  lovelace.length <= 10 &&
  lovelace.filter((l) => l >= COLLATERAL).length >= 3;

const names = readdirSync(new URL("../.wallets/", import.meta.url).pathname)
  .filter((f) => f.endsWith(".seed"))
  .map((f) => f.replace(/\.seed$/, ""));

console.log(`\n=== reshaping test wallets on ${network()} ===\n`);

let moved = 0;

for (const name of names) {
  const lucid = await withFreshWallet(name);
  const addr = await lucid.wallet().address();
  const utxos = await lucid.wallet().getUtxos();

  const lovelace = utxos.map((u) => u.assets.lovelace ?? 0n);
  const total = lovelace.reduce((a, b) => a + b, 0n);
  const top3 = [...lovelace]
    .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
    .slice(0, 3)
    .reduce((a, b) => a + b, 0n);

  const head =
    `${name.padEnd(10)} ${String(utxos.length).padStart(3)} coins  ` +
    `${(Number(total) / 1e6).toFixed(2).padStart(9)} ADA`;

  if (healthy(lovelace)) {
    console.log(`${head}  — already in shape (3+ coins can post collateral alone)`);
    continue;
  }

  const chunk = utxos.slice(0, CHUNK);
  const pot = chunk.reduce((a, u) => a + (u.assets.lovelace ?? 0n), 0n);

  // How many PER_COIN outputs this pot affords, keeping one coin's worth
  // back for the change output and the fee. A wallet too poor to split is
  // left alone rather than swept into a shape it cannot hold.
  const splits = pot / PER_COIN - 1n;
  if (splits < 1n) {
    console.log(`${head}  — too little ADA to split into collateral-sized coins`);
    continue;
  }
  const n = splits < TARGET - 1n ? splits : TARGET - 1n;

  const r = await (async () => {
    try {
      let tx = lucid.newTx().collectFrom(chunk);
      for (let i = 0n; i < n; i++) tx = tx.pay.ToAddress(addr, { lovelace: PER_COIN });
      const built = await tx.complete();
      const signed = await built.sign.withWallet().complete();
      return { ok: true, hash: await signed.submit(), n: n + 1n };
    } catch (e) {
      return { ok: false, error: e };
    }
  })();

  if (!r.ok) {
    // Say which wallet and why. A sweep that fails silently leaves the
    // next suite run to fail instead, somewhere less obvious.
    console.log(`${head}  — FAILED\n      ${describeSdkError(r.error)}`);
    continue;
  }

  moved++;
  console.log(
    `${head}  → ${chunk.length} coins into ${r.n}` +
      `${top3 < COLLATERAL ? "  (was below the collateral floor)" : ""}\n` +
      `      ${scanTx(r.hash)}`,
  );
}

if (moved)
  console.log(
    `\n${moved} wallet(s) reshaped. Allow a block before running a suite, or\n` +
      `the coin set a suite reads will be the one this just spent. Run it\n` +
      `again afterwards if a wallet still reports more than ten coins — one\n` +
      `pass sweeps at most ${CHUNK} inputs.\n`,
  );
else console.log("");
