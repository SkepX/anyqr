import { Data } from "@lucid-evolution/lucid";

/**
 * Escrow order lifecycle. Field ORDER matches Aiken source order — the CBOR
 * layout depends on it. Don't reorder without updating the validator too.
 */

export const StatusSchema = Data.Enum([
  Data.Literal("Placed"),
  Data.Literal("Accepted"),
  Data.Literal("Paid"),
  Data.Literal("Disputed"),
]);
export type Status = Data.Static<typeof StatusSchema>;

export const OrderSchema = Data.Object({
  order_id: Data.Bytes(),
  user: Data.Bytes({ minLength: 28, maxLength: 28 }),
  merchant: Data.Nullable(Data.Bytes({ minLength: 28, maxLength: 28 })),
  merchant_pubkey: Data.Bytes(),
  usdc_policy: Data.Bytes(),
  usdc_name: Data.Bytes(),
  usdc_amount: Data.Integer(),
  fiat_currency: Data.Bytes(),
  fiat_amount: Data.Integer(),
  encrypted_payment_addr: Data.Bytes(),
  status: StatusSchema,
  accept_deadline: Data.Integer(),
  complete_deadline: Data.Integer(),
  dispute_deadline: Data.Integer(),
  admin: Data.Bytes({ minLength: 28, maxLength: 28 }),
  // Appended in the same order as the Aiken record — field position IS the
  // CBOR layout, and the redeemer-tags test asserts the two agree.
  merchant_aid: Data.Nullable(Data.Bytes()),
  max_order_usdc: Data.Nullable(Data.Integer()),
  fee_bps: Data.Integer(),
  fee_addr: Data.Bytes({ minLength: 28, maxLength: 28 }),
  /** Set by RaiseDispute; 0 otherwise. See the Aiken Order. */
  resolve_deadline: Data.Integer(),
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
  resolvers: Data.Array(Data.Bytes({ minLength: 28, maxLength: 28 })),
  resolver_threshold: Data.Integer(),
});
export type OrderDatum = Data.Static<typeof OrderSchema>;
export const OrderDatum = OrderSchema as unknown as OrderDatum;

/** Redeemer variants — must match Aiken `Action` constructor order. */
export const ActionSchema = Data.Enum([
  Data.Object({
    Accept: Data.Object({
      merchant: Data.Bytes({ minLength: 28, maxLength: 28 }),
      merchant_pubkey: Data.Bytes(),
      merchant_aid: Data.Bytes(),
      max_order_usdc: Data.Integer(),
    }),
  }),
  Data.Object({
    SetPaymentAddr: Data.Object({
      encrypted: Data.Bytes(),
    }),
  }),
  Data.Literal("MarkPaid"),
  Data.Literal("Complete"),
  Data.Literal("CancelUnaccepted"),
  Data.Literal("Refund"),
  Data.Literal("RaiseDispute"),
  Data.Object({
    Resolve: Data.Object({
      to_merchant: Data.Boolean(),
    }),
  }),
  // Appended last to match the Aiken declaration — a constructor's position
  // IS its on-chain tag, so this must stay at the end.
  Data.Literal("ConfirmAndRelease"),
  Data.Literal("TimeoutRefund"),
]);
export type Action = Data.Static<typeof ActionSchema>;
export const Action = ActionSchema as unknown as Action;
