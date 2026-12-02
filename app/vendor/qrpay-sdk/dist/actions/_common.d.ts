import type { LucidEvolution, TxBuilder } from "@lucid-evolution/lucid";
import type { QrpayClient, StoredOrder } from "../client.js";
import { OrderDatum, Action } from "../types.js";
/** Compute my wallet's payment key hash. */
export declare const walletPkh: (lucid: LucidEvolution) => Promise<string>;
export declare const beginSpend: (client: QrpayClient, order: StoredOrder, redeemer: typeof Action, 
/** Message lines after the order id; see `messageMetadata`. */
extraLines?: readonly string[]) => TxBuilder;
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
export declare const orderUnit: (order: StoredOrder) => string;
export declare const escrowValue: (client: QrpayClient, order: StoredOrder) => {
    [x: string]: bigint;
};
/** Encode a new datum as inline. */
export declare const inlineDatum: (order: typeof OrderDatum) => {
    kind: "inline";
    value: string;
};
/**
 * How a release splits: what the merchant takes, and what the fee address
 * takes.
 *
 * Mirrors `fee_of`/`merchant_share` in the validator, including the
 * truncating division — so the remainder stays with the merchant and a
 * transaction built here cannot be a unit short of what the script demands.
 */
export declare const releaseSplit: (order: StoredOrder) => {
    merchantUnits: bigint;
    feeUnits: bigint;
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
export declare const feeAddress: (client: QrpayClient) => string;
/** The key hash the datum records for the fee address. */
export declare const feePkh: (client: QrpayClient) => string;
//# sourceMappingURL=_common.d.ts.map