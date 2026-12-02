import { computeScore, type ReputationScore } from "@qrpay/sdk";
import { reputationTxs } from "./chain";

/**
 * A merchant's reputation, recomputed from the chain.
 *
 * Shared by the route that reports a score and the route that uses one to
 * decide what a merchant is shown, so a merchant can never be told one
 * number and routed on another.
 *
 * Never read from storage: the score is derived from the counterparties'
 * signed attestations every time. A score somebody published about
 * themselves is a claim; one computed from signed statements about them
 * is a measurement, and anyone can repeat the computation and get the
 * same answer.
 */
const TTL_MS = 60_000;
let cache: { at: number; rows: Awaited<ReturnType<typeof reputationTxs>> } | null =
  null;
let inflight: Promise<Awaited<ReturnType<typeof reputationTxs>>> | null = null;

/** The attestations in scope, cached briefly and de-duplicated in flight. */
export async function attestations() {
  if (!cache || Date.now() - cache.at > TTL_MS) {
    try {
      // Collapse concurrent misses into one scan.
      inflight ??= reputationTxs(100);
      const rows = await inflight;
      cache = { at: Date.now(), rows };
    } finally {
      inflight = null;
    }
  }
  return cache.rows;
}

export async function scoreFor(
  pkh: string,
  stakeLovelace = 0n,
): Promise<{ score: ReputationScore; scanned: number }> {
  const rows = await attestations();
  return { score: computeScore(pkh, rows, { stakeLovelace }), scanned: rows.length };
}
