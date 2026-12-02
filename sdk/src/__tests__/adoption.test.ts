/**
 * The numbers a payout is assessed on.
 *
 * The own-wallet tests are the ones that matter most: the Standard excludes
 * activity we paid for, fees included, and a count that quietly included it
 * would be a misstatement in a report rather than a visible bug.
 */
import { describe, expect, it } from "vitest";
import {
  ALLOWED_MISSES,
  aggregate,
  assessEpochs,
  type CountableTx,
  type FloorSchedule,
} from "../adoption.js";

const OURS = "aa".repeat(28);
const BUYER = "bb".repeat(28);
const MERCHANT = "cc".repeat(28);
const OTHER = "dd".repeat(28);
const own = new Set([OURS]);

const tx = (
  over: Partial<CountableTx> & Pick<CountableTx, "txHash">,
): CountableTx => ({
  epoch: 675,
  feeLovelace: "200000",
  integration: "stablecoins",
  payerPkhs: [BUYER],
  ...over,
});

describe("own wallets", () => {
  it("drops a transaction we paid for entirely, fees included", () => {
    const a = aggregate(
      [tx({ txHash: "t1" }), tx({ txHash: "t2", payerPkhs: [OURS] })],
      own,
    );
    expect(a.totals.stablecoins.txs).toBe(1);
    expect(a.totals.stablecoins.feesLovelace).toBe("200000");
    expect(a.excludedOwnWalletTxs).toBe(1);
  });

  it("drops it even when an external wallet co-signed", () => {
    // A transaction we helped pay for is still ours.
    const a = aggregate([tx({ txHash: "t1", payerPkhs: [BUYER, OURS] })], own);
    expect(a.totals.stablecoins.txs).toBe(0);
    expect(a.totals.stablecoins.distinctWallets).toBe(0);
    expect(a.excludedOwnWalletTxs).toBe(1);
  });

  it("counts everything when we own nothing", () => {
    const a = aggregate([tx({ txHash: "t1", payerPkhs: [OURS] })], new Set());
    expect(a.totals.stablecoins.txs).toBe(1);
    expect(a.excludedOwnWalletTxs).toBe(0);
  });
});

describe("distinct wallets", () => {
  it("counts each payer once across many transactions", () => {
    const a = aggregate(
      [
        tx({ txHash: "t1", payerPkhs: [BUYER] }),
        tx({ txHash: "t2", payerPkhs: [BUYER] }),
        tx({ txHash: "t3", payerPkhs: [MERCHANT] }),
      ],
      own,
    );
    expect(a.totals.stablecoins.txs).toBe(3);
    expect(a.totals.stablecoins.distinctWallets).toBe(2);
  });

  it("counts the two integrations separately", () => {
    // The minimums apply per integration — 31 and 9 — so a wallet active
    // in one does not count toward the other.
    const a = aggregate(
      [
        tx({ txHash: "t1", payerPkhs: [BUYER] }),
        tx({ txHash: "t2", integration: "identity", payerPkhs: [MERCHANT] }),
        tx({ txHash: "t3", integration: "identity", payerPkhs: [OTHER] }),
      ],
      own,
    );
    expect(a.totals.stablecoins.distinctWallets).toBe(1);
    expect(a.totals.identity.distinctWallets).toBe(2);
  });

  it("never counts a wallet of ours among the external ones", () => {
    const a = aggregate([tx({ txHash: "t1", payerPkhs: [BUYER, OURS] })], own);
    expect(a.totals.stablecoins.distinctWallets).toBe(0);
  });

  it("handles an empty set of transactions", () => {
    const a = aggregate([], own);
    expect(a.totals.stablecoins).toEqual({
      txs: 0,
      feesLovelace: "0",
      distinctWallets: 0,
    });
    expect(a.epochs).toEqual([]);
  });
});

describe("fees", () => {
  it("sums in bigint, so large totals do not drift", () => {
    const big = "9007199254740993"; // past Number.MAX_SAFE_INTEGER
    const a = aggregate(
      [tx({ txHash: "t1", feeLovelace: big }), tx({ txHash: "t2", feeLovelace: big })],
      own,
    );
    expect(a.totals.stablecoins.feesLovelace).toBe("18014398509481986");
  });

  it("keeps each integration's fees apart", () => {
    const a = aggregate(
      [
        tx({ txHash: "t1", feeLovelace: "300000" }),
        tx({ txHash: "t2", integration: "identity", feeLovelace: "100000" }),
      ],
      own,
    );
    expect(a.totals.stablecoins.feesLovelace).toBe("300000");
    expect(a.totals.identity.feesLovelace).toBe("100000");
  });
});

describe("per-epoch rows", () => {
  it("groups by epoch, in order", () => {
    const a = aggregate(
      [
        tx({ txHash: "t1", epoch: 677 }),
        tx({ txHash: "t2", epoch: 675 }),
        tx({ txHash: "t3", epoch: 675, integration: "identity" }),
      ],
      own,
    );
    expect(a.epochs.map((e) => e.epoch)).toEqual([675, 677]);
    expect(a.epochs[0]).toEqual({
      epoch: 675,
      stablecoinTxs: 1,
      stablecoinFees: "200000",
      identityTxs: 1,
      identityFees: "200000",
    });
  });

  it("omits an epoch with nothing counted in it", () => {
    const a = aggregate([tx({ txHash: "t1", epoch: 680, payerPkhs: [OURS] })], own);
    expect(a.epochs).toEqual([]);
  });
});

describe("floors", () => {
  // Catalyst's confirmed schedule: epochs 675–681 then 682–687.
  const SCHEDULE: FloorSchedule[] = [
    { from: 675, to: 681, stablecoinAda: 37, identityAda: 12 },
    { from: 682, to: 687, stablecoinAda: 74, identityAda: 24 },
  ];

  const ada = (n: number) => String(n * 1_000_000);

  it("covers thirteen floored epochs", () => {
    const { epochs } = assessEpochs([], SCHEDULE);
    expect(epochs).toHaveLength(13);
    expect(epochs[0].epoch).toBe(675);
    expect(epochs[12].epoch).toBe(687);
  });

  it("applies the stepped-up floors in the second band", () => {
    const { epochs } = assessEpochs([], SCHEDULE);
    expect(epochs.find((e) => e.epoch === 681)!.requiredStablecoinAda).toBe(37);
    expect(epochs.find((e) => e.epoch === 682)!.requiredStablecoinAda).toBe(74);
    expect(epochs.find((e) => e.epoch === 682)!.requiredIdentityAda).toBe(24);
  });

  it("treats an epoch with no activity as a miss on both", () => {
    const { epochs, misses } = assessEpochs([], SCHEDULE);
    expect(epochs.every((e) => !e.stablecoinMet && !e.identityMet)).toBe(true);
    expect(misses).toBe(13);
  });

  it("does not count an epoch that has not ended as a miss", () => {
    const before = assessEpochs([], SCHEDULE, 671);
    expect(before.misses).toBe(0);
    expect(before.epochs.every((e) => e.state === "upcoming")).toBe(true);

    const during = assessEpochs([], SCHEDULE, 677);
    expect(during.misses).toBe(2);
    expect(during.epochs.find((e) => e.epoch === 677)!.state).toBe("running");
    expect(during.withinAllowance).toBe(true);
  });

  it("meets a floor exactly at the boundary", () => {
    const { epochs } = assessEpochs(
      [
        {
          epoch: 675,
          stablecoinTxs: 1,
          stablecoinFees: ada(37),
          identityTxs: 1,
          identityFees: ada(12),
        },
      ],
      SCHEDULE,
    );
    const e = epochs.find((x) => x.epoch === 675)!;
    expect(e.stablecoinMet).toBe(true);
    expect(e.identityMet).toBe(true);
  });

  it("counts an epoch as missed when only one integration falls short", () => {
    // The integrations are assessed separately, so clearing one is not
    // clearing the epoch.
    const { misses } = assessEpochs(
      [
        {
          epoch: 675,
          stablecoinTxs: 1,
          stablecoinFees: ada(100),
          identityTxs: 0,
          identityFees: "0",
        },
      ],
      [{ from: 675, to: 675, stablecoinAda: 37, identityAda: 12 }],
    );
    expect(misses).toBe(1);
  });

  it("forgives up to the allowance and no more", () => {
    const band: FloorSchedule[] = [
      { from: 1, to: 5, stablecoinAda: 1, identityAda: 1 },
    ];
    const met = (epoch: number) => ({
      epoch,
      stablecoinTxs: 1,
      stablecoinFees: ada(1),
      identityTxs: 1,
      identityFees: ada(1),
    });
    expect(ALLOWED_MISSES).toBe(2);
    // Three of five met: two misses, inside the allowance.
    expect(assessEpochs([met(1), met(2), met(3)], band).withinAllowance).toBe(true);
    // Two of five met: three misses, outside it.
    expect(assessEpochs([met(1), met(2)], band).withinAllowance).toBe(false);
  });
});
