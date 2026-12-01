import { paymentCredentialOf } from "@lucid-evolution/lucid";
import { errAsync } from "neverthrow";
import { z } from "zod";
import type { QrpayClient } from "../client.js";
import { err } from "../errors.js";
import { beginSpend, walletPkh } from "./_common.js";
import { executeTx, fromTx, parseParams } from "./_prepare.js";

/**
 * The admin ends a dispute, paying one side in full.
 *
 * `targetAddress` is REQUIRED, and it is the full bech32 address of the
 * winner — not something rebuilt from the datum's key hash.
 *
 * This used to derive the address with `credentialToAddress(network, {type:
 * "Key", hash})`, which produces an ENTERPRISE address: the right payment
 * credential, no stake credential. The validator checks only the payment
 * credential, so it validated and the funds were genuinely the winner's —
 * but a wallet lists the addresses it derived, and an enterprise address it
 * never derived does not appear in its balance. An arbitrated refund landed
 * somewhere the person refunded could not see. Observed on Preprod.
 *
 * Supplying the address is safe: the validator independently checks the
 * payout reaches the datum's key hash, so a wrong address fails validation
 * rather than misdirecting the escrow. The check below is only so it fails
 * before the admin is asked to sign.
 */
const Params = z.object({
  orderId: z.string(),
  toMerchant: z.boolean(),
  /** The winner's full bech32 address. Must match the datum's key hash. */
  targetAddress: z.string().min(1),
});
export type ResolveDisputeParams = z.input<typeof Params>;

export const resolveDispute = (client: QrpayClient) => {
  const prepare = (raw: ResolveDisputeParams) =>
    parseParams(Params, raw).asyncAndThen((p) =>
      client.findOrderById(p.orderId).andThen((order) => {
        const target = p.toMerchant ? order.datum.merchant : order.datum.user;
        if (!target)
          return errAsync(err("VALIDATION_ERROR", "no merchant on this order"));

        let supplied: string;
        try {
          supplied = paymentCredentialOf(p.targetAddress).hash;
        } catch {
          return errAsync(
            err("VALIDATION_ERROR", `targetAddress is not a usable address`),
          );
        }
        if (supplied !== target)
          return errAsync(
            err(
              "VALIDATION_ERROR",
              `targetAddress belongs to ${supplied}, but this order's ${
                p.toMerchant ? "merchant" : "buyer"
              } is ${target}`,
            ),
          );

        return fromTx(async () => {
          const admin = await walletPkh(client.cfg.lucid);
          return beginSpend(client, order, {
            Resolve: { to_merchant: p.toMerchant },
          })
            .pay.ToAddress(p.targetAddress, {
              [client.usdcUnit]: order.datum.usdc_amount,
            })
            .addSignerKey(admin)
            .complete();
        });
      }),
    );

  const execute = (raw: ResolveDisputeParams) => executeTx(prepare(raw));
  return { prepare, execute };
};
