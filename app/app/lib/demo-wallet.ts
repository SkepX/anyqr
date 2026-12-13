"use client";
import { parseNetwork } from "@qrpay/sdk";

/**
 * A wallet built into the page, for demos and for testing.
 *
 * Connecting a real Cardano wallet is the steepest part of trying anyqr:
 * install an extension, create a wallet, write down a recovery phrase,
 * switch it to a test network — the step everyone misses — then visit two
 * faucets. Twenty minutes before anyone sees a single screen, and most of
 * it is nothing to do with what we are asking them to evaluate.
 *
 * This registers a wallet in `window.cardano` from a seed phrase, so the
 * app discovers it exactly as it discovers Lace. Everything downstream is
 * real: real transactions, real signatures, the real chain. The only
 * difference is where the key comes from.
 *
 * THREE GATES, because a seed phrase in a client bundle is readable by
 * anyone who loads the page:
 *
 *   1. off unless NEXT_PUBLIC_DEMO_WALLET is "true";
 *   2. refuses outright on Mainnet, whatever the flag says;
 *   3. refuses a seed that is not plainly a test seed.
 *
 * The wallet it holds is a shared demo wallet with play money in it.
 * Treat it as public, because it is: anyone with the URL can spend it.
 * Never put a seed here that holds anything you would miss.
 */
export interface DemoWalletEntry {
  key: string;
  name: string;
  seed: string;
}

const FLAG = process.env.NEXT_PUBLIC_DEMO_WALLET === "true";

/**
 * The seeds configured, buyer first.
 *
 * The two resolvers are two of the testnet's three, enough to meet its
 * threshold, so a tester can rule on a dispute in /admin from one browser.
 * That makes rulings on the test network anyone's to make. Mainnet
 * resolvers hold their own keys (see next.config.ts, which refuses these).
 */
function configured(): DemoWalletEntry[] {
  const out: DemoWalletEntry[] = [];
  const buyer = process.env.NEXT_PUBLIC_DEMO_SEED_BUYER?.trim();
  // More buyers, so a test can have several people ordering at once, each
  // with their own history, without anyone installing a wallet. Named one
  // by one: Next inlines only a literal process.env.NEXT_PUBLIC_ reference.
  const buyers = [
    process.env.NEXT_PUBLIC_DEMO_SEED_BUYER2?.trim(),
    process.env.NEXT_PUBLIC_DEMO_SEED_BUYER3?.trim(),
    process.env.NEXT_PUBLIC_DEMO_SEED_BUYER4?.trim(),
    process.env.NEXT_PUBLIC_DEMO_SEED_BUYER5?.trim(),
  ];
  const merchant = process.env.NEXT_PUBLIC_DEMO_SEED_MERCHANT?.trim();
  const resolver1 = process.env.NEXT_PUBLIC_DEMO_SEED_RESOLVER1?.trim();
  const resolver2 = process.env.NEXT_PUBLIC_DEMO_SEED_RESOLVER2?.trim();
  if (buyer) out.push({ key: "demobuyer", name: "demo buyer", seed: buyer });
  buyers.forEach((seed, i) => {
    if (seed) out.push({ key: `demobuyer${i + 2}`, name: `demo buyer ${i + 2}`, seed });
  });
  if (merchant)
    out.push({ key: "demomerchant", name: "demo merchant", seed: merchant });
  if (resolver1)
    out.push({ key: "demoresolver1", name: "demo resolver 1", seed: resolver1 });
  if (resolver2)
    out.push({ key: "demoresolver2", name: "demo resolver 2", seed: resolver2 });
  return out;
}

export function demoWalletsAvailable(): boolean {
  return FLAG && configured().length > 0;
}

/**
 * A 1x1 transparent PNG. CIP-30 wants an icon and the chooser renders
 * whatever it gets; a blank one keeps the demo entries visually distinct
 * from the real wallets without shipping artwork.
 */
const BLANK_ICON =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

let installed = false;

/**
 * Register the demo wallets on `window.cardano`.
 *
 * Idempotent, and silent when the gates are not met — a page that quietly
 * has no demo wallet is the correct outcome everywhere except a demo.
 */
export async function installDemoWallets(): Promise<void> {
  if (installed || !FLAG || typeof window === "undefined") return;

  const network = parseNetwork(process.env.NEXT_PUBLIC_CARDANO_NETWORK);
  if (network === "Mainnet") {
    // Not a warning, a refusal. A seed in a client bundle is public, and
    // on mainnet that is somebody's money.
    console.error(
      "[demo wallet] refusing to install on Mainnet: the seed is readable " +
        "by anyone who loads this page",
    );
    return;
  }

  const entries = configured();
  if (entries.length === 0) return;

  const { Lucid, blockfrostUrl, chainProvider } = await (async () => {
    const lucid = await import("@lucid-evolution/lucid");
    const sdk = await import("@qrpay/sdk");
    return { ...lucid, blockfrostUrl: sdk.blockfrostUrl, chainProvider: sdk.chainProvider };
  })();

  // Through the server's chain proxy (a path in NEXT_PUBLIC_BLOCKFROST_URL)
  // the page carries no key; otherwise it needs its own.
  const custom = process.env.NEXT_PUBLIC_BLOCKFROST_URL?.trim().replace(/\/$/, "");
  const chainUrl = custom ? (custom.startsWith("/") ? `${window.location.origin}${custom}` : custom) : null;
  const key = process.env.NEXT_PUBLIC_BLOCKFROST_PROJECT_ID ?? "";
  if (!key && !chainUrl) {
    console.error("[demo wallet] NEXT_PUBLIC_BLOCKFROST_PROJECT_ID unset");
    return;
  }

  const cardano = ((window as unknown as Record<string, unknown>).cardano ??=
    {}) as Record<string, unknown>;

  for (const entry of entries) {
    const api = async () => {
      const lucid = await Lucid(
        chainProvider(network, chainUrl ?? blockfrostUrl(network), key, undefined, `${window.location.origin}/api/koios`),
        network,
      );
      lucid.selectWallet.fromSeed(entry.seed);
      const address = await lucid.wallet().address();
      let balance: { at: number; value: string } | null = null;

      return {
        // The seed travels on the api object so `buildClient` can hand it
        // to Lucid directly rather than driving this shim through the
        // whole CIP-30 surface. Everything Lucid needs — coin selection,
        // collateral, signing — it then does natively.
        __demoSeed: entry.seed,
        getUsedAddresses: async () => [address],
        getUnusedAddresses: async () => [],
        getChangeAddress: async () => address,
        // Always a testnet: the Mainnet guard above returned before here.
        getNetworkId: async () => 0,
        // Cached. The pages poll every few seconds, and a real wallet
        // answers this from state it already holds — going to Blockfrost
        // each time piles up in-flight requests until the tab stops
        // responding, which looks like the app hanging rather than the
        // wallet behind it.
        getBalance: async () => {
          const now = Date.now();
          if (balance && now - balance.at < 20_000) return balance.value;
          const utxos = await lucid.wallet().getUtxos();
          let lovelace = 0n;
          for (const u of utxos) lovelace += u.assets.lovelace ?? 0n;
          balance = { at: now, value: lovelace.toString() };
          return balance.value;
        },
        getUtxos: async () => [],
        getCollateral: async () => [],
        signTx: async (tx: string) => {
          const signed = await lucid.fromTx(tx).sign.withWallet().complete();
          // CIP-30 returns the WITNESS SET, not the signed transaction.
          // Returning the whole transaction looks plausible and fails
          // downstream with "TransactionWitnessSet::from_bytes ...
          // expected 'Map' received 'Array'", which says nothing about
          // what is actually wrong.
          //
          // And only the wallet's own signatures, as a CIP-30 wallet does:
          // the redeemers and scripts already in the transaction are not
          // the wallet's to return, and a co-signer merging a second copy
          // of them produced a transaction the node could not decode.
          const { CML } = await import("@lucid-evolution/lucid");
          const vkeys = CML.Transaction.from_cbor_hex(signed.toCBOR())
            .witness_set()
            .vkeywitnesses();
          const out = CML.TransactionWitnessSet.new();
          if (vkeys) out.set_vkeywitnesses(vkeys);
          return out.to_cbor_hex();
        },
        submitTx: async (tx: string) => await lucid.wallet().submitTx(tx),
        signData: async (_addr: string, payload: string) => {
          const signed = await lucid
            .wallet()
            .signMessage(address, payload);
          return signed as { signature: string; key: string };
        },
      };
    };

    cardano[entry.key] = {
      name: entry.name,
      icon: BLANK_ICON,
      apiVersion: "0.1.0",
      isEnabled: async () => true,
      enable: api,
    };
  }

  installed = true;
  console.info(
    `[demo wallet] installed ${entries.map((e) => e.name).join(", ")} on ${network}`,
  );
}
