import { z } from "zod";
import type { QrpayClient } from "../client.js";
import { OrderDatum } from "../types.js";
import { beginSpend, escrowValue, inlineDatum, walletPkh } from "./_common.js";
import { COLLATERAL_LOVELACE, executeTx, fromTx, parseParams } from "./_prepare.js";

const Params = z.object({
  orderId: z.string(),
  /** ECIES ciphertext of the payment address (hex). */
  encrypted: z.string().regex(/^[0-9a-f]+$/i),
});
export type SetPaymentAddrParams = z.input<typeof Params>;

export const setPaymentAddr = (client: QrpayClient) => {
  const prepare = (raw: SetPaymentAddrParams) =>
    parseParams(Params, raw).asyncAndThen((p) =>
      client.findOrderById(p.orderId).andThen((order) =>
        fromTx(async () => {
          const userPkh = await walletPkh(client.cfg.lucid);
          const newDatum: typeof OrderDatum = {
            ...order.datum,
            encrypted_payment_addr: p.encrypted,
          };
          return beginSpend(client, order, {
            SetPaymentAddr: { encrypted: p.encrypted },
          })
            .pay.ToContract(
              client.scriptAddress,
              inlineDatum(newDatum),
              escrowValue(client, order),
            )
            .addSignerKey(userPkh)
            .complete({ setCollateral: COLLATERAL_LOVELACE });
        }),
      ),
    );

  const execute = (raw: SetPaymentAddrParams) => executeTx(prepare(raw));
  return { prepare, execute };
};
