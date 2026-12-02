import { Data } from "@lucid-evolution/lucid";
/**
 * Escrow order lifecycle. Field ORDER matches Aiken source order — the CBOR
 * layout depends on it. Don't reorder without updating the validator too.
 */
export declare const StatusSchema: import("@lucid-evolution/lucid").TUnion<(import("@lucid-evolution/lucid").TLiteral<"Placed"> | import("@lucid-evolution/lucid").TLiteral<"Accepted"> | import("@lucid-evolution/lucid").TLiteral<"Paid"> | import("@lucid-evolution/lucid").TLiteral<"Disputed">)[]>;
export type Status = Data.Static<typeof StatusSchema>;
export declare const OrderSchema: import("@lucid-evolution/lucid").TObject<{
    order_id: import("@lucid-evolution/lucid").TUnsafe<string>;
    user: import("@lucid-evolution/lucid").TUnsafe<string>;
    merchant: import("@lucid-evolution/lucid").TUnsafe<string | null>;
    merchant_pubkey: import("@lucid-evolution/lucid").TUnsafe<string>;
    usdc_policy: import("@lucid-evolution/lucid").TUnsafe<string>;
    usdc_name: import("@lucid-evolution/lucid").TUnsafe<string>;
    usdc_amount: import("@lucid-evolution/lucid").TUnsafe<bigint>;
    fiat_currency: import("@lucid-evolution/lucid").TUnsafe<string>;
    fiat_amount: import("@lucid-evolution/lucid").TUnsafe<bigint>;
    encrypted_payment_addr: import("@lucid-evolution/lucid").TUnsafe<string>;
    status: import("@lucid-evolution/lucid").TUnion<(import("@lucid-evolution/lucid").TLiteral<"Placed"> | import("@lucid-evolution/lucid").TLiteral<"Accepted"> | import("@lucid-evolution/lucid").TLiteral<"Paid"> | import("@lucid-evolution/lucid").TLiteral<"Disputed">)[]>;
    accept_deadline: import("@lucid-evolution/lucid").TUnsafe<bigint>;
    complete_deadline: import("@lucid-evolution/lucid").TUnsafe<bigint>;
    dispute_deadline: import("@lucid-evolution/lucid").TUnsafe<bigint>;
    admin: import("@lucid-evolution/lucid").TUnsafe<string>;
    merchant_aid: import("@lucid-evolution/lucid").TUnsafe<string | null>;
    max_order_usdc: import("@lucid-evolution/lucid").TUnsafe<bigint | null>;
    fee_bps: import("@lucid-evolution/lucid").TUnsafe<bigint>;
    fee_addr: import("@lucid-evolution/lucid").TUnsafe<string>;
    /** Set by RaiseDispute; 0 otherwise. See the Aiken Order. */
    resolve_deadline: import("@lucid-evolution/lucid").TUnsafe<bigint>;
    /**
     * Keys that may settle a dispute, and how many must sign.
     *
     * Supersedes `admin`, which stays above only so field position — and so
     * the CBOR layout — remains append-only. The validator no longer reads
     * it, so holding that key alone settles nothing.
     *
     * The validator refuses a threshold below 1, a threshold larger than
     * the list, and duplicate resolvers: [A, A, B] at a threshold of 2 is a
     * 1-of-3 that reads as a 2-of-3.
     */
    resolvers: import("@lucid-evolution/lucid").TArray<import("@lucid-evolution/lucid").TUnsafe<string>>;
    resolver_threshold: import("@lucid-evolution/lucid").TUnsafe<bigint>;
}>;
export type OrderDatum = Data.Static<typeof OrderSchema>;
export declare const OrderDatum: OrderDatum;
/** Redeemer variants — must match Aiken `Action` constructor order. */
export declare const ActionSchema: import("@lucid-evolution/lucid").TUnion<(import("@lucid-evolution/lucid").TObject<{
    Accept: import("@lucid-evolution/lucid").TObject<{
        merchant: import("@lucid-evolution/lucid").TUnsafe<string>;
        merchant_pubkey: import("@lucid-evolution/lucid").TUnsafe<string>;
        merchant_aid: import("@lucid-evolution/lucid").TUnsafe<string>;
        max_order_usdc: import("@lucid-evolution/lucid").TUnsafe<bigint>;
    }>;
}> | import("@lucid-evolution/lucid").TObject<{
    SetPaymentAddr: import("@lucid-evolution/lucid").TObject<{
        encrypted: import("@lucid-evolution/lucid").TUnsafe<string>;
    }>;
}> | import("@lucid-evolution/lucid").TLiteral<"MarkPaid"> | import("@lucid-evolution/lucid").TLiteral<"Complete"> | import("@lucid-evolution/lucid").TLiteral<"CancelUnaccepted"> | import("@lucid-evolution/lucid").TLiteral<"Refund"> | import("@lucid-evolution/lucid").TLiteral<"RaiseDispute"> | import("@lucid-evolution/lucid").TObject<{
    Resolve: import("@lucid-evolution/lucid").TObject<{
        to_merchant: import("@lucid-evolution/lucid").TUnsafe<boolean>;
    }>;
}> | import("@lucid-evolution/lucid").TLiteral<"ConfirmAndRelease"> | import("@lucid-evolution/lucid").TLiteral<"TimeoutRefund">)[]>;
export type Action = Data.Static<typeof ActionSchema>;
export declare const Action: Action;
//# sourceMappingURL=types.d.ts.map