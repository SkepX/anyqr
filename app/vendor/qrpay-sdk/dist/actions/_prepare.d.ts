import type { TxSignBuilder } from "@lucid-evolution/lucid";
import { Result, ResultAsync, okAsync } from "neverthrow";
import type { z, ZodType } from "zod";
import { SdkError } from "../errors.js";
/** Validate params with a zod schema, returning a Result of the parsed output type. */
export declare const parseParams: <S extends ZodType>(schema: S, raw: unknown) => Result<z.infer<S>, SdkError>;
/** Wrap a promise-returning tx builder call with our Result type. */
export declare const fromTx: <T>(fn: () => Promise<T>, code?: "TX_BUILD_FAILED" | "TX_SUBMIT_FAILED") => ResultAsync<T, SdkError>;
/** Sign + submit the prepared tx. */
export declare const submit: (tx: TxSignBuilder) => ResultAsync<{
    txHash: string;
}, SdkError>;
/** Convenience: prepare → sign+submit. */
export declare const executeTx: (prepared: ResultAsync<TxSignBuilder, SdkError>) => ResultAsync<{
    txHash: string;
    tx: TxSignBuilder;
}, SdkError>;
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
export declare const VALIDITY_SLACK_MS = 180000;
//# sourceMappingURL=_prepare.d.ts.map