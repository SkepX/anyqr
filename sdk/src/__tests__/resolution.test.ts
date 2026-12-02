import { describe, expect, it } from "vitest";
import { CML } from "@lucid-evolution/lucid";
import {
  evidenceOfMessage,
  inspectResolve,
  withWitnesses,
  messageMetadata,
  missingSigners,
  requiredSigners,
  signerSetProblem,
  txBodyHash,
  witnessSigners,
} from "../index.js";

/** A minimal transaction requiring the given keys, and a way to sign it. */
function fixture(keys: CML.PrivateKey[], fee = 200_000n) {
  const inputs = CML.TransactionInputList.new();
  inputs.add(CML.TransactionInput.new(CML.TransactionHash.from_hex("ab".repeat(32)), 0n));
  const body = CML.TransactionBody.new(inputs, CML.TransactionOutputList.new(), fee);
  const req = CML.Ed25519KeyHashList.new();
  for (const k of keys) req.add(k.to_public().hash());
  body.set_required_signers(req);
  const tx = CML.Transaction.new(body, CML.TransactionWitnessSet.new(), true);
  const sign = (k: CML.PrivateKey, over = body) => {
    const list = CML.VkeywitnessList.new();
    list.add(CML.make_vkey_witness(CML.hash_transaction(over), k));
    const ws = CML.TransactionWitnessSet.new();
    ws.set_vkeywitnesses(list);
    return ws.to_cbor_hex();
  };
  return { cbor: tx.to_cbor_hex(), body, sign };
}

const pkh = (k: CML.PrivateKey) => k.to_public().hash().to_hex();

describe("co-signing a Resolve", () => {
  const [a, b, c] = [0, 1, 2].map(() => CML.PrivateKey.generate_ed25519());

  it("reads the signers the transaction requires", () => {
    const { cbor } = fixture([a, b]);
    expect(requiredSigners(cbor)).toEqual([pkh(a), pkh(b)]);
    expect(txBodyHash(cbor)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("counts a signature only over this exact body", () => {
    const { cbor, sign } = fixture([a, b]);
    expect(witnessSigners(cbor, sign(a))).toEqual([{ pkh: pkh(a), valid: true }]);
    // A's signature over a different transaction is not a signature here.
    const other = fixture([a, b], 300_000n);
    expect(witnessSigners(cbor, other.sign(a))).toEqual([{ pkh: pkh(a), valid: false }]);
  });

  it("lists who is still missing, and nobody once all have signed", () => {
    const { cbor, sign } = fixture([a, b]);
    expect(missingSigners(cbor, [])).toEqual([pkh(a), pkh(b)]);
    expect(missingSigners(cbor, [sign(a)])).toEqual([pkh(b)]);
    expect(missingSigners(cbor, [sign(a), sign(b)])).toEqual([]);
  });

  it("does not let an outsider's signature stand in for a required one", () => {
    const { cbor, sign } = fixture([a, b]);
    expect(missingSigners(cbor, [sign(a), sign(c)])).toEqual([pkh(b)]);
  });
});

describe("signerSetProblem", () => {
  const set = ["aa".repeat(28), "bb".repeat(28), "cc".repeat(28)];

  it("accepts the threshold of distinct resolvers", () => {
    expect(signerSetProblem([set[0], set[2]], set, 2)).toBeNull();
  });

  it("refuses too few, a stranger, or a repeat", () => {
    expect(signerSetProblem([set[0]], set, 2)).toMatch(/needs 2/);
    expect(signerSetProblem([set[0], "dd".repeat(28)], set, 2)).toMatch(/not one of/);
    // [A, A] must not read as two of three.
    expect(signerSetProblem([set[0], set[0]], set, 2)).toMatch(/named twice/);
  });
});

describe("the evidence a ruling commits to", () => {
  const hash = "e".repeat(64);
  const order = "0f".repeat(16);

  it("rides as the fourth tag line of a resolve", () => {
    const meta = messageMetadata("resolve", order, [hash]);
    expect(meta.msg).toEqual(["anyqr/1", "resolve", order, hash]);
    expect(evidenceOfMessage(meta)).toBe(hash);
  });

  it("reads a ruling without a proof as no evidence", () => {
    expect(evidenceOfMessage(messageMetadata("resolve", order, ["no-evidence"]))).toBeNull();
  });

  it("is never read off another step", () => {
    expect(evidenceOfMessage({ msg: ["anyqr/1", "refund", order, hash] })).toBeNull();
  });

  it("needs an order id to follow", () => {
    expect(() => messageMetadata("resolve", undefined, [hash])).toThrow(/order id/);
  });
});

describe("inspectResolve", () => {
  const POLICY = "11".repeat(28);
  const NAME = "5553444d";
  const ORDER = { txHash: "cd".repeat(32), outputIndex: 1 };
  const [buyer, signer] = [0, 1].map(() => CML.PrivateKey.generate_ed25519());

  function resolveTx(opts: { spend?: typeof ORDER; payTo?: CML.PrivateKey; qty?: bigint; evidence?: string }) {
    const inputs = CML.TransactionInputList.new();
    const spend = opts.spend ?? ORDER;
    inputs.add(CML.TransactionInput.new(CML.TransactionHash.from_hex(spend.txHash), BigInt(spend.outputIndex)));
    const ma = CML.MultiAsset.new();
    ma.set(CML.ScriptHash.from_hex(POLICY), CML.AssetName.from_hex(NAME), opts.qty ?? 1_000_000n);
    const addr = CML.EnterpriseAddress.new(0, CML.Credential.new_pub_key((opts.payTo ?? buyer).to_public().hash())).to_address();
    const outputs = CML.TransactionOutputList.new();
    outputs.add(CML.TransactionOutput.new(addr, CML.Value.new(2_000_000n, ma)));
    const body = CML.TransactionBody.new(inputs, outputs, 200_000n);
    body.set_ttl(5_000n);
    const req = CML.Ed25519KeyHashList.new();
    req.add(signer.to_public().hash());
    body.set_required_signers(req);
    const md = CML.Metadata.new();
    md.set(674n, CML.encode_json_str_to_metadatum(
      JSON.stringify({ msg: ["anyqr/1", "resolve", "0f".repeat(16), opts.evidence ?? "e".repeat(64)] }),
      CML.MetadataJsonSchema.NoConversions,
    ));
    const aux = CML.AuxiliaryData.new_shelley(md);
    body.set_auxiliary_data_hash(CML.hash_auxiliary_data(aux));
    return { cbor: CML.Transaction.new(body, CML.TransactionWitnessSet.new(), true, aux).to_cbor_hex(), body };
  }

  it("reports the order spent, the payout, the evidence and the signers", () => {
    const r = inspectResolve(resolveTx({}).cbor, ORDER, { policyId: POLICY, assetName: NAME });
    expect(r).toEqual({
      spendsOrder: true,
      paidTo: { [buyer.to_public().hash().to_hex()]: 1_000_000n },
      evidenceLine: "e".repeat(64),
      requiredSigners: [signer.to_public().hash().to_hex()],
      validToSlot: 5_000n,
    });
  });

  it("notices a transaction that spends some other order", () => {
    const other = { txHash: "ef".repeat(32), outputIndex: 1 };
    expect(inspectResolve(resolveTx({ spend: other }).cbor, ORDER, { policyId: POLICY, assetName: NAME }).spendsOrder).toBe(false);
  });

  it("counts only the order's stablecoin as a payout", () => {
    const r = inspectResolve(resolveTx({}).cbor, ORDER, { policyId: "22".repeat(28), assetName: NAME });
    expect(r.paidTo).toEqual({});
  });

  it("merges witnesses without dropping the auxiliary data or the body", () => {
    const { cbor, body } = resolveTx({});
    const list = CML.VkeywitnessList.new();
    list.add(CML.make_vkey_witness(CML.hash_transaction(body), signer));
    const ws = CML.TransactionWitnessSet.new();
    ws.set_vkeywitnesses(list);
    const full = withWitnesses(cbor, [ws.to_cbor_hex()]);
    expect(txBodyHash(full)).toBe(txBodyHash(cbor));
    expect(missingSigners(full, [ws.to_cbor_hex()])).toEqual([]);
    expect(inspectResolve(full, ORDER, { policyId: POLICY, assetName: NAME }).evidenceLine).toBe("e".repeat(64));
    expect(CML.Transaction.from_cbor_hex(full).witness_set().vkeywitnesses()?.len()).toBe(1);
  });

  // The demo wallet returned its whole witness set, redeemers included,
  // and merging that put a second copy of them in: the node refused the
  // ruling before running it ("DeserialiseFailure … Expected 4, but found
  // 3"). Found testing /admin in Chrome.
  it("takes only signatures from a co-signer's witness set", () => {
    const { cbor, body } = resolveTx({});
    const redeemers = () => {
      const list = CML.LegacyRedeemerList.new();
      list.add(
        CML.LegacyRedeemer.new(
          CML.RedeemerTag.Spend,
          0n,
          CML.PlutusData.new_integer(CML.BigInteger.from_str("0")),
          CML.ExUnits.new(1_000n, 1_000n),
        ),
      );
      return CML.Redeemers.new_arr_legacy_redeemer(list);
    };
    const tx = CML.Transaction.from_cbor_hex(cbor);
    const own = tx.witness_set();
    own.set_redeemers(redeemers());
    const proposal = CML.Transaction.new(body, own, true, tx.auxiliary_data()).to_cbor_hex();

    // What a wallet ignoring partialSign hands back: everything.
    const whole = (k: CML.PrivateKey) => {
      const ws = CML.TransactionWitnessSet.new();
      const list = CML.VkeywitnessList.new();
      list.add(CML.make_vkey_witness(CML.hash_transaction(body), k));
      ws.set_vkeywitnesses(list);
      ws.set_redeemers(redeemers());
      return ws.to_cbor_hex();
    };
    const other = CML.PrivateKey.generate_ed25519();
    const merged = CML.Transaction.from_cbor_hex(withWitnesses(proposal, [whole(signer), whole(other)]));
    expect(merged.witness_set().vkeywitnesses()?.len()).toBe(2);
    expect(merged.witness_set().redeemers()?.as_arr_legacy_redeemer()?.len()).toBe(1);
    expect(txBodyHash(merged.to_cbor_hex())).toBe(txBodyHash(cbor));
  });
});
