import { z } from "zod";
import type { QrpayClient } from "../client.js";
import { OrderDatum } from "../types.js";
import { beginSpend, escrowValue, inlineDatum, walletPkh } from "./_common.js";
import { COLLATERAL_LOVELACE, executeTx, fromTx, parseParams, VALIDITY_SLACK_MS } from "./_prepare.js";

const Params = z.object({ orderId: z.string() });
export type RaiseDisputeParams = z.input<typeof Params>;

export const raiseDispute = (client: QrpayClient) => {
  const prepare = (raw: RaiseDisputeParams) =>
    parseParams(Params, raw).asyncAndThen((p) =>
      client.findOrderById(p.orderId).andThen((order) =>
        fromTx(async () => {
          const signer = await walletPkh(client.cfg.lucid);
          const now = Date.now();
          // Escalating starts a 48-hour clock. If nobody resolves the
          // dispute by then, TimeoutRefund returns the escrow to the
          // buyer with no signature from anyone — which is what makes
          // "worst case is delay, not loss" true of the one branch that
          // most needed it.
          //
          // The validator bounds this on BOTH sides, because each party
          // would game a different one: a later deadline suits a merchant
          // hunting for a proof, an earlier one a buyer who wants out.
          const RESOLVE_WINDOW_MS = 48 * 60 * 60 * 1000;
          const newDatum: typeof OrderDatum = {
            ...order.datum,
            status: "Disputed",
            resolve_deadline: BigInt(now + RESOLVE_WINDOW_MS),
          };
          return beginSpend(client, order, "RaiseDispute")
            .pay.ToContract(
              client.scriptAddress,
              inlineDatum(newDatum),
              escrowValue(client, order),
            )
            .addSignerKey(signer)
            // REQUIRED. The validator reads `now` from the validity
            // range to bound the clock above; without one `lower_bound`
            // fails and the script crashes rather than returning false.
            .validFrom(now - VALIDITY_SLACK_MS)
            .validTo(now + 5 * 60_000)
            .complete({ setCollateral: COLLATERAL_LOVELACE });
        }),
      ),
    );

  const execute = (raw: RaiseDisputeParams) => executeTx(prepare(raw));
  return { prepare, execute };
};
