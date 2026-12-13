import "server-only";
import {
  aggregate,
  assessEpochs,
  type Adoption,
  type CountableTx,
  type FloorSchedule,
  type FlowStep,
  type Integration,
} from "@qrpay/sdk";
import {
  bf,
  epochOf,
  identityThreadAddress,
  judgeIdentityTxs,
  pkhOf,
  scanEscrowTxs,
  scanIdentityTxs,
  type TaggedTx,
} from "./chain";
import { loadScanStore, saveScanStore } from "./scan-store";
import { footprint, ownWallets } from "./footprint";
import { network } from "./server";

/**
 * The public indexer behind the adoption dashboard.
 *
 * WHAT IT COUNTS. Transactions at the declared escrow address, plus
 * identity attestations, both identified by the CIP-20 message tag. The tag
 * is what makes this possible at all: before it, a script spend said
 * nothing about which step of the flow it was, and identity anchors could
 * not be told apart from any other metadata transaction.
 *
 * WHAT IT EXCLUDES, and why that matters more than what it includes:
 *
 *   - transactions signed or paid by a wallet we control. Those are own
 *     wallets under the Standard and never count. We exclude them here
 *     rather than hope nobody checks.
 *   - the relayer. There is no longer one, but the exclusion is by address
 *     list, so reintroducing one would not silently start counting.
 *
 * Counts are grouped by epoch, because that is the unit the per-epoch
 * floors are measured in, and distinct external wallets are tracked per
 * integration, because the minimums apply to each separately.
 *
 * This reads Blockfrost directly rather than through Lucid: it needs tx
 * metadata, fees and epochs, none of which the wallet-shaped API exposes.
 */

/**
 * The floored measurement window Catalyst confirmed in writing: a
 * one-epoch entry ramp after M1 delivery, then thirteen floored epochs with
 * the floors stepping up partway.
 *
 * Overridable because the exact epochs are fixed on the day M1 is
 * delivered, and hardcoding a guess would quietly assess against the wrong
 * window.
 */
export function floorSchedule(): FloorSchedule[] {
  const first = Number(process.env.ANYQR_FIRST_FLOORED_EPOCH ?? 675);
  return [
    { from: first, to: first + 6, stablecoinAda: 37, identityAda: 12 },
    { from: first + 7, to: first + 12, stablecoinAda: 74, identityAda: 24 },
  ];
}

/**
 * When counting begins, in milliseconds: the start of mainnet epoch 674 on
 * 15 December 2026, the entry epoch before the first floored one (675).
 *
 * Everything before it is our own testing and launch, so it is left out of
 * every number and only its count is reported. A time rather than an epoch
 * number, because Preprod numbers its epochs differently. Overridable (an
 * ISO time) for the same reason as the floors above.
 */
export function measuringFrom(): number {
  const at = Date.parse(process.env.ANYQR_MEASURE_FROM ?? "2026-12-15T21:44:51Z");
  return Number.isFinite(at) ? at : Date.parse("2026-12-15T21:44:51Z");
}

export interface IndexedTx {
  txHash: string;
  epoch: number;
  blockTime: number;
  /** Fee in lovelace, as the chain charged it. */
  feeLovelace: string;
  step: FlowStep | null;
  orderId: string | null;
  integration: Integration;
  /** Addresses that funded the transaction — its payers. */
  payers: string[];
  /** True when a wallet we control paid: excluded from every count. */
  ownWallet: boolean;
}

export interface IndexerResult {
  network: string;
  footprint: ReturnType<typeof footprint>;
  generatedAt: number;
  /** Counting starts here (ms); see `measuringFrom`. */
  measuringFrom: number;
  /** Tagged transactions before `measuringFrom`: listed by count, never counted. */
  beforeMeasuring: number;
  totals: Adoption["totals"];
  epochs: Adoption["epochs"];
  /** Excluded because a wallet we control paid. */
  excludedOwnWalletTxs: number;
  /** Each floored epoch scored against its floor. */
  assessment: ReturnType<typeof assessEpochs>;
  transactions: IndexedTx[];
  /**
   * Identity anchors that exist but do not qualify, with why.
   *
   * Surfaced rather than dropped: knowing how many anchors fail
   * conformance is the difference between a measurement and a guess. The
   * earlier `X`-prefixed anchors land here.
   */
  nonConformantAnchors: Array<{ txHash: string; problems: string[] }>;
  /** Set when the chain could not be read in full. */
  warning?: string;
}

/**
 * Index the declared footprint.
 *
 * Each transaction is read once and remembered (lib/scan-store), so a scan
 * lists only what is new and stops paging at known history. `max` still
 * bounds one scan, for a first run against a long history.
 */
export async function indexFootprint(max = 20_000): Promise<IndexerResult> {
  const fp = footprint();

  // Own wallets are compared by payment key hash, not by address string: a
  // wallet can present several addresses for the same key.
  const ownPkhs = new Set(
    ownWallets()
      .map(pkhOf)
      .filter((h): h is string => h !== null),
  );

  // Two sources, because the two integrations live in different places: the
  // escrow transactions are at the script address, and identity anchors are
  // self-payments at the anchorer's own address, found by metadata label.
  const [store, latest] = await Promise.all([
    loadScanStore(network(), fp.escrow.scriptHash),
    bf<{ epoch: number }>("/epochs/latest"),
  ]);
  const [escrowScan, identityScan] = await Promise.all([
    // The adoption report is per epoch, so this one pays for the
    // extra lookup the order board skips.
    scanEscrowTxs(fp.escrow.address, max, {
      withEpoch: true,
      known: new Set(Object.keys(store.escrow)),
    }),
    scanIdentityTxs(max, new Set(Object.keys(store.identity))),
  ]);
  const fresh = new Map(escrowScan.rows.map((t) => [t.txHash, t]));
  for (const h of escrowScan.examined) store.escrow[h] = fresh.get(h) ?? null;
  for (const t of identityScan.counted) store.identity[t.txHash] = { tx: t };
  for (const n of identityScan.nonConformant) store.identity[n.txHash] = { problems: n.problems };

  // Rows stored while a block lookup went unanswered carry epoch -1, and
  // paging stops at known history, so a scan never reaches them again.
  // Ask for their epoch here until the provider answers.
  const unplaced = [
    ...Object.values(store.escrow),
    ...Object.values(store.identity).map((v) => ("tx" in v ? v.tx : null)),
  ].filter((t): t is TaggedTx => t !== null && t.epoch < 0);
  let repaired = 0;
  await Promise.all(
    unplaced.map(async (t) => {
      const epoch = await epochOf(t.txHash);
      if (epoch === null) return;
      t.epoch = epoch;
      repaired += 1;
    }),
  );

  // Rows judged under the anchor-only rule, which refused every quote and
  // reputation stamp, and counted the identity thread as a payer. A scan
  // stops at known history and never reads them again, so judge them anew
  // here. Each matches neither test once re-judged, so this runs once.
  const thread = identityThreadAddress();
  const misjudged = Object.entries(store.identity)
    .filter(([, v]) =>
      "problems" in v
        ? v.problems.includes("not a CIP-0170 anyqr identity anchor")
        : v.tx.payers.includes(thread),
    )
    .map(([h]) => h);
  if (misjudged.length > 0) {
    const again = await judgeIdentityTxs(misjudged);
    for (const t of again.counted) store.identity[t.txHash] = { tx: t };
    for (const n of again.nonConformant) store.identity[n.txHash] = { problems: n.problems };
    repaired += again.examined.length;
  }

  if (escrowScan.examined.length > 0 || identityScan.examined.length > 0 || repaired > 0)
    await saveScanStore(network(), fp.escrow.scriptHash, store);

  const tagged = Object.values(store.escrow).filter((t): t is TaggedTx => t !== null);
  const counted: TaggedTx[] = [];
  const nonConformant: Array<{ txHash: string; problems: string[] }> = [];
  for (const [txHash, v] of Object.entries(store.identity))
    if ("tx" in v) counted.push(v.tx);
    else nonConformant.push({ txHash, problems: v.problems });
  // Newest first, as the chain listed them. Block times are in seconds.
  const from = measuringFrom();
  const everything = [...tagged, ...counted].sort((a, b) => b.blockTime - a.blockTime);
  const all = everything.filter((t) => t.blockTime * 1000 >= from);
  const warning =
    everything.length === 0
      ? "no tagged transactions found for the declared footprint"
      : undefined;

  const transactions: IndexedTx[] = all.map((t) => ({
    txHash: t.txHash,
    epoch: t.epoch,
    blockTime: t.blockTime,
    feeLovelace: t.feeLovelace,
    step: t.step,
    orderId: t.orderId,
    integration: (t.identity ? "identity" : "stablecoins") as Integration,
    payers: t.payers,
    ownWallet: t.payers.some((a) => {
      const h = pkhOf(a);
      return h !== null && ownPkhs.has(h);
    }),
  }));

  // The arithmetic lives in the SDK, tested in isolation: this is the
  // number a payout is assessed on, and it should not be entangled with
  // the chain reader.
  const countable: CountableTx[] = transactions.map((t) => ({
    txHash: t.txHash,
    epoch: t.epoch,
    feeLovelace: t.feeLovelace,
    integration: t.integration,
    payerPkhs: t.payers.map(pkhOf).filter((h): h is string => h !== null),
  }));
  const adoption = aggregate(countable, ownPkhs);

  return {
    network: network(),
    footprint: fp,
    generatedAt: Date.now(),
    measuringFrom: from,
    beforeMeasuring: everything.length - all.length,
    totals: adoption.totals,
    epochs: adoption.epochs,
    excludedOwnWalletTxs: adoption.excludedOwnWalletTxs,
    // Only finished epochs can be missed. If the chain's epoch can't be
    // read, the newest counted transaction's is a floor for it: an epoch
    // with activity in it has certainly begun.
    assessment: assessEpochs(
      adoption.epochs,
      floorSchedule(),
      latest?.epoch ?? Math.max(-1, ...transactions.map((t) => t.epoch)),
    ),
    transactions,
    nonConformantAnchors: nonConformant,
    warning,
  };
}
