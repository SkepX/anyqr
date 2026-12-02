import { z } from "zod";
import type { QrpayClient } from "../client.js";
/**
 * Resolvers end a dispute, paying one side in full.
 *
 * THE SIGNERS ARE NAMED UP FRONT. The validator counts distinct resolver
 * signatures against the order's threshold, and a Cardano transaction
 * cannot take "any two of these three": every key it names as a required
 * signer must sign, and it names them before anyone signs. So the resolver
 * who builds this lists everyone who has agreed, signs partially, and the
 * transaction travels to the others — see resolution.ts. The set is checked
 * against the order's OWN `resolvers` and threshold, the ones the validator
 * reads, not against whatever the app is configured with today.
 *
 * THE EVIDENCE IS COMMITTED. The tag's fourth line carries the SHA-256 of
 * the evidence record the resolvers ruled on. Their signatures cover it, so
 * a ruling cannot later be attached to evidence it did not see.
 *
 * IT STAYS VALID FOR A DAY by default, because the next resolver may be
 * asleep. Resolve has no deadline of its own in the validator; the order's
 * `resolve_deadline` only opens TimeoutRefund to the buyer, and whichever
 * lands first ends the order.
 *
 * `targetAddress` is REQUIRED, and it is the full bech32 address of the
 * winner — not something rebuilt from the datum's key hash. Rebuilding it
 * produced an ENTERPRISE address: right payment credential, no stake
 * credential, and absent from the winner's wallet, which lists only the
 * addresses it derived. An arbitrated refund landed where the person
 * refunded could not see it. Observed on Preprod. The validator still
 * checks the payout reaches the datum's key hash, so a wrong address fails
 * validation; the check below only makes it fail before anyone signs.
 */
declare const Params: z.ZodObject<{
    orderId: z.ZodString;
    toMerchant: z.ZodBoolean;
    /** The winner's full bech32 address. Must match the datum's key hash. */
    targetAddress: z.ZodString;
    /**
     * Payment key hashes of every resolver who will sign, the builder
     * included. Defaults to the builder alone, which suits only an order
     * whose threshold is 1.
     */
    signers: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    /** SHA-256 hex of the evidence record; absent means no proof was made. */
    evidenceHash: z.ZodOptional<z.ZodString>;
    /** How long the others have to co-sign, ms. */
    validForMs: z.ZodDefault<z.ZodNumber>;
}, "strip", z.ZodTypeAny, {
    orderId: string;
    toMerchant: boolean;
    targetAddress: string;
    validForMs: number;
    signers?: string[] | undefined;
    evidenceHash?: string | undefined;
}, {
    orderId: string;
    toMerchant: boolean;
    targetAddress: string;
    signers?: string[] | undefined;
    evidenceHash?: string | undefined;
    validForMs?: number | undefined;
}>;
export type ResolveDisputeParams = z.input<typeof Params>;
export declare const resolveDispute: (client: QrpayClient) => {
    prepare: (raw: ResolveDisputeParams) => import("neverthrow").ResultAsync<import("@lucid-evolution/lucid").TxSignBuilder, import("../errors.js").SdkError>;
    execute: (raw: ResolveDisputeParams) => import("neverthrow").ResultAsync<{
        txHash: string;
        tx: import("@lucid-evolution/lucid").TxSignBuilder;
    }, import("../errors.js").SdkError>;
};
export {};
//# sourceMappingURL=resolveDispute.d.ts.map