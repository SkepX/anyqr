import { z } from "zod";
import type { QrpayClient } from "../client.js";
declare const Params: z.ZodObject<{
    orderId: z.ZodString;
    merchantPublicKey: z.ZodString;
    /**
     * The merchant's KERI AID, CESR qb64. Recorded in the datum so an order
     * is tied to a verifiable identity rather than a bare key hash.
     */
    merchantAid: z.ZodEffects<z.ZodString, string, string>;
    /**
     * The largest order, in USDC units, this merchant is willing to take.
     *
     * Self-declared: it stops a merchant accepting something bigger than
     * they meant to. It is NOT a reputation check — enforcing a
     * reputation-derived ceiling needs the identity record as a reference
     * input, which is still to come.
     */
    maxOrderUsdc: z.ZodBigInt;
}, "strip", z.ZodTypeAny, {
    orderId: string;
    merchantPublicKey: string;
    merchantAid: string;
    maxOrderUsdc: bigint;
}, {
    orderId: string;
    merchantPublicKey: string;
    merchantAid: string;
    maxOrderUsdc: bigint;
}>;
export type AcceptOrderParams = z.input<typeof Params>;
export declare const acceptOrder: (client: QrpayClient) => {
    prepare: (raw: AcceptOrderParams) => import("neverthrow").ResultAsync<import("@lucid-evolution/lucid").TxSignBuilder, import("../errors.js").SdkError>;
    execute: (raw: AcceptOrderParams) => import("neverthrow").ResultAsync<{
        txHash: string;
        tx: import("@lucid-evolution/lucid").TxSignBuilder;
    }, import("../errors.js").SdkError>;
};
export {};
//# sourceMappingURL=acceptOrder.d.ts.map