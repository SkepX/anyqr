import { paymentCredentialOf } from "@lucid-evolution/lucid";
import { errAsync } from "neverthrow";
import { z } from "zod";
import type { QrpayClient } from "../client.js";
import { err } from "../errors.js";
import { beginSpend, orderUnit } from "./_common.js";
import { completeFor, executeTx, fromTx, parseParams } from "./_prepare.js";

/**
 * An unresolved dispute times out, and the buyer is refunded in full.
 *
 * This is the branch that makes "worst case is delay, not loss" true for
 * the buyer: once `resolve_deadline` has passed with no ruling, the escrow
 * goes back to them with no signature from anyone. Without an action for
 * it the branch existed only on chain, and a buyer whose resolvers never
 * acted had no way to use it.
 *
 * Anyone may build it — it needs no signature, and can only pay the buyer —
 * so the buyer's own app, or anyone watching, can push it.
 *
 * `targetAddress` is the buyer's FULL address, for the same reason as in
 * resolveDispute: rebuilt from the datum's key hash it would be an
 * enterprise address their wallet does not list.
 */
const Params = z.object({
  orderId: z.string(),
  /** The buyer's full bech32 address. Must match the datum's key hash. */
  targetAddress: z.string().min(1),
});
export type TimeoutRefundParams = z.input<typeof Params>;

export const timeoutRefund = (client: QrpayClient) => {
  const prepare = (raw: TimeoutRefundParams) =>
    parseParams(Params, raw).asyncAndThen((p) =>
      client.findOrderById(p.orderId).andThen((order) => {
        if (order.datum.status !== "Disputed")
          return errAsync(err("VALIDATION_ERROR", "only a disputed order times out"));
        const deadline = Number(order.datum.resolve_deadline);
        if (Date.now() <= deadline)
          return errAsync(
            err("VALIDATION_ERROR", `the resolvers have until ${new Date(deadline).toISOString()}`),
          );
        let supplied: string;
        try {
          supplied = paymentCredentialOf(p.targetAddress).hash;
        } catch {
          return errAsync(err("VALIDATION_ERROR", "targetAddress is not a usable address"));
        }
        if (supplied !== order.datum.user)
          return errAsync(
            err("VALIDATION_ERROR", `targetAddress belongs to ${supplied}, but the buyer is ${order.datum.user}`),
          );
        const validTo = Date.now() + 5 * 60_000;
        return fromTx(async () =>
          completeFor(
            (lovelace) =>
              beginSpend(client, order, "TimeoutRefund")
                .pay.ToAddress(p.targetAddress, { lovelace, [orderUnit(order)]: order.datum.usdc_amount })
                // The validator reads the LOWER bound: strictly after the deadline.
                .validFrom(deadline + 1000)
                .validTo(validTo),
            order.utxo.assets.lovelace,
          ),
        );
      }),
    );

  const execute = (raw: TimeoutRefundParams) => executeTx(prepare(raw));
  return { prepare, execute };
};
