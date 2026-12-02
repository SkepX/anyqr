import { z } from "zod";
import type { QrpayClient } from "../client.js";
import { OrderDatum } from "../types.js";
import { beginSpend, escrowValue, inlineDatum, walletPkh } from "./_common.js";
import { COLLATERAL_LOVELACE, executeTx, fromTx, parseParams, VALIDITY_SLACK_MS } from "./_prepare.js";

/**
 * The merchant's fallback: they sent the cash and the user has gone quiet.
 *
 * A present user never comes through here — `confirmAndRelease` pays the
 * merchant inside their confirmation. So the dispute window this opens is
 * the only thing protecting a user from a merchant who claims to have paid
 * and has not, and the bounds below are the validator's, not a preference:
 * at least 15 minutes so a person can notice and dispute, at most 24 hours
 * so a long window cannot lock the merchant's capital indefinitely.
 *
 * These used to allow one minute, which the validator now rejects — the SDK
 * would happily build a transaction that could not settle.
 */
const MIN_WINDOW_MIN = 15;
const MAX_WINDOW_MIN = 24 * 60;

const Params = z.object({
  orderId: z.string(),
  /** Minutes of dispute window. The validator enforces 15 to 1440. */
  disputeWindowMin: z
    .number()
    .int()
    .min(MIN_WINDOW_MIN)
    .max(MAX_WINDOW_MIN)
    .default(MIN_WINDOW_MIN),
});
export type MarkPaidParams = z.input<typeof Params>;

export const markPaid = (client: QrpayClient) => {
  const prepare = (raw: MarkPaidParams) =>
    parseParams(Params, raw).asyncAndThen((p) =>
      client.findOrderById(p.orderId).andThen((order) =>
        fromTx(async () => {
          const signer = await walletPkh(client.cfg.lucid);
          const now = Date.now();
          const newDatum: typeof OrderDatum = {
            ...order.datum,
            status: "Paid",
            dispute_deadline: BigInt(now + p.disputeWindowMin * 60_000),
          };
          return beginSpend(client, order, "MarkPaid")
            .pay.ToContract(
              client.scriptAddress,
              inlineDatum(newDatum),
              escrowValue(client, order),
            )
            .addSignerKey(signer)
            .validFrom(now - VALIDITY_SLACK_MS)
            .validTo(now + 5 * 60_000)
            .complete({ setCollateral: COLLATERAL_LOVELACE });
        }),
      ),
    );

  const execute = (raw: MarkPaidParams) => executeTx(prepare(raw));
  return { prepare, execute };
};
