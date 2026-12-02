/**
 * Turning indexed transactions into the numbers Catalyst measures.
 *
 * Kept here, pure and away from the chain reader, because this arithmetic
 * is what the payout is assessed on: per-epoch totals against floors,
 * distinct external wallets per integration, and the exclusion of our own
 * wallets. A bug here is a misstatement in a report, which is worse than a
 * bug that breaks a page.
 */

export type Integration = "stablecoins" | "identity";

/** One transaction, reduced to what the counts need. */
export interface CountableTx {
  txHash: string;
  epoch: number;
  feeLovelace: string;
  integration: Integration;
  /** Payment key hashes that funded it. */
  payerPkhs: string[];
}

export interface IntegrationTotals {
  txs: number;
  feesLovelace: string;
  distinctWallets: number;
}

export interface EpochRow {
  epoch: number;
  stablecoinTxs: number;
  stablecoinFees: string;
  identityTxs: number;
  identityFees: string;
}

export interface Adoption {
  totals: Record<Integration, IntegrationTotals>;
  epochs: EpochRow[];
  /** Transactions dropped because a wallet we control paid. */
  excludedOwnWalletTxs: number;
}

/**
 * Aggregate counted activity.
 *
 * `ownPkhs` are wallets we control. A transaction any of them paid for is
 * dropped entirely — not merely left out of the wallet count — because the
 * Standard excludes own-wallet activity from adoption, fees included.
 */
export function aggregate(
  txs: readonly CountableTx[],
  ownPkhs: ReadonlySet<string>,
): Adoption {
  const isOwn = (t: CountableTx) => t.payerPkhs.some((h) => ownPkhs.has(h));
  const counted = txs.filter((t) => !isOwn(t));

  const totalsFor = (kind: Integration): IntegrationTotals => {
    const rows = counted.filter((t) => t.integration === kind);
    const wallets = new Set<string>();
    for (const t of rows)
      for (const h of t.payerPkhs) if (!ownPkhs.has(h)) wallets.add(h);
    return {
      txs: rows.length,
      feesLovelace: rows
        .reduce((sum, t) => sum + BigInt(t.feeLovelace), 0n)
        .toString(),
      distinctWallets: wallets.size,
    };
  };

  const byEpoch = new Map<number, EpochRow>();
  for (const t of counted) {
    const row =
      byEpoch.get(t.epoch) ??
      {
        epoch: t.epoch,
        stablecoinTxs: 0,
        stablecoinFees: "0",
        identityTxs: 0,
        identityFees: "0",
      };
    if (t.integration === "identity") {
      row.identityTxs += 1;
      row.identityFees = (BigInt(row.identityFees) + BigInt(t.feeLovelace)).toString();
    } else {
      row.stablecoinTxs += 1;
      row.stablecoinFees = (
        BigInt(row.stablecoinFees) + BigInt(t.feeLovelace)
      ).toString();
    }
    byEpoch.set(t.epoch, row);
  }

  return {
    totals: { stablecoins: totalsFor("stablecoins"), identity: totalsFor("identity") },
    epochs: [...byEpoch.values()].sort((a, b) => a.epoch - b.epoch),
    excludedOwnWalletTxs: txs.length - counted.length,
  };
}

/* ------------------------------------------------------------------ */
/* The measurement window                                             */
/* ------------------------------------------------------------------ */

/**
 * A per-epoch floor, in lovelace of counted fees.
 *
 * Catalyst confirmed the schedule in writing: thirteen floored epochs after
 * a one-epoch entry ramp, with the floors stepping up partway. Encoded
 * here so the dashboard shows the bar rather than only the score.
 */
export interface FloorSchedule {
  /** First floored epoch, inclusive. */
  from: number;
  /** Last floored epoch, inclusive. */
  to: number;
  /** Required counted fees per epoch, in ada. */
  stablecoinAda: number;
  identityAda: number;
}

/** How many floor misses the Standard forgives. */
export const ALLOWED_MISSES = 2;

export interface EpochAssessment {
  epoch: number;
  stablecoinAda: number;
  identityAda: number;
  requiredStablecoinAda: number;
  requiredIdentityAda: number;
  stablecoinMet: boolean;
  identityMet: boolean;
  /**
   * "done" once the epoch has ended, "running" while it is the chain's
   * current one, "upcoming" before it starts. Only a done epoch can be
   * missed.
   */
  state: "done" | "running" | "upcoming";
}

const LOVELACE = 1_000_000;

/**
 * Score each floored epoch against its schedule.
 *
 * `currentEpoch` is the chain's epoch now. Without it every floored epoch
 * is treated as finished, which is right only after the last one: /stats
 * said "13 misses so far · past the allowance of 2" before epoch 675 had
 * begun.
 */
export function assessEpochs(
  rows: readonly EpochRow[],
  schedule: readonly FloorSchedule[],
  currentEpoch = Infinity,
): { epochs: EpochAssessment[]; misses: number; withinAllowance: boolean } {
  const byEpoch = new Map(rows.map((r) => [r.epoch, r]));
  const out: EpochAssessment[] = [];

  for (const band of schedule) {
    for (let epoch = band.from; epoch <= band.to; epoch++) {
      const row = byEpoch.get(epoch);
      const stablecoinAda = Number(row?.stablecoinFees ?? 0) / LOVELACE;
      const identityAda = Number(row?.identityFees ?? 0) / LOVELACE;
      out.push({
        epoch,
        stablecoinAda,
        identityAda,
        requiredStablecoinAda: band.stablecoinAda,
        requiredIdentityAda: band.identityAda,
        stablecoinMet: stablecoinAda >= band.stablecoinAda,
        identityMet: identityAda >= band.identityAda,
        state: epoch < currentEpoch ? "done" : epoch === currentEpoch ? "running" : "upcoming",
      });
    }
  }

  // An epoch that misses either floor is a miss: the integrations are
  // measured separately, so failing one is failing that epoch.
  const misses = out.filter((e) => e.state === "done" && (!e.stablecoinMet || !e.identityMet)).length;
  return { epochs: out, misses, withinAllowance: misses <= ALLOWED_MISSES };
}
