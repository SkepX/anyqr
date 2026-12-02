/**
 * Co-signing a Resolve across resolvers.
 *
 * A disputed escrow moves only when a threshold of DISTINCT resolvers sign
 * (`count_signed` in the validator). Their wallets are in different
 * browsers, so one resolver builds the transaction — naming every resolver
 * who will sign as a required signer — signs it partially, and hands it on;
 * the next adds their signature and, once none is missing, submits.
 *
 * Nothing here trusts a witness because someone posted it. A signature
 * counts only when it verifies over this exact transaction body under the
 * key whose hash the transaction requires, so a store that relays
 * partially signed transactions cannot forge or misattribute one.
 */
import { CML } from "@lucid-evolution/lucid";

/** The hash every signer signs: the transaction body's. Hex. */
export function txBodyHash(txCbor: string): string {
  const tx = CML.Transaction.from_cbor_hex(txCbor);
  return CML.hash_transaction(tx.body()).to_hex();
}

/** The key hashes this transaction requires signatures from. */
export function requiredSigners(txCbor: string): string[] {
  const list = CML.Transaction.from_cbor_hex(txCbor).body().required_signers();
  const out: string[] = [];
  for (let i = 0; i < (list?.len() ?? 0); i++) out.push(list!.get(i).to_hex());
  return out;
}

export interface Signature {
  /** Payment key hash of the signing key. */
  pkh: string;
  /** Whether the signature is over THIS transaction's body. */
  valid: boolean;
}

/** Who signed in a witness set, and whether each signature holds. */
export function witnessSigners(txCbor: string, witnessSetCbor: string): Signature[] {
  const hash = CML.hash_transaction(CML.Transaction.from_cbor_hex(txCbor).body());
  const vkeys = CML.TransactionWitnessSet.from_cbor_hex(witnessSetCbor).vkeywitnesses();
  const out: Signature[] = [];
  for (let i = 0; i < (vkeys?.len() ?? 0); i++) {
    const w = vkeys!.get(i);
    out.push({
      pkh: w.vkey().hash().to_hex(),
      valid: w.vkey().verify(hash.to_raw_bytes(), w.ed25519_signature()),
    });
  }
  return out;
}

/**
 * Required signers that no witness set has validly signed for yet.
 *
 * Empty means the signatures are complete — the wallet inputs' own
 * witnesses aside, which the builder's signature covers when the builder
 * is one of the required signers.
 */
export function missingSigners(txCbor: string, witnessSets: readonly string[]): string[] {
  const signed = new Set(
    witnessSets.flatMap((w) => witnessSigners(txCbor, w)).filter((s) => s.valid).map((s) => s.pkh),
  );
  return requiredSigners(txCbor).filter((k) => !signed.has(k));
}

/**
 * Check a resolver set before naming it as a Resolve's signers.
 *
 * Returns why it cannot settle the order, or null. Mirrors the validator:
 * distinct keys, every one in the order's resolver set, and at least the
 * order's threshold of them. Failing here means failing before anyone is
 * asked to sign, rather than after two people have.
 */
export function signerSetProblem(
  signers: readonly string[],
  resolvers: readonly string[],
  threshold: number,
): string | null {
  const keys = signers.map((k) => k.toLowerCase());
  if (new Set(keys).size !== keys.length) return "a resolver is named twice";
  const allowed = new Set(resolvers.map((k) => k.toLowerCase()));
  const stranger = keys.find((k) => !allowed.has(k));
  if (stranger) return `${stranger} is not one of this order's resolvers`;
  if (keys.length < threshold)
    return `this order needs ${threshold} resolvers to sign, and ${keys.length} are named`;
  return null;
}

export interface ResolveInspection {
  /** Whether the transaction spends exactly this order's UTxO. */
  spendsOrder: boolean;
  /** Stablecoin paid to each key-hash credential, in base units. */
  paidTo: Record<string, bigint>;
  /** The tag's fourth line: an evidence hash, "no-evidence", or null. */
  evidenceLine: string | null;
  requiredSigners: string[];
  /** Upper validity bound as a slot, if the transaction sets one. */
  validToSlot: bigint | null;
}

/**
 * What a proposed Resolve actually does, read from its bytes.
 *
 * A co-signer is asked to sign a transaction someone else built. They
 * should see what it spends, who it pays, and which evidence it commits
 * to as the transaction says it — not as the person proposing it
 * describes it.
 */
export function inspectResolve(
  txCbor: string,
  order: { txHash: string; outputIndex: number },
  stablecoin: { policyId: string; assetName: string },
): ResolveInspection {
  const tx = CML.Transaction.from_cbor_hex(txCbor);
  const body = tx.body();

  const inputs = body.inputs();
  let spendsOrder = false;
  for (let i = 0; i < inputs.len(); i++) {
    const inp = inputs.get(i);
    if (
      inp.transaction_id().to_hex() === order.txHash.toLowerCase() &&
      Number(inp.index()) === order.outputIndex
    )
      spendsOrder = true;
  }

  const policy = CML.ScriptHash.from_hex(stablecoin.policyId);
  const name = CML.AssetName.from_hex(stablecoin.assetName);
  const paidTo: Record<string, bigint> = {};
  const outputs = body.outputs();
  for (let i = 0; i < outputs.len(); i++) {
    const out = outputs.get(i);
    const cred = out.address().payment_cred();
    const keyHash = cred?.as_pub_key()?.to_hex();
    if (!keyHash) continue;
    const qty = out.amount().multi_asset().get(policy, name) ?? 0n;
    if (qty > 0n) paidTo[keyHash] = (paidTo[keyHash] ?? 0n) + qty;
  }

  let evidenceLine: string | null = null;
  const md = tx.auxiliary_data()?.metadata()?.get(674n);
  if (md) {
    try {
      const json = JSON.parse(
        CML.decode_metadatum_to_json_str(md, CML.MetadataJsonSchema.NoConversions),
      ) as { msg?: unknown };
      if (Array.isArray(json.msg) && typeof json.msg[3] === "string") evidenceLine = json.msg[3];
    } catch {
      evidenceLine = null;
    }
  }

  const ttl = body.ttl();
  return {
    spendsOrder,
    paidTo,
    evidenceLine,
    requiredSigners: requiredSigners(txCbor),
    validToSlot: ttl === undefined ? null : BigInt(ttl),
  };
}

/**
 * Put co-signers' witnesses into a transaction, ready to submit.
 *
 * MERGED into the existing witness set rather than replacing it: a
 * Resolve carries its redeemer and, without a reference script, the
 * validator itself in that set, and dropping either breaks it.
 *
 * ONLY THE SIGNATURES are taken from each co-signer's set. A wallet that
 * returns its whole witness set — redeemers and scripts included, as the
 * demo wallet did — would otherwise put a second copy of them in, and the
 * node refuses the result before running anything ("DeserialiseFailure …
 * Expected 4, but found 3"). A co-signer has nothing to add but a
 * signature anyway.
 */
export function withWitnesses(txCbor: string, witnessSets: readonly string[]): string {
  const tx = CML.Transaction.from_cbor_hex(txCbor);
  const ws = tx.witness_set();
  for (const w of witnessSets) {
    const signatures = CML.TransactionWitnessSet.new();
    const vkeys = CML.TransactionWitnessSet.from_cbor_hex(w).vkeywitnesses();
    if (vkeys) signatures.set_vkeywitnesses(vkeys);
    ws.add_all_witnesses(signatures);
  }
  return CML.Transaction.new(tx.body(), ws, true, tx.auxiliary_data()).to_cbor_hex();
}
