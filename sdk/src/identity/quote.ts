/**
 * Publishing and reading merchant rate quotes.
 *
 * A quote is an attestation — see `RateQuote` in `schema.ts` for why — so
 * it is written and verified exactly like an identity anchor: an envelope
 * at label 170 carrying authority, the anyqr record at 1170 carrying
 * meaning, and the CIP-20 tag so it is attributable.
 *
 * The selection logic is the half that matters to a buyer. It is pure and
 * lives here rather than in a page, because "which merchant am I paying,
 * and at what price" should be testable without a chain.
 */
import { z } from "zod";
import type { QrpayClient } from "../client.js";
import { walletPkh } from "../actions/_common.js";
import { COLLATERAL_LOVELACE, executeTx, fromTx, parseParams } from "../actions/_prepare.js";
import { MESSAGE_LABEL, messageMetadata } from "../tag.js";
import { digestOf, isQb64 } from "./cesr.js";
import { assertAid, canCarrySeal } from "./aid.js";
import { ANYQR_LABEL, CIP170_LABEL, RateQuote,
  type Sealer,
} from "./schema.js";

/** Local currency per USD from a quote's scaled integer. */
export const referenceRateOf = (q: { referenceRateMicro: number }): number =>
  q.referenceRateMicro / 1e6;

/** The KEL event whose seal authorises this quote. See `KelSeal`. */
export interface QuoteSeal {
  sequence: string;
}

const Params = z.object({
  aid: z.string().refine(isQb64, { message: "aid must be CESR qb64" }),
  /** See `Sealer`: the digest covers fields built in `prepare`. */
  seal: z.custom<Sealer>((v) => typeof v === "function", {
    message: "seal must be a function taking a digest and returning a sequence",
  }),
  corridor: z.string().regex(/^[A-Za-z]+:[A-Z]{3}$/),
  spreadBps: z.number().int().min(0).max(1_000),
  /** Local per USD. Converted to a scaled integer for metadata. */
  referenceRate: z.number().positive(),
  /** How long this quote stands, in minutes. */
  validForMin: z.number().int().min(1).max(60 * 24 * 7).default(60 * 24),
  maxOrderUsdc: z.bigint().positive(),
});
export type PublishQuoteParams = z.input<typeof Params>;

/** The two metadata blocks a quote carries. */
/** One builder, so the digest and the metadata are never computed over
 *  different bytes. */
function quoteBody(quote: RateQuote): Record<string, unknown> {
  return {
    v: quote.v,
    aid: quote.aid,
    pkh: quote.pkh,
    corridor: quote.corridor,
    spreadBps: quote.spreadBps,
    referenceRateMicro: quote.referenceRateMicro,
    validUntil: quote.validUntil,
    maxOrderUsdc: quote.maxOrderUsdc,
    at: quote.at,
  };
}

/**
 * The digest a quote's seal has to contain.
 *
 * Exposed for the same reason as `identityDigest`: the seal must exist
 * before the transaction does, so a caller needs this value before there
 * is anything to submit.
 */
export function quoteDigest(quote: RateQuote): string {
  assertAid(quote.aid);
  return digestOf(quoteBody(quote));
}

export function quoteMetadata(
  quote: RateQuote,
  seal: QuoteSeal,
): {
  [CIP170_LABEL]: Record<string, unknown>;
  [ANYQR_LABEL]: Record<string, unknown>;
} {
  assertAid(quote.aid);
  if (!/^[0-9a-f]+$/.test(seal.sequence))
    throw new Error(`seal.sequence must be lowercase hex, got ${seal.sequence}`);
  if (!canCarrySeal(quote.aid))
    throw new Error(
      `aid ${quote.aid.slice(0, 12)}… is a basic prefix with no key event log, ` +
        "so no ATTEST seal can exist for it",
    );

  const body = quoteBody(quote);

  return {
    [CIP170_LABEL]: {
      t: "ATTEST",
      i: quote.aid,
      d: quoteDigest(quote),
      s: seal.sequence,
      v: { v: "1.0" },
    },
    [ANYQR_LABEL]: { kind: "quote", body },
  };
}

/**
 * Publish a rate quote.
 *
 * Signed and paid by the merchant's own wallet, like every other
 * transaction they make — the fee is theirs, which is what makes it count
 * as their activity rather than ours.
 */
export const publishQuote = (client: QrpayClient) => {
  const prepare = (raw: PublishQuoteParams) =>
    parseParams(Params, raw).asyncAndThen((p) =>
      fromTx(async () => {
        const lucid = client.cfg.lucid;
        const pkh = await walletPkh(lucid);
        const addr = await lucid.wallet().address();
        const now = Date.now();

        const quote: RateQuote = {
          v: 1,
          aid: p.aid,
          pkh,
          corridor: p.corridor,
          spreadBps: p.spreadBps,
          // Scaled to an integer: metadata has no float. Rounded rather
          // than truncated so a quote is not systematically below the
          // rate the merchant meant.
          referenceRateMicro: Math.round(p.referenceRate * 1e6),
          validUntil: now + p.validForMin * 60_000,
          maxOrderUsdc: p.maxOrderUsdc.toString(),
          at: now,
        };

        // Sealed over this exact quote, timestamp and all, before the
        // envelope can name a sequence.
        const sequence = await p.seal(quoteDigest(quote));
        const meta = quoteMetadata(quote, { sequence });
        // Self-payment: the transaction exists only to carry metadata, and
        // paying yourself keeps the value movement a no-op.
        const tx = lucid.newTx().pay.ToAddress(addr, { lovelace: 2_000_000n });
        type Meta = Parameters<typeof tx.attachMetadata>[1];
        return await tx
          .attachMetadata(CIP170_LABEL, meta[CIP170_LABEL] as unknown as Meta)
          .attachMetadata(ANYQR_LABEL, meta[ANYQR_LABEL] as unknown as Meta)
          .attachMetadata(
            MESSAGE_LABEL,
            messageMetadata("quote") as unknown as Meta,
          )
          .complete({ setCollateral: COLLATERAL_LOVELACE });
      }),
    );

  const execute = (raw: PublishQuoteParams) => executeTx(prepare(raw));
  return { prepare, execute };
};

/* -------------------------------------------------------------------- */
/* Reading quotes back                                                   */
/* -------------------------------------------------------------------- */

/** A quote as reconstructed from chain metadata. */
export interface PublishedQuote extends RateQuote {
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
  /** Whether the envelope's digest matches the record read back. */
  digestValid: boolean;
}

/** Rebuild a quote from a transaction's metadata, or null if it is not one. */
export function parseQuoteMetadata(
  txHash: string,
  labels: Record<string, unknown>,
): PublishedQuote | null {
  const env = labels[String(CIP170_LABEL)] as Record<string, unknown> | undefined;
  const app = labels[String(ANYQR_LABEL)] as Record<string, unknown> | undefined;
  if (!env || !app || env.t !== "ATTEST" || app.kind !== "quote") return null;

  const parsed = RateQuote.safeParse(app.body);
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

/**
 * The best quote a buyer can take for a corridor and an order size.
 *
 * "Best" is the lowest spread, which is what the buyer pays. Everything
 * else here is a refusal:
 *
 *   - expired quotes, because a rate from last week is not a rate;
 *   - quotes whose digest does not match the record, because an altered
 *     quote is not the merchant's quote;
 *   - quotes below the order size, because a merchant who said they will
 *     take $50 has not offered to take $500;
 *   - stale duplicates, keeping only each merchant's most recent quote per
 *     corridor, so an old cheap quote cannot outbid their own new one.
 *
 * `now` is a parameter so this is testable without mocking a clock.
 */
export function bestQuote(
  quotes: readonly PublishedQuote[],
  opts: { corridor: string; usdcUnits: bigint; now?: number },
): PublishedQuote | null {
  const now = opts.now ?? Date.now();

  const live = quotes.filter(
    (q) =>
      q.corridor === opts.corridor &&
      q.digestValid &&
      q.validUntil > now &&
      BigInt(q.maxOrderUsdc) >= opts.usdcUnits,
  );

  // One quote per merchant: their latest.
  const latest = new Map<string, PublishedQuote>();
  for (const q of live) {
    const held = latest.get(q.pkh);
    if (!held || q.at > held.at) latest.set(q.pkh, q);
  }

  return (
    [...latest.values()].sort(
      // Lowest spread first; on a tie the newer quote, which is the one the
      // merchant most recently stood behind.
      (a, b) => a.spreadBps - b.spreadBps || b.at - a.at,
    )[0] ?? null
  );
}

/** Every live quote for a corridor, cheapest first. */
export function liveQuotes(
  quotes: readonly PublishedQuote[],
  opts: { corridor: string; now?: number },
): PublishedQuote[] {
  const now = opts.now ?? Date.now();
  const latest = new Map<string, PublishedQuote>();
  for (const q of quotes) {
    if (q.corridor !== opts.corridor || !q.digestValid || q.validUntil <= now)
      continue;
    const held = latest.get(q.pkh);
    if (!held || q.at > held.at) latest.set(q.pkh, q);
  }
  return [...latest.values()].sort(
    (a, b) => a.spreadBps - b.spreadBps || b.at - a.at,
  );
}
