import { z } from "zod";
import type { QrpayClient } from "../client.js";
import { OrderDatum } from "../types.js";
import { beginSpend, escrowValue, inlineDatum, walletPkh } from "./_common.js";
import { COLLATERAL_LOVELACE, executeTx, fromTx, parseParams } from "./_prepare.js";
import { isQb64 } from "../identity/cesr.js";

const Params = z.object({
  orderId: z.string(),
  merchantPublicKey: z.string().regex(/^[0-9a-f]+$/i),
  /**
   * The merchant's KERI AID, CESR qb64. Recorded in the datum so an order
   * is tied to a verifiable identity rather than a bare key hash.
   */
  merchantAid: z.string().refine(isQb64, {
    message: "merchantAid must be a KERI AID in CESR qb64",
  }),
  /**
   * The largest order, in USDC units, this merchant is willing to take.
   *
   * Self-declared: it stops a merchant accepting something bigger than
   * they meant to. It is NOT a reputation check — enforcing a
   * reputation-derived ceiling needs the identity record as a reference
   * input, which is still to come.
   */
  maxOrderUsdc: z.bigint().positive(),
});
export type AcceptOrderParams = z.input<typeof Params>;

export const acceptOrder = (client: QrpayClient) => {
  const prepare = (raw: AcceptOrderParams) =>
    parseParams(Params, raw).asyncAndThen((p) =>
      client.findOrderById(p.orderId).andThen((order) =>
        fromTx(async () => {
          const merchant = await walletPkh(client.cfg.lucid);
          if (p.maxOrderUsdc < order.datum.usdc_amount)
            throw new Error(
              `this order is ${order.datum.usdc_amount} units, above the ${p.maxOrderUsdc} ceiling you declared`,
            );
          // The AID travels as its ASCII bytes: the datum field is a
          // ByteArray, and qb64 is already a safe ASCII alphabet.
          const aidHex = Buffer.from(p.merchantAid, "ascii").toString("hex");
          const newDatum: typeof OrderDatum = {
            ...order.datum,
            merchant,
            merchant_pubkey: p.merchantPublicKey,
            merchant_aid: aidHex,
            max_order_usdc: p.maxOrderUsdc,
            status: "Accepted",
          };
          return beginSpend(client, order, {
            Accept: {
              merchant,
              merchant_pubkey: p.merchantPublicKey,
              merchant_aid: aidHex,
              max_order_usdc: p.maxOrderUsdc,
            },
          })
            .pay.ToContract(
              client.scriptAddress,
              inlineDatum(newDatum),
              escrowValue(client, order),
            )
            .addSignerKey(merchant)
            .validFrom(Date.now() - 60_000)
            .validTo(Number(order.datum.accept_deadline) - 1000)
            .complete({ setCollateral: COLLATERAL_LOVELACE });
        }),
      ),
    );

  const execute = (raw: AcceptOrderParams) => executeTx(prepare(raw));
  return { prepare, execute };
};
