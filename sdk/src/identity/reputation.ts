/**
 * Reputation: what a merchant has done, and the largest order it earns them.
 *
 * TWO HALVES, deliberately separated.
 *
 * Attestations are written on chain, one per side per closed order, as
 * CIP-0170 attestations like identities and quotes. They are facts: this
 * order ended this way, in this long, for this much.
 *
 * The SCORE is never attested. It is recomputed from the attestations by
 * anyone who cares, which is the only way it can be trusted — a score
 * somebody published about themselves is a claim, while a score derived
 * from counterparties' signed statements is a measurement. `computeScore`
 * is pure and lives here so a buyer, a merchant and the validator's
 * off-chain feeder all arrive at the same number.
 */
import { z } from "zod";
import type { QrpayClient } from "../client.js";
import { walletPkh } from "../actions/_common.js";
import { COLLATERAL_LOVELACE, executeTx, fromTx, parseParams } from "../actions/_prepare.js";
import { MESSAGE_LABEL, messageMetadata } from "../tag.js";
import { digestOf, isQb64 } from "./cesr.js";
import { assertAid, canCarrySeal } from "./aid.js";
import {
  ANYQR_LABEL,
  CIP170_LABEL,
  ReputationAttestation,
  type ReputationScore,
  type Sealer,
} from "./schema.js";

/* -------------------------------------------------------------------- */
/* Writing one                                                           */
/* -------------------------------------------------------------------- */

const Params = z.object({
  /** The rater's AID — the counterparty making this statement. */
  aid: z.string().refine(isQb64, { message: "aid must be CESR qb64" }),
  /** See `Sealer`: the digest covers fields built in `prepare`. */
  seal: z.custom<Sealer>((v) => typeof v === "function", {
    message: "seal must be a function taking a digest and returning a sequence",
  }),
  orderId: z.string().min(1),
  /** Whose reputation this is about. */
  subject: z.string().regex(/^[0-9a-f]{56}$/),
  role: z.enum(["merchant", "buyer"]),
  outcome: z.enum(["settled", "refunded", "disputed", "resolved_against"]),
  /** Accept to release, in ms. */
  settleMs: z.number().int().nonnegative(),
  usdcAmount: z.bigint().nonnegative(),
  fiatCurrency: z.string().length(3),
});
export type PublishReputationParams = z.input<typeof Params>;

/**
 * The digest a reputation attestation's seal has to contain.
 *
 * The published body is the attestation itself, so this is a digest over
 * exactly what label 1170 carries. Exposed because the seal has to exist
 * before the transaction does.
 */
export function reputationDigest(
  attestation: ReputationAttestation,
): string {
  return digestOf(attestation);
}

export function reputationMetadata(
  attestation: ReputationAttestation,
  aid: string,
  seal: { sequence: string },
): {
  [CIP170_LABEL]: Record<string, unknown>;
  [ANYQR_LABEL]: Record<string, unknown>;
} {
  assertAid(aid);
  if (!/^[0-9a-f]+$/.test(seal.sequence))
    throw new Error(`seal.sequence must be lowercase hex, got ${seal.sequence}`);
  if (!canCarrySeal(aid))
    throw new Error(
      `aid ${aid.slice(0, 12)}… is a basic prefix with no key event log, ` +
        "so no ATTEST seal can exist for it",
    );
  if (attestation.subject === attestation.rater)
    throw new Error(
      "a reputation attestation must be made by the counterparty, not the subject",
    );

  return {
    [CIP170_LABEL]: {
      t: "ATTEST",
      i: aid,
      d: reputationDigest(attestation),
      s: seal.sequence,
      v: { v: "1.0" },
    },
    [ANYQR_LABEL]: { kind: "reputation", body: attestation },
  };
}

/**
 * Rate a counterparty on a closed order.
 *
 * Signed and paid by the rater's own wallet. A merchant cannot rate
 * themselves — `reputationMetadata` refuses it — because a reputation
 * anyone can mint about themselves is not reputation.
 */
export const publishReputation = (client: QrpayClient) => {
  const prepare = (raw: PublishReputationParams) =>
    parseParams(Params, raw).asyncAndThen((p) =>
      fromTx(async () => {
        const lucid = client.cfg.lucid;
        const rater = await walletPkh(lucid);
        const addr = await lucid.wallet().address();

        const attestation: ReputationAttestation = {
          v: 1,
          orderId: p.orderId,
          subject: p.subject,
          rater,
          role: p.role,
          outcome: p.outcome,
          settleMs: p.settleMs,
          usdcAmount: p.usdcAmount.toString(),
          fiatCurrency: p.fiatCurrency,
          at: Date.now(),
        };

        // Sealed over this exact attestation before the envelope can
        // name a sequence.
        const sequence = await p.seal(reputationDigest(attestation));
        const meta = reputationMetadata(attestation, p.aid, { sequence });
        const tx = lucid.newTx().pay.ToAddress(addr, { lovelace: 2_000_000n });
        type Meta = Parameters<typeof tx.attachMetadata>[1];
        return await tx
          .attachMetadata(CIP170_LABEL, meta[CIP170_LABEL] as unknown as Meta)
          .attachMetadata(ANYQR_LABEL, meta[ANYQR_LABEL] as unknown as Meta)
          .attachMetadata(
            MESSAGE_LABEL,
            messageMetadata("identity") as unknown as Meta,
          )
          .complete({ setCollateral: COLLATERAL_LOVELACE });
      }),
    );

  const execute = (raw: PublishReputationParams) => executeTx(prepare(raw));
  return { prepare, execute };
};

/** One attestation as read back off the chain. */
export interface PublishedReputation extends ReputationAttestation {
  txHash: string;
  /** The `d` digest as written in the envelope. */
  digest: string;
  /**
   * Sequence number from the envelope, as written (hex).
   *
   * Carried because without it verification step 3 is impossible: a reader
   * has the digest and the AID, but nothing telling them WHICH key event
   * to look in for the seal. Only the identity parser used to expose
   * these two, which left quotes and reputation checkable for integrity
   * (the digest recomputes) and not for authority (anyone sealed it).
   */
  sequence: string;
  /** Whether the envelope's digest matches the record. */
  digestValid: boolean;
}

export function parseReputationMetadata(
  txHash: string,
  labels: Record<string, unknown>,
): PublishedReputation | null {
  const env = labels[String(CIP170_LABEL)] as Record<string, unknown> | undefined;
  const app = labels[String(ANYQR_LABEL)] as Record<string, unknown> | undefined;
  if (!env || !app || env.t !== "ATTEST" || app.kind !== "reputation") return null;
  const parsed = ReputationAttestation.safeParse(app.body);
  if (!parsed.success) return null;
  const join = (v: unknown): string =>
    Array.isArray(v) ? v.join("") : String(v ?? "");
  return {
    ...parsed.data,
    txHash,
    digest: join(env.d),
    sequence: String(env.s ?? ""),
    digestValid: join(env.d) === digestOf(app.body),
  };
}

/* -------------------------------------------------------------------- */
/* Computing the score                                                   */
/* -------------------------------------------------------------------- */

export type Tier = "new" | "bronze" | "silver" | "gold";

/**
 * Per-order ceilings by tier, in stablecoin units.
 *
 * These are the only numbers the escrow ever sees. They are bounded, and
 * deliberately not a function of volume alone: a merchant who has turned
 * over a million dollars in small trades has demonstrated reliability at
 * small trades, which is not the same as being good for a large one.
 */
export const TIER_CEILING: Record<Tier, bigint> = {
  new: 50_000_000n, // 50
  bronze: 200_000_000n, // 200
  silver: 1_000_000_000n, // 1,000
  gold: 5_000_000_000n, // 5,000
};

/**
 * Stake required to hold a tier, in lovelace.
 *
 * Reputation alone is cheap to farm: run both sides of enough small trades
 * and the history looks real. Stake makes the higher ceilings cost
 * something that cannot be manufactured by trading with yourself. Nothing
 * here converts ada to dollars — a pure function should not depend on a
 * price feed — so stake gates a tier rather than scaling a ceiling.
 */
export const TIER_STAKE: Record<Tier, bigint> = {
  new: 0n,
  bronze: 0n,
  silver: 1_000_000_000n, // 1,000 ada
  gold: 5_000_000_000n, // 5,000 ada
};

const TIER_FLOOR: Record<Tier, number> = {
  new: 0,
  bronze: 200,
  silver: 450,
  gold: 700,
};

const ORDER: readonly Tier[] = ["gold", "silver", "bronze", "new"];

/** The highest tier a score and a stake together support. */
export function tierFor(score: number, stakeLovelace: bigint): Tier {
  for (const tier of ORDER)
    if (score >= TIER_FLOOR[tier] && stakeLovelace >= TIER_STAKE[tier])
      return tier;
  return "new";
}

const clamp = (n: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, n));

/** Median of a non-empty list. */
function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/** Settle times at or under this get full marks. */
const FAST_MS = 2 * 60_000;
/** Settle times at or over this get none. */
const SLOW_MS = 30 * 60_000;

export interface ScoreOptions {
  /** Ada this subject has staked, in lovelace. */
  stakeLovelace?: bigint;
  now?: number;
}

/**
 * Recompute a subject's score from the attestations about them.
 *
 * `attestations` may contain anything; this filters to what counts:
 *
 *   - the subject's own, by key hash;
 *   - whose digest matches the record, since an altered attestation is not
 *     the rater's statement;
 *   - not self-rated, because a reputation anyone can mint about
 *     themselves is not reputation;
 *   - one per (order, rater), so a rater cannot stack a subject up or down
 *     by attesting the same order repeatedly.
 *
 * A single `resolved_against` zeroes the score. That is the trust model's
 * central promise — a merchant who steals a trade loses their entire
 * reputation — and it has to be a cliff rather than a deduction, because
 * anything less makes stealing one large trade a rational trade against a
 * long history of small ones.
 */
export function computeScore(
  subject: string,
  attestations: readonly PublishedReputation[],
  opts: ScoreOptions = {},
): ReputationScore {
  const stakeLovelace = opts.stakeLovelace ?? 0n;
  const now = opts.now ?? Date.now();

  const seen = new Set<string>();
  const counted: PublishedReputation[] = [];
  for (const a of attestations) {
    if (a.subject !== subject) continue;
    if (!a.digestValid) continue;
    if (a.rater === a.subject) continue;
    const key = `${a.orderId}:${a.rater}`;
    if (seen.has(key)) continue;
    seen.add(key);
    counted.push(a);
  }

  const settled = counted.filter((a) => a.outcome === "settled");
  const disputed = counted.filter(
    (a) => a.outcome === "disputed" || a.outcome === "resolved_against",
  );
  const faulted = counted.some((a) => a.outcome === "resolved_against");

  const volumeUsdc = settled.reduce(
    (sum, a) => sum + BigInt(a.usdcAmount),
    0n,
  );
  const medianSettleMs = median(settled.map((a) => a.settleMs));

  let score: number;
  if (faulted) {
    // The cliff. Everything else is irrelevant once arbitration has found
    // against them.
    score = 0;
  } else if (counted.length === 0) {
    score = 0;
  } else {
    // Volume, on a log scale and capped: turnover demonstrates something,
    // and it should not be able to buy an unbounded score.
    const volumeUsd = Number(volumeUsdc) / 1e6;
    const volumePoints = clamp(100 * Math.log10(1 + volumeUsd / 100), 0, 400);

    // How often they finish what they start.
    const completionPoints = 400 * (settled.length / counted.length);

    // How fast, when they do.
    const speedPoints =
      settled.length === 0
        ? 0
        : 200 * clamp((SLOW_MS - medianSettleMs) / (SLOW_MS - FAST_MS), 0, 1);

    score = Math.round(
      clamp(volumePoints + completionPoints + speedPoints, 0, 1000),
    );
  }

  const tier = tierFor(score, stakeLovelace);
  return {
    v: 1,
    subject,
    orders: counted.length,
    settled: settled.length,
    disputed: disputed.length,
    volumeUsdc: volumeUsdc.toString(),
    medianSettleMs,
    stakeLovelace: stakeLovelace.toString(),
    score,
    tier,
    maxOrderUsdc: TIER_CEILING[tier].toString(),
    computedAt: now,
  };
}

/** The per-order ceiling a score earns — the one number the escrow needs. */
export const maxOrderFor = (score: ReputationScore): bigint =>
  BigInt(score.maxOrderUsdc);
