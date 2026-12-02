import { Data, paymentCredentialOf } from "@lucid-evolution/lucid";
import type { LucidEvolution, TxBuilder } from "@lucid-evolution/lucid";
import type { QrpayClient, StoredOrder } from "../client.js";
import { OrderDatum, Action } from "../types.js";
import { MESSAGE_LABEL, messageMetadata, stepOfRedeemer } from "../tag.js";

/** Compute my wallet's payment key hash. */
export const walletPkh = async (lucid: LucidEvolution): Promise<string> => {
  const addr = await lucid.wallet().address();
  return paymentCredentialOf(addr).hash;
};

/**
 * Build the base of a script-spending tx: collect the escrow UTXO with a
 * redeemer, attach the validator, and tag the transaction.
 *
 * The tag is attached HERE, not in each action, and its step is derived
 * from the redeemer rather than passed in. That makes it structurally
 * impossible to publish an escrow transaction that is either untagged or
 * tagged as something other than what it actually does — which matters,
 * because an untagged transaction is an uncountable one.
 */
/**
 * Actions that end an order, and must therefore burn its token.
 *
 * Derived from the flow step rather than listed by hand: a step that pays
 * out or returns the escrow leaves no continuing output, so the token has
 * nowhere to live. Burning is handled HERE, in the one function every
 * spend goes through, because a terminal action that forgot to burn would
 * leave a token with no order behind it — and the validator would reject
 * the transaction, which is a bug found late rather than not written.
 */
const TERMINAL_STEPS = new Set([
  "complete",
  "cancel",
  "refund",
  "confirm-release",
  "resolve",
  "timeout-refund",
]);

export const beginSpend = (
  client: QrpayClient,
  order: StoredOrder,
  redeemer: typeof Action,
  /** Message lines after the order id; see `messageMetadata`. */
  extraLines: readonly string[] = [],
): TxBuilder => {
  const step = stepOfRedeemer(redeemer);
  const meta = messageMetadata(step, order.datum.order_id, extraLines);
  type Meta = Parameters<TxBuilder["attachMetadata"]>[1];
  let tx = client.cfg.lucid
    .newTx()
    .collectFrom([order.utxo], Data.to(redeemer, Action))
    .attachMetadata(MESSAGE_LABEL, meta as unknown as Meta);

  // Read the validator from chain if it has been published, otherwise
  // carry it. `readFrom` adds a REFERENCE input: the UTxO is not spent,
  // so one publication serves every order forever, and the 5,804 bytes
  // of script stop being re-transmitted in every transaction.
  tx = client.cfg.escrowRef
    ? tx.readFrom([client.cfg.escrowRef])
    : tx.attach.SpendingValidator(client.cfg.validator);

  if (!TERMINAL_STEPS.has(step)) return tx;

  // A terminal step also burns the order token. The policy is the same
  // script, so the same reference serves it — attaching it again would
  // put the bytes back and undo the saving.
  const tokenUnit = client.scriptHash + order.datum.order_id;
  const burning = tx.mintAssets({ [tokenUnit]: -1n }, Data.void());
  return client.cfg.escrowRef
    ? burning
    : burning.attach.MintingPolicy(client.cfg.validator);
};

/**
 * Continue-output value: the locked stablecoin AND the order token.
 *
 * The token has to travel with the escrow, or the next spend finds a UTxO
 * with no token and the validator refuses it — correctly, since a UTxO at
 * this address without a token was never vetted by the minting policy.
 * Every continuing branch uses this, so the token cannot be dropped by
 * forgetting it in one of them.
 */
/**
 * The coin THIS order locked, from its datum.
 *
 * Not `client.usdcUnit`, which is only the app's default: an escrow can
 * accept several stablecoins, and the validator pays out in the order's
 * own. Paying a USDCx order in USDM would be the right amount of the wrong
 * coin, and refused.
 */
export const orderUnit = (order: StoredOrder): string =>
  order.datum.usdc_policy + order.datum.usdc_name;

export const escrowValue = (client: QrpayClient, order: StoredOrder) => ({
  [orderUnit(order)]: order.datum.usdc_amount,
  [client.scriptHash + order.datum.order_id]: 1n,
});

/** Encode a new datum as inline. */
export const inlineDatum = (order: typeof OrderDatum) => ({
  kind: "inline" as const,
  value: Data.to(order, OrderDatum),
});

/**
 * How a release splits: what the merchant takes, and what the fee address
 * takes.
 *
 * Mirrors `fee_of`/`merchant_share` in the validator, including the
 * truncating division — so the remainder stays with the merchant and a
 * transaction built here cannot be a unit short of what the script demands.
 */
export const releaseSplit = (order: StoredOrder) => {
  const total = order.datum.usdc_amount;
  const fee = (total * order.datum.fee_bps) / 10_000n; // bigint: truncates
  return { merchantUnits: total - fee, feeUnits: fee };
};

/**
 * Where the fee is paid.
 *
 * The configured address verbatim, NOT an address rebuilt from the datum's
 * key hash. The validator checks only the payment credential, so a bare
 * enterprise address derived from that hash passes validation — and then
 * the fee sits at an address the holder's wallet never derived and does not
 * list, spendable but invisible. Observed on Preprod before this changed.
 *
 * With no fee configured there is no fee to pay, and callers check that
 * before asking.
 */
export const feeAddress = (client: QrpayClient): string => {
  const addr = client.cfg.fee?.address;
  if (!addr) throw new Error("no fee address configured");
  return addr;
};

/** The key hash the datum records for the fee address. */
export const feePkh = (client: QrpayClient): string =>
  client.cfg.fee ? paymentCredentialOf(client.cfg.fee.address).hash : client.cfg.adminPkh;
