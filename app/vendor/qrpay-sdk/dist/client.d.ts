import type { LucidEvolution, Script, SpendingValidator, UTxO } from "@lucid-evolution/lucid";
import { ResultAsync } from "neverthrow";
import { SdkError } from "./errors.js";
import { OrderDatum } from "./types.js";
export interface QrpayConfig {
    /** Attached Lucid instance (wallet may or may not be selected). */
    lucid: LucidEvolution;
    /** Escrow spending validator compiled from Aiken. */
    validator: SpendingValidator & Script;
    /** USDC (or test-USDC) asset — hex policy + hex asset name. */
    usdc: {
        policyId: string;
        assetName: string;
    };
    /** Admin pkh that resolves disputes. Superseded by `resolvers`. */
    adminPkh: string;
    /**
     * Keys that may settle a dispute, and how many must sign.
     *
     * Defaults to a 1-of-1 over `adminPkh`, so existing callers keep
     * working — but a 1-of-1 is the single point of failure this exists to
     * remove, and a deployment should name at least three. The validator
     * refuses duplicates and a threshold outside 1..resolvers.length.
     *
     * WHO HOLDS THEM MATTERS MORE THAN THE COUNT. Three keys all held by
     * one team is the same trust with extra steps; at least one should be
     * outside it for the threshold to mean anything.
     */
    resolvers?: {
        keys: readonly string[];
        threshold: number;
    };
    /**
     * anyqr's fee on settled volume. Omit for no fee.
     *
     * Configured once rather than passed per order, because the user has to
     * be shown it before signing and both legs of a release have to agree on
     * it — a per-call fee is a per-call opportunity to disagree.
     *
     * `address` is the full bech32 address the fee is PAID to, and it matters
     * that it is the full address rather than a key hash. The validator only
     * checks the payment credential, so paying a bare enterprise address
     * derived from the hash satisfies it — but a wallet tracks the addresses
     * it derived, and an enterprise address it never derived does not show
     * up in its balance. The fee would be spendable and invisible.
     */
    fee?: {
        bps: number;
        address: string;
    };
    /**
     * The UTxO holding the escrow validator as a reference script.
     *
     * WHY. Without one, every transaction carries the full compiled
     * validator inside it — 5,804 bytes, at 44 lovelace a byte, which is
     * 0.2554 ADA. Four transactions touch the escrow in a completed order,
     * so an order pays that toll FOUR TIMES: about 1.02 ADA to re-transmit
     * a program that could sit on chain once. Measured, an order cost 1.94
     * ADA; the proposal modelled 1,300 ADA across ~1,400 orders, which is
     * 0.93 each, and that is what this closes.
     *
     * Optional, deliberately. A deployment that has not published one still
     * works — the builders fall back to attaching the script inline, which
     * is correct but expensive. Anything that silently produced a cheaper
     * but invalid transaction would be worse than the cost it saved.
     *
     * The reference UTxO is NOT spent by the transactions that read it, so
     * one publication serves every order forever. Its min-ADA (~25-30 for a
     * script this size) stays locked while it exists.
     */
    escrowRef?: UTxO;
}
/** Decorated order returned from reads. */
export interface StoredOrder {
    utxo: UTxO;
    datum: typeof OrderDatum;
}
export declare function createClient(cfg: QrpayConfig): {
    cfg: QrpayConfig;
    scriptAddress: string;
    scriptHash: string;
    usdcUnit: string;
    decodeDatum: (raw: string) => typeof OrderDatum | null;
    listOrders: () => ResultAsync<StoredOrder[], SdkError>;
    findOrderById: (orderId: string) => ResultAsync<StoredOrder, SdkError>;
    waitForStatus: (orderId: string, expected: string | readonly string[], opts?: {
        timeoutMs?: number;
        intervalMs?: number;
    }) => Promise<StoredOrder>;
    waitForOrder: (orderId: string, predicate: (order: StoredOrder) => boolean, { timeoutMs, intervalMs, describe }?: {
        timeoutMs?: number | undefined;
        intervalMs?: number | undefined;
        describe?: string | undefined;
    }) => Promise<StoredOrder>;
};
export type QrpayClient = ReturnType<typeof createClient>;
/**
 * The resolver set for a config, defaulting to a 1-of-1 over `adminPkh`.
 *
 * Centralised so the default lives in one place rather than at each datum
 * construction site, and validated here because the validator refuses
 * these at placement — a transaction that fails on chain has already cost
 * the buyer a fee, so catching it before signing is the cheaper failure.
 *
 * A 1-of-1 is the single point of failure the threshold exists to remove.
 * It is the default only so that existing deployments keep working, and a
 * real one should name three keys with at least one held outside the team.
 */
export declare function resolverSet(cfg: QrpayConfig): {
    keys: readonly string[];
    threshold: number;
};
//# sourceMappingURL=client.d.ts.map