import type { LucidEvolution, Script, SpendingValidator, UTxO } from "@lucid-evolution/lucid";
import {
  Data,
  credentialToAddress,
  validatorToAddress,
  validatorToScriptHash,
} from "@lucid-evolution/lucid";
import { ResultAsync, okAsync, errAsync } from "neverthrow";
import { err, SdkError } from "./errors.js";
import { OrderDatum } from "./types.js";

export interface QrpayConfig {
  /** Attached Lucid instance (wallet may or may not be selected). */
  lucid: LucidEvolution;
  /** Escrow spending validator compiled from Aiken. */
  validator: SpendingValidator & Script;
  /** USDC (or test-USDC) asset — hex policy + hex asset name. */
  usdc: { policyId: string; assetName: string };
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
  resolvers?: { keys: readonly string[]; threshold: number };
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
  fee?: { bps: number; address: string };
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

export function createClient(cfg: QrpayConfig) {
  const scriptAddress = validatorToAddress(cfg.lucid.config().network!, cfg.validator);
  const scriptHash = validatorToScriptHash(cfg.validator);
  const usdcUnit = cfg.usdc.policyId + cfg.usdc.assetName;

  const decodeDatum = (raw: string): typeof OrderDatum | null => {
    try {
      return Data.from(raw, OrderDatum);
    } catch {
      return null;
    }
  };

  const listOrders = (): ResultAsync<StoredOrder[], SdkError> =>
    ResultAsync.fromPromise(
      cfg.lucid.utxosAt(scriptAddress),
      (e) => err("PROVIDER_ERROR", "utxosAt failed", e),
    ).map((utxos) =>
      utxos
        .map((utxo) => {
          const raw = utxo.datum ?? undefined;
          if (!raw) return null;
          const datum = decodeDatum(raw);
          if (!datum) return null;
          return { utxo, datum };
        })
        .filter((x): x is StoredOrder => x !== null),
    );

  /** Blockfrost's UTxO index can lag a block behind on-chain state. If two
   *  UTxOs share the same orderId (transient state during a state
   *  transition), we prefer the one whose status is furthest along. */
  const statusRank: Record<string, number> = {
    Placed: 0,
    Accepted: 1,
    Paid: 2,
    Disputed: 3,
  };

  const findOrderById = (
    orderId: string,
  ): ResultAsync<StoredOrder, SdkError> =>
    listOrders().andThen((all) => {
      const matches = all.filter((o) => o.datum.order_id === orderId);
      if (matches.length === 0)
        return errAsync(err("ORDER_NOT_FOUND", `no order with id ${orderId}`));
      matches.sort(
        (a, b) =>
          (statusRank[b.datum.status as string] ?? 0) -
          (statusRank[a.datum.status as string] ?? 0),
      );
      return okAsync(matches[0]!);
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
  const waitForOrder = async (
    orderId: string,
    predicate: (order: StoredOrder) => boolean,
    { timeoutMs = 120_000, intervalMs = 3_000, describe = "the expected state" } = {},
  ): Promise<StoredOrder> => {
    const start = Date.now();
    let last: StoredOrder | null = null;
    while (Date.now() - start < timeoutMs) {
      const r = await findOrderById(orderId);
      if (r.isOk()) {
        last = r.value;
        if (predicate(r.value)) return r.value;
      }
      await new Promise((res) => setTimeout(res, intervalMs));
    }
    throw new Error(
      `waitForOrder: order ${orderId} did not reach ${describe} in ${timeoutMs}ms; last status=${last?.datum.status ?? "not_found"}`,
    );
  };

  /**
   * Poll until an order reaches one of `expected`.
   *
   * Only use this where the status actually changes. See `waitForOrder`.
   */
  const waitForStatus = async (
    orderId: string,
    expected: string | readonly string[],
    opts: { timeoutMs?: number; intervalMs?: number } = {},
  ): Promise<StoredOrder> => {
    const targets = new Set<string>(
      Array.isArray(expected) ? expected : [expected],
    );
    return waitForOrder(
      orderId,
      (o) => targets.has(o.datum.status as string),
      { ...opts, describe: [...targets].join("|") },
    );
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
export function resolverSet(cfg: QrpayConfig): {
  keys: readonly string[];
  threshold: number;
} {
  const set = cfg.resolvers ?? { keys: [cfg.adminPkh], threshold: 1 };
  if (set.keys.length === 0)
    throw new Error("resolvers must name at least one key");
  if (new Set(set.keys).size !== set.keys.length)
    throw new Error(
      "resolvers must be distinct: a repeated key makes a 1-of-N read as an N-of-M",
    );
  if (set.threshold < 1 || set.threshold > set.keys.length)
    throw new Error(
      `resolver threshold ${set.threshold} is outside 1..${set.keys.length}`,
    );
  return set;
}
