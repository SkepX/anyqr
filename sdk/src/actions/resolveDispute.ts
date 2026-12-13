import { paymentCredentialOf } from "@lucid-evolution/lucid";
import { errAsync } from "neverthrow";
import { z } from "zod";
import type { QrpayClient } from "../client.js";
import { err } from "../errors.js";
import { signerSetProblem } from "../resolution.js";
import { beginSpend, walletPkh, orderUnit } from "./_common.js";
import { completeFor, executeTx, fromTx, parseParams } from "./_prepare.js";

/** How long co-signers get by default, and at most. */
const DEFAULT_VALID_MS = 24 * 60 * 60 * 1000;
const MAX_VALID_MS = 48 * 60 * 60 * 1000;

/**
 * Resolvers end a dispute, paying one side in full.
 *
 * THE SIGNERS ARE NAMED UP FRONT. The validator counts distinct resolver
 * signatures against the order's threshold, and a Cardano transaction
 * cannot take "any two of these three": every key it names as a required
 * signer must sign, and it names them before anyone signs. So the resolver
 * who builds this lists everyone who has agreed, signs partially, and the
 * transaction travels to the others — see resolution.ts. The set is checked
 * against the order's OWN `resolvers` and threshold, the ones the validator
 * reads, not against whatever the app is configured with today.
 *
 * THE EVIDENCE IS COMMITTED. The tag's fourth line carries the SHA-256 of
 * the evidence record the resolvers ruled on. Their signatures cover it, so
 * a ruling cannot later be attached to evidence it did not see.
 *
 * IT STAYS VALID FOR A DAY by default, because the next resolver may be
 * asleep. Resolve has no deadline of its own in the validator; the order's
 * `resolve_deadline` only opens TimeoutRefund to the buyer, and whichever
 * lands first ends the order.
 *
 * `targetAddress` is REQUIRED, and it is the full bech32 address of the
 * winner — not something rebuilt from the datum's key hash. Rebuilding it
 * produced an ENTERPRISE address: right payment credential, no stake
 * credential, and absent from the winner's wallet, which lists only the
 * addresses it derived. An arbitrated refund landed where the person
 * refunded could not see it. Observed on Preprod. The validator still
 * checks the payout reaches the datum's key hash, so a wrong address fails
 * validation; the check below only makes it fail before anyone signs.
 */
const Params = z.object({
  orderId: z.string(),
  toMerchant: z.boolean(),
  /** The winner's full bech32 address. Must match the datum's key hash. */
  targetAddress: z.string().min(1),
  /**
   * Payment key hashes of every resolver who will sign, the builder
   * included. Defaults to the builder alone, which suits only an order
   * whose threshold is 1.
   */
  signers: z.array(z.string().regex(/^[0-9a-fA-F]{56}$/)).optional(),
  /** SHA-256 hex of the evidence record; absent means no proof was made. */
  evidenceHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  /** How long the others have to co-sign, ms. */
  validForMs: z.number().int().positive().max(MAX_VALID_MS).default(DEFAULT_VALID_MS),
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
          const signers = p.signers ?? [await walletPkh(client.cfg.lucid)];
          const problem = signerSetProblem(
            signers,
            order.datum.resolvers,
            Number(order.datum.resolver_threshold),
          );
          if (problem) throw new Error(problem);

          const validTo = Date.now() + p.validForMs;
          return completeFor((lovelace) => {
            let tx = beginSpend(
              client,
              order,
              { Resolve: { to_merchant: p.toMerchant } },
              [p.evidenceHash ?? "no-evidence"],
            )
              .pay.ToAddress(p.targetAddress, {
                lovelace,
                [orderUnit(order)]: order.datum.usdc_amount,
              })
              .validTo(validTo);
            for (const k of signers) tx = tx.addSignerKey(k.toLowerCase());
            return tx;
          }, order.utxo.assets.lovelace);
        });
      }),
    );

  const execute = (raw: ResolveDisputeParams) => executeTx(prepare(raw));
  return { prepare, execute };
};
