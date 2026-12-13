// A CIP-30 wallet over a seed phrase, for testing an integration without a
// browser extension. It answers the same calls Lace or Eternl answer, in the
// same encodings (hex address bytes, CBOR UTxOs, a witness set from signTx),
// so code that works against it works against a real wallet.
//
// Test networks only: it refuses Mainnet.
import { CML, Lucid, assetsToValue, utxoToCore } from "@lucid-evolution/lucid";

/**
 * A wallet entry as `window.cardano.<name>` holds it: call `enable()` for
 * the CIP-30 API.
 */
export function cip30TestWallet({ name, seed, provider, network }) {
  if (network === "Mainnet") throw new Error("the test wallet refuses Mainnet");
  let api = null;
  return {
    name,
    apiVersion: "1.0.0",
    icon: "",
    isEnabled: async () => api !== null,
    enable: async () => (api ??= await makeApi(seed, provider, network)),
  };
}

async function makeApi(seed, provider, network) {
  const lucid = await Lucid(provider, network);
  lucid.selectWallet.fromSeed(seed);
  const wallet = lucid.wallet();
  const address = await wallet.address();
  const reward = await wallet.rewardAddress();
  const hex = (bech32) => CML.Address.from_bech32(bech32).to_hex();

  return {
    getNetworkId: async () => 0,
    getUsedAddresses: async () => [hex(address)],
    getUnusedAddresses: async () => [],
    getChangeAddress: async () => hex(address),
    getRewardAddresses: async () => (reward ? [hex(reward)] : []),
    getUtxos: async () => (await wallet.getUtxos()).map((u) => utxoToCore(u).to_cbor_hex()),
    getCollateral: async () => [],
    getBalance: async () => {
      const total = {};
      for (const u of await wallet.getUtxos())
        for (const [unit, n] of Object.entries(u.assets)) total[unit] = (total[unit] ?? 0n) + n;
      return assetsToValue(total).to_cbor_hex();
    },
    // A witness set holding only this wallet's signatures, as CIP-30 says:
    // not the signed transaction, and not the scripts and redeemers already
    // in it.
    signTx: async (tx) => {
      const signed = await lucid.fromTx(tx).sign.withWallet().complete();
      const vkeys = CML.Transaction.from_cbor_hex(signed.toCBOR()).witness_set().vkeywitnesses();
      const out = CML.TransactionWitnessSet.new();
      if (vkeys) out.set_vkeywitnesses(vkeys);
      return out.to_cbor_hex();
    },
    signData: async (_addressHex, payload) => wallet.signMessage(address, payload),
    submitTx: async (tx) => provider.submitTx(tx),
  };
}
