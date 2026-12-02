import { paymentCredentialOf } from "@lucid-evolution/lucid";
import { z } from "zod";
import type { QrpayClient } from "../client.js";
import { err } from "../errors.js";
import { beginSpend, feeAddress, releaseSplit, walletPkh, orderUnit } from "./_common.js";
import { COLLATERAL_LOVELACE, executeTx, fromTx, parseParams, VALIDITY_SLACK_MS } from "./_prepare.js";

/**
 * The user confirms the fiat arrived, and the escrow pays the merchant in
 * the same transaction.
 *
 * This replaces markPaid + complete on the happy path: three transactions
 * per order instead of four, signed and paid for entirely by the user, with
 * no relayer holding a key to close the fourth.
 *
 * `merchantAddress` is a convenience, not a trust assumption. The datum
 * names the merchant by payment key hash only, so the caller supplies the
 * full bech32 address to pay — and the validator independently checks that
 * the payout lands on the datum's key hash, so a wrong address fails
 * validation rather than misdirecting funds. We check it here too, to fail
 * before the user is asked to sign.
 */
const Params = z.object({
  orderId: z.string(),
  /** The merchant's bech32 address, as recorded when they accepted. */
  merchantAddress: z.string().min(1),
});
export type ConfirmAndReleaseParams = z.input<typeof Params>;

export const confirmAndRelease = (client: QrpayClient) => {
  const prepare = (raw: ConfirmAndReleaseParams) =>
    parseParams(Params, raw).asyncAndThen((p) =>
      client.findOrderById(p.orderId).andThen((order) => {
        const expected = order.datum.merchant;
        if (!expected)
          return fromTx<never>(() =>
            Promise.reject(
              err("VALIDATION_ERROR", "order has no merchant yet — nothing to release"),
            ),
          );
        if (paymentCredentialOf(p.merchantAddress).hash !== expected)
          return fromTx<never>(() =>
            Promise.reject(
              err(
                "VALIDATION_ERROR",
                `merchantAddress does not match the order's merchant (${expected})`,
              ),
            ),
          );

        return fromTx(async () => {
          const user = await walletPkh(client.cfg.lucid);
          const now = Date.now();
          const { merchantUnits, feeUnits } = releaseSplit(order);
          let tx = beginSpend(client, order, "ConfirmAndRelease").pay.ToAddress(
            p.merchantAddress,
            { [orderUnit(order)]: merchantUnits },
          );
          // A zero fee gets no output — the validator does not ask for one,
          // and adding it would force a dust UTXO onto every release.
          if (feeUnits > 0n)
            tx = tx.pay.ToAddress(feeAddress(client), {
              [orderUnit(order)]: feeUnits,
            });
          return tx
            .addSignerKey(user)
            .validFrom(now - VALIDITY_SLACK_MS)
            .validTo(now + 5 * 60_000)
            .complete({ setCollateral: COLLATERAL_LOVELACE });
        });
      }),
    );

  const execute = (raw: ConfirmAndReleaseParams) => executeTx(prepare(raw));
  return { prepare, execute };
};
