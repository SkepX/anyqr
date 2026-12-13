import { z } from "zod";
import type { QrpayClient } from "../client.js";
import { OrderDatum } from "../types.js";
import { beginSpend, escrowValue, inlineDatum, walletPkh } from "./_common.js";
import {
  COLLATERAL_LOVELACE,
  executeTx,
  fromTx,
  parseParams,
  VALIDITY_SLACK_MS,
  validUntil,
} from "./_prepare.js";

const Params = z.object({ orderId: z.string() });
export type RaiseDisputeParams = z.input<typeof Params>;

export const raiseDispute = (client: QrpayClient) => {
  const prepare = (raw: RaiseDisputeParams) =>
    parseParams(Params, raw).asyncAndThen((p) =>
      client.findOrderById(p.orderId).andThen((order) =>
        fromTx(async () => {
          const signer = await walletPkh(client.cfg.lucid);
          const now = Date.now();
          // A dispute belongs to the window of the order's state: until the
          // complete deadline from Accepted, until the dispute deadline
          // from Paid. The validator reads the range's END against it.
          const window =
            order.datum.status === "Paid"
              ? Number(order.datum.dispute_deadline)
              : Number(order.datum.complete_deadline);
          const until = validUntil(now, window, "the window to dispute");
          // Escalating starts a 48-hour clock. If nobody resolves the
          // dispute by then, TimeoutRefund returns the escrow to the
          // buyer with no signature from anyone — which is what makes
          // "worst case is delay, not loss" true of the one branch that
          // most needed it.
          //
          // The validator bounds this on BOTH sides, because each party
          // would game a different one: a later deadline suits a merchant
          // hunting for a proof, an earlier one a buyer who wants out.
          // At least 48h after the range's end, at most 49h after its start.
          const RESOLVE_WINDOW_MS = 48 * 60 * 60 * 1000;
          const newDatum: typeof OrderDatum = {
            ...order.datum,
            status: "Disputed",
            resolve_deadline: BigInt(until + RESOLVE_WINDOW_MS),
          };
          return beginSpend(client, order, "RaiseDispute")
            .pay.ToContract(
              client.scriptAddress,
              inlineDatum(newDatum),
              escrowValue(client, order),
            )
            .addSignerKey(signer)
            // REQUIRED, both ends. The validator reads the window from
            // the end and the clock from both; an open range makes
            // `upper_bound` fail and the script crash.
            .validFrom(now - VALIDITY_SLACK_MS)
            .validTo(until)
            .complete({ setCollateral: COLLATERAL_LOVELACE });
        }),
      ),
    );

  const execute = (raw: RaiseDisputeParams) => executeTx(prepare(raw));
  return { prepare, execute };
};
