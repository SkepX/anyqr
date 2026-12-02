/** Serializable order shape used by /api/orders/* and consumed by the UI. */
export interface WireOrder {
  orderId: string;
  txHash: string;
  outputIndex: number;
  user: string;
  merchant: string | null;
  merchantPubkey: string;
  usdcAmount: string;
  fiatCurrency: string;
  fiatAmount: string;
  encryptedPaymentAddr: string;
  /**
   * On-chain status, or "Settled" for an order whose UTxO is gone — it was
   * released, completed, cancelled, refunded or resolved. `outcome` on a
   * ChainOrder says which.
   */
  status: "Placed" | "Accepted" | "Paid" | "Disputed" | "Settled";
  /** True when the order exists only in the off-chain registry so far —
   *  the place tx was submitted but Blockfrost hasn't indexed it yet.
   *  Shown to merchants immediately; accepting waits for indexing. */
  pending?: boolean;
  acceptDeadline: number;
  completeDeadline: number;
  disputeDeadline: number;
  /**
   * Who may settle this order's dispute, and how many must sign. Read from
   * the order's own datum — the set the validator checks — never from the
   * app's current configuration, which only governs new orders.
   */
  resolvers: string[];
  resolverThreshold: number;
  /** After this, an unresolved dispute refunds the buyer. 0 if never disputed. */
  resolveDeadline: number;
  /** The coin this order locked — one of the escrow's listed stablecoins. */
  stablecoin: { policyId: string; assetName: string };
  /** anyqr's fee on this order, fixed when it was placed; taken at release. */
  feeBps?: number;
  // Off-chain metadata (populated when the order was placed via this app)
  paymentAddress?: string | null;
  payeeName?: string | null;
  buyerConfirmed?: number | null;
  merchantPaid?: number | null;
  placeTxHash?: string | null;
  acceptTxHash?: string | null;
  buyerConfirmedTxHash?: string | null;
  completeTxHash?: string | null;
}
