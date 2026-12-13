import { z } from "zod";
import type { QrpayClient } from "../client.js";
import { OrderDatum } from "../types.js";
import { beginSpend, escrowValue, inlineDatum, walletPkh } from "./_common.js";
import {
  COLLATERAL_LOVELACE,
  executeTx,
  fromTx,
  parseParams,
  VALIDITY_AHEAD_MS,
  VALIDITY_SLACK_MS,
} from "./_prepare.js";

/**
 * The merchant's fallback: they sent the cash and the user has gone quiet.
 *
 * A present user never comes through here — `confirmAndRelease` pays the
 * merchant inside their confirmation. So the dispute window this opens is
 * the only thing protecting a user from a merchant who claims to have paid
 * and has not, and the bounds below are the validator's, not a preference:
 * at least 15 minutes after the latest the transaction can land, so a
 * person can notice and dispute, and at most 30 after the earliest, so a
 * long window cannot park the merchant's capital.
 *
 * With the window's start three minutes back and its end five ahead, a
 * window of up to 22 minutes fits under that ceiling.
 */
const MIN_WINDOW_MIN = 15;
const MAX_WINDOW_MIN = 22;

const Params = z.object({
  orderId: z.string(),
  /** Minutes of dispute window, from the end of the validity range. 15 to 22. */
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
          // The window is measured from the latest this can land.
          const until = now + VALIDITY_AHEAD_MS;
          const newDatum: typeof OrderDatum = {
            ...order.datum,
            status: "Paid",
            dispute_deadline: BigInt(until + p.disputeWindowMin * 60_000),
          };
          return beginSpend(client, order, "MarkPaid")
            .pay.ToContract(
              client.scriptAddress,
              inlineDatum(newDatum),
              escrowValue(client, order),
            )
            .addSignerKey(signer)
            .validFrom(now - VALIDITY_SLACK_MS)
            .validTo(until)
            .complete({ setCollateral: COLLATERAL_LOVELACE });
        }),
      ),
    );

  const execute = (raw: MarkPaidParams) => executeTx(prepare(raw));
  return { prepare, execute };
};
