import type { TxBuilder, TxSignBuilder } from "@lucid-evolution/lucid";
import { Result, ResultAsync, ok, err as nerr, okAsync } from "neverthrow";
import type { z, ZodType } from "zod";
import { err, SdkError } from "../errors.js";

/** Validate params with a zod schema, returning a Result of the parsed output type. */
export const parseParams = <S extends ZodType>(
  schema: S,
  raw: unknown,
): Result<z.infer<S>, SdkError> => {
  const r = schema.safeParse(raw);
  return r.success
    ? ok(r.data)
    : nerr(err("VALIDATION_ERROR", r.error.message, r.error));
};

/** Wrap a promise-returning tx builder call with our Result type. */
export const fromTx = <T>(
  fn: () => Promise<T>,
  code: "TX_BUILD_FAILED" | "TX_SUBMIT_FAILED" = "TX_BUILD_FAILED",
): ResultAsync<T, SdkError> =>
  ResultAsync.fromPromise(fn(), (e) => err(code, String(e), e));

/** Sign + submit the prepared tx. */
export const submit = (
  tx: TxSignBuilder,
): ResultAsync<{ txHash: string }, SdkError> =>
  fromTx(async () => {
    const signed = await tx.sign.withWallet().complete();
    const hash = await signed.submit();
    return { txHash: hash };
  }, "TX_SUBMIT_FAILED");

/** Convenience: prepare → sign+submit. */
export const executeTx = (
  prepared: ResultAsync<TxSignBuilder, SdkError>,
): ResultAsync<{ txHash: string; tx: TxSignBuilder }, SdkError> =>
  prepared.andThen((tx) =>
    submit(tx).map((r) => ({ txHash: r.txHash, tx })),
  );

export { okAsync };

/**
 * How far back a transaction's validity window starts.
 *
 * NOT a style choice. A validity lower bound is a SLOT, and Lucid derives
 * it from wall-clock time — but the node validates against its own tip,
 * which lags real time by a variable amount. At 60 seconds this produced:
 *
 *   OutsideValidityIntervalUTxO
 *     invalidBefore = SlotNo 140433091
 *     current       = SlotNo 140433090
 *
 * One slot in the future: the transaction was rejected as not yet valid,
 * intermittently and only under load. Three minutes absorbs the lag.
 *
 * This used to say widening it could never be unsound, because validators
 * read "now" from this bound. That held only for transactions this SDK
 * built: anyone else could backdate the bound by days and act after any
 * deadline (review-v1, F-01). The validator now reads the lower bound only
 * for "a deadline has passed" and the upper bound for "not yet passed", so
 * the slack here can only make a transaction stricter on itself.
 */
export const VALIDITY_SLACK_MS = 180_000;

/** How far ahead a transaction's validity window ends, at most. */
export const VALIDITY_AHEAD_MS = 5 * 60_000;

/**
 * The end of a validity window that must close by `deadline`.
 *
 * The validator checks "still before the deadline" against the UPPER bound
 * (the latest the transaction can land), so near a deadline the window
 * shrinks to end at it. Throws when too little of it is left to land in.
 */
export const validUntil = (now: number, deadline: number, what: string): number => {
  const end = Math.min(now + VALIDITY_AHEAD_MS, deadline);
  if (end - now < 30_000)
    throw new Error(`${what} closed at ${new Date(deadline).toISOString()}`);
  return end;
};

/**
 * Collateral for every transaction that runs a script.
 *
 * Lucid's default is a flat 5 ADA, gathered from at most three of the
 * wallet's outputs. Every payout leaves a merchant a ~1.2 ADA output
 * carrying the stablecoin, so a working merchant's ADA ends up in small
 * pieces, and publishing a quote failed outright: "Selected 4 inputs as
 * collateral, but max collateral inputs is 3 to cover the 5000000 Lovelace
 * collateral" (found testing the desk in Chrome). The ledger asks for 150%
 * of the fee, under 1 ADA here, and Lucid still takes that when it is the
 * larger; 2 ADA keeps a wide margin and fits in fragmented wallets. Lucid
 * evaluates the scripts before signing, so collateral is only at risk if
 * the chain disagrees with that evaluation.
 */
export const COLLATERAL_LOVELACE = 2_000_000n;

/**
 * Complete a transaction that ends an order in one party's favour, built
 * by someone else: a ruling, built by a resolver, or a timed-out refund,
 * which anyone may push.
 *
 * Left to the defaults, the order's leftover ADA (the deposits the buyer
 * and merchant put in as the order moved) became the BUILDER's change. A
 * mainnet ruling was proposed that paid the refunded buyer 1.17 ADA and
 * the resolver who built it 1.88 ADA of that order's deposits. Now the
 * order alone pays, fee included, and the winner's one output carries
 * everything else: the builder pays and keeps nothing.
 *
 * TWO PASSES, because the fee is only known once built. Sending change to
 * the winner instead would be one pass, but Lucid returns collateral to
 * the change address too: a ruling that failed on chain would have handed
 * the builder's whole collateral coin to the winner (seen on Preprod). So
 * the first pass measures the fee with change going to the builder, and
 * the second pays the winner the order's ADA less that fee. The second is
 * one output smaller, so its own fee is a little lower, and the difference
 * (a few thousand lovelace) goes to the fee rather than to anyone.
 *
 * `build` must add the winner's output with exactly the lovelace it is
 * given. An order in either state holds well over that output's minimum
 * ADA plus a fee, so no wallet input is needed.
 */
export const completeFor = async (
  build: (winnerLovelace: bigint) => TxBuilder,
  orderLovelace: bigint,
) => {
  const opts = { setCollateral: COLLATERAL_LOVELACE, coinSelection: false } as const;
  const probe = await build(0n).complete(opts);
  const fee = probe.toTransaction().body().fee();
  return build(orderLovelace - fee).complete({ ...opts, includeLeftoverLovelaceAsFee: true });
};
