/**
 * What the adoption indexer counts as an identity use.
 *
 * Quotes and reputation stamps are attestations like anchors, and were
 * rejected by an anchor-only check. These pin that all three pass, and
 * that an altered record or a non-attestation still does not.
 */
import { describe, expect, it } from "vitest";
import {
  ANYQR_LABEL,
  CIP170_LABEL,
  MtrDex,
  checkAttestationConformance,
  encodeMatter,
  quoteMetadata,
  reputationMetadata,
} from "../index.js";

const AID = encodeMatter(new Uint8Array(32).fill(0xa1), MtrDex.Blake3_256);
const SEAL = { sequence: "3" };
const NOW = 1_763_000_000_000;

/** Metadata as a chain reader sees it: string labels. */
const chainLabels = (m: Record<number, unknown>) =>
  JSON.parse(
    JSON.stringify({
      [String(CIP170_LABEL)]: m[CIP170_LABEL],
      [String(ANYQR_LABEL)]: m[ANYQR_LABEL],
    }),
  ) as Record<string, unknown>;

const quote = chainLabels(
  quoteMetadata(
    {
      v: 1,
      aid: AID,
      pkh: "aa".repeat(28),
      corridor: "UPI:INR",
      spreadBps: 200,
      referenceRateMicro: 94_262_076,
      validUntil: NOW + 86_400_000,
      maxOrderUsdc: "100000000",
      at: NOW,
    },
    SEAL,
  ),
);

const stamp = chainLabels(
  reputationMetadata(
    {
      v: 1,
      orderId: "o1",
      subject: "cc".repeat(28),
      rater: "bb".repeat(28),
      role: "merchant",
      outcome: "settled",
      settleMs: 90_000,
      usdcAmount: "10000000",
      fiatCurrency: "INR",
      at: NOW,
    },
    AID,
    SEAL,
  ),
);

describe("checkAttestationConformance", () => {
  it("passes a merchant's rate quote", () => {
    expect(checkAttestationConformance("tx1", quote)).toEqual([]);
  });

  it("passes a counterparty's reputation stamp", () => {
    expect(checkAttestationConformance("tx2", stamp)).toEqual([]);
  });

  it("refuses an altered record, as for anchors", () => {
    const altered = structuredClone(quote);
    (altered[String(ANYQR_LABEL)] as { body: { spreadBps: number } }).body.spreadBps = 1;
    expect(checkAttestationConformance("tx3", altered)).toContain(
      "digest does not match the record it attests",
    );
  });

  it("refuses what is not an anyqr attestation", () => {
    expect(checkAttestationConformance("tx4", {})).toEqual([
      "not a CIP-0170 anyqr attestation",
    ]);
  });
});
