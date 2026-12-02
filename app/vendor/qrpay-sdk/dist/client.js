import { Data, validatorToAddress, validatorToScriptHash, } from "@lucid-evolution/lucid";
import { ResultAsync, okAsync, errAsync } from "neverthrow";
import { err } from "./errors.js";
import { OrderDatum } from "./types.js";
export function createClient(cfg) {
    const scriptAddress = validatorToAddress(cfg.lucid.config().network, cfg.validator);
    const scriptHash = validatorToScriptHash(cfg.validator);
    const usdcUnit = cfg.usdc.policyId + cfg.usdc.assetName;
    const decodeDatum = (raw) => {
        try {
            return Data.from(raw, OrderDatum);
        }
        catch {
            return null;
        }
    };
    const listOrders = () => ResultAsync.fromPromise(cfg.lucid.utxosAt(scriptAddress), (e) => err("PROVIDER_ERROR", "utxosAt failed", e)).map((utxos) => utxos
        .map((utxo) => {
        const raw = utxo.datum ?? undefined;
        if (!raw)
            return null;
        const datum = decodeDatum(raw);
        if (!datum)
            return null;
        return { utxo, datum };
    })
        .filter((x) => x !== null));
    /** Blockfrost's UTxO index can lag a block behind on-chain state. If two
     *  UTxOs share the same orderId (transient state during a state
     *  transition), we prefer the one whose status is furthest along. */
    const statusRank = {
        Placed: 0,
        Accepted: 1,
        Paid: 2,
        Disputed: 3,
    };
    const findOrderById = (orderId) => listOrders().andThen((all) => {
        const matches = all.filter((o) => o.datum.order_id === orderId);
        if (matches.length === 0)
            return errAsync(err("ORDER_NOT_FOUND", `no order with id ${orderId}`));
        matches.sort((a, b) => (statusRank[b.datum.status] ?? 0) -
            (statusRank[a.datum.status] ?? 0));
        return okAsync(matches[0]);
    });
    /** Poll until an order reaches an expected status (or list of statuses).
     *  Necessary between state transitions because indexers lag block inclusion
     *  by several seconds. */
    /**
     * Poll until an order satisfies `predicate`.
     *
     * The general form, and the one to reach for when a transition does not
     * change the status. `SetPaymentAddr` is the case that matters:
     * Accepted → Accepted, with only the datum's ciphertext differing. A
     * caller waiting on the status gets a hit immediately from the provider's
     * pre-transaction view and carries on with the old datum, which looks
     * exactly like the transaction having silently done nothing.
     */
    const waitForOrder = async (orderId, predicate, { timeoutMs = 120_000, intervalMs = 3_000, describe = "the expected state" } = {}) => {
        const start = Date.now();
        let last = null;
        while (Date.now() - start < timeoutMs) {
            const r = await findOrderById(orderId);
            if (r.isOk()) {
                last = r.value;
                if (predicate(r.value))
                    return r.value;
            }
            await new Promise((res) => setTimeout(res, intervalMs));
        }
        throw new Error(`waitForOrder: order ${orderId} did not reach ${describe} in ${timeoutMs}ms; last status=${last?.datum.status ?? "not_found"}`);
    };
    /**
     * Poll until an order reaches one of `expected`.
     *
     * Only use this where the status actually changes. See `waitForOrder`.
     */
    const waitForStatus = async (orderId, expected, opts = {}) => {
        const targets = new Set(Array.isArray(expected) ? expected : [expected]);
        return waitForOrder(orderId, (o) => targets.has(o.datum.status), { ...opts, describe: [...targets].join("|") });
    };
    return {
        cfg,
        scriptAddress,
        scriptHash,
        usdcUnit,
        decodeDatum,
        listOrders,
        findOrderById,
        waitForStatus,
        waitForOrder,
    };
}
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
export function resolverSet(cfg) {
    const set = cfg.resolvers ?? { keys: [cfg.adminPkh], threshold: 1 };
    if (set.keys.length === 0)
        throw new Error("resolvers must name at least one key");
    if (new Set(set.keys).size !== set.keys.length)
        throw new Error("resolvers must be distinct: a repeated key makes a 1-of-N read as an N-of-M");
    if (set.threshold < 1 || set.threshold > set.keys.length)
        throw new Error(`resolver threshold ${set.threshold} is outside 1..${set.keys.length}`);
    return set;
}
//# sourceMappingURL=client.js.map