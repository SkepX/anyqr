import { ResultAsync, ok, err as nerr, okAsync } from "neverthrow";
import { err } from "../errors.js";
/** Validate params with a zod schema, returning a Result of the parsed output type. */
export const parseParams = (schema, raw) => {
    const r = schema.safeParse(raw);
    return r.success
        ? ok(r.data)
        : nerr(err("VALIDATION_ERROR", r.error.message, r.error));
};
/** Wrap a promise-returning tx builder call with our Result type. */
export const fromTx = (fn, code = "TX_BUILD_FAILED") => ResultAsync.fromPromise(fn(), (e) => err(code, String(e), e));
/** Sign + submit the prepared tx. */
export const submit = (tx) => fromTx(async () => {
    const signed = await tx.sign.withWallet().complete();
    const hash = await signed.submit();
    return { txHash: hash };
}, "TX_SUBMIT_FAILED");
/** Convenience: prepare → sign+submit. */
export const executeTx = (prepared) => prepared.andThen((tx) => submit(tx).map((r) => ({ txHash: r.txHash, tx })));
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
 * Widening it does not weaken anything: validators read `now` from this
 * bound to check that deadlines are still ahead, and deadlines are set in
 * minutes or hours. A lower bound three minutes stale makes those checks
 * marginally more generous, never unsound.
 */
export const VALIDITY_SLACK_MS = 180_000;
//# sourceMappingURL=_prepare.js.map