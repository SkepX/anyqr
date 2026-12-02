/**
 * Anchoring an identity through its state thread.
 *
 * This is the builder the fee conversation is about, but the reason it
 * exists is the state: `/api/identity/mine` can answer "has this AID
 * anchored?" with one UTxO lookup instead of parsing a hundred
 * transactions, and the anchors are ordered because the validator will not
 * let the counter move by anything but one.
 *
 * FIND OR CREATE. A thread that does not exist cannot be spent, so the
 * first anchor for an AID mints one and every later anchor spends it. Both
 * paths end with a thread at the identity address carrying its token, and
 * both carry the same envelope — the difference is only whether the chain
 * is being asked to create the token or to move it.
 */
import { Data } from "@lucid-evolution/lucid";
import type { Script, SpendingValidator, UTxO } from "@lucid-evolution/lucid";
import type { QrpayClient } from "../client.js";
import { COLLATERAL_LOVELACE, VALIDITY_SLACK_MS, executeTx, fromTx } from "../actions/_prepare.js";
import { buildIdentityRecord, identityDigest, identityMetadata } from "./anchor.js";
import { quoteDigest, quoteMetadata } from "./quote.js";
import { reputationDigest, reputationMetadata } from "./reputation.js";
import type { Sealer } from "./schema.js";
import { ANYQR_LABEL, CIP170_LABEL } from "./schema.js";
import { MESSAGE_LABEL, messageMetadata } from "../tag.js";
import {
  ANCHOR_REDEEMER,
  IdentityStateDatum,
  IdentityStateSchema,
  THREAD_LOVELACE,
  asciiHex,
  readThreadDatum,
  threadDatum,
  threadName,
} from "./thread.js";

export interface ThreadLocation {
  /** The identity validator's address. */
  address: string;
  /** Its script hash, which is also the thread token's policy id. */
  policyId: string;
  validator: SpendingValidator & Script;
}

/** A thread found on chain, with its datum already decoded. */
export interface FoundThread {
  utxo: UTxO;
  aid: string;
  anchors: number;
  at: number;
  digest: string;
}

/**
 * Find an AID's thread, or report that it has none.
 *
 * FAILS LOUD, NOT EMPTY. A provider that cannot answer must not return
 * `null`, because the caller reads `null` as "no thread yet" and mints a
 * second one — the same mistake `identityAnchors` made when it returned
 * `[]` on a quota refusal. Not knowing must not look like no.
 */
export async function findThread(
  client: QrpayClient,
  where: ThreadLocation,
  aid: string,
): Promise<FoundThread | null> {
  const unit = where.policyId + threadName(aid);
  // Throws on an upstream failure rather than resolving empty; the caller
  // must distinguish "none" from "could not ask".
  const utxos = await client.cfg.lucid.utxosAtWithUnit(where.address, unit);
  const utxo = utxos[0];
  if (!utxo) return null;
  if (!utxo.datum)
    throw new Error(
      `the thread for ${aid.slice(0, 12)}… carries no inline datum; ` +
        "refusing to spend a thread whose state cannot be read",
    );
  const decoded = Data.from(utxo.datum, IdentityStateDatum);
  const read = readThreadDatum(decoded);
  if (read.aid !== aid)
    throw new Error(
      `thread token for ${aid.slice(0, 12)}… carries AID ${read.aid.slice(0, 12)}…`,
    );
  return { utxo, ...read };
}

/**
 * Spend (or open) an AID's thread, carrying an already-built envelope.
 *
 * Shared by identity anchors and rate quotes, because both are
 * attestations BY THE SAME AID and so belong in the same log. `anchors`
 * therefore counts attestations, not identity records — which is what
 * makes "has this AID attested anything?" a single UTxO lookup.
 *
 * CONTENTION IS PER-AID, by design. Two attestations by one desk in quick
 * succession contend for one UTxO and the second must wait a block; two
 * different desks never contend at all, because each AID has its own
 * thread. A singleton would have serialised every merchant in the system.
 */
export async function buildThreadTx(args: {
  client: QrpayClient;
  where: ThreadLocation;
  aid: string;
  /** The digest the datum will carry — already sealed by the caller. */
  digest: string;
  /** The envelope, derived by the caller FROM that same digest. */
  meta: Record<number, unknown>;
  /** Flow step for the CIP-20 tag at label 674. */
  step: "identity" | "quote";
}) {
  const { client, where, aid, digest, meta, step } = args;
  const lucid = client.cfg.lucid;

  const envelopeDigest = (meta[CIP170_LABEL] as { d: string }).d;
  if (asciiHex(envelopeDigest) !== asciiHex(digest))
    throw new Error(
      "derived envelope digest does not equal the datum's — refusing to " +
        "publish an attestation whose enforced state and envelope disagree",
    );

  const found = await findThread(client, where, aid);
  const now = Date.now();
  const datum = threadDatum({
    aid,
    anchors: found ? found.anchors + 1 : 1,
    at: now,
    digest,
  });

  const unit = where.policyId + threadName(aid);
  const threadValue = { lovelace: THREAD_LOVELACE, [unit]: 1n };

  let tx = lucid.newTx();
  if (found) {
    tx = tx
      .collectFrom([found.utxo], ANCHOR_REDEEMER)
      .attach.SpendingValidator(where.validator);
  } else {
    tx = tx
      .mintAssets({ [unit]: 1n }, ANCHOR_REDEEMER)
      .attach.MintingPolicy(where.validator);
  }

  type Meta = Parameters<typeof tx.attachMetadata>[1];
  return await tx
    .pay.ToContract(
      where.address,
      { kind: "inline", value: Data.to(datum, IdentityStateDatum) },
      threadValue,
    )
    .attachMetadata(CIP170_LABEL, meta[CIP170_LABEL] as unknown as Meta)
    .attachMetadata(ANYQR_LABEL, meta[ANYQR_LABEL] as unknown as Meta)
    .attachMetadata(
      MESSAGE_LABEL,
      messageMetadata(step, step === "identity" ? aid.slice(0, 16) : undefined) as unknown as Meta,
    )
    .validFrom(now - VALIDITY_SLACK_MS)
    .validTo(now + 5 * 60_000)
    .complete({ setCollateral: COLLATERAL_LOVELACE });
}

export interface AnchorThroughThreadParams {
  aid: string;
  role: "merchant" | "buyer";
  displayName?: string;
  corridors?: Array<{ rail: string; currency: string }>;
  eciesPubkey?: string;
  claims: Array<{ kind: string; provider: string; identifier: string }>;
  /** Anchors the digest in the AID's KEL and returns the sequence number. */
  seal: Sealer;
  where: ThreadLocation;
}

/**
 * Anchor an identity, spending or opening its thread.
 *
 * The ordering below is forced and must not be rearranged:
 *
 *   1. the record is final (its `createdAt` is inside it)
 *   2. the digest is taken over that record
 *   3. the datum is built carrying the digest
 *   4. the digest is sealed into the AID's key event log
 *   5. the envelope is DERIVED from the datum
 *   6. submit
 *
 * Step 5 is what keeps the envelope and the enforced state from diverging:
 * the `d` an on-chain reader sees is read out of the same datum the
 * validator checked, not recomputed beside it.
 */
export const anchorThroughThread = (client: QrpayClient) => {
  const prepare = (p: AnchorThroughThreadParams) =>
    fromTx(async () => {
      const addr = await client.cfg.lucid.wallet().address();
      const { paymentCredentialOf } = await import("@lucid-evolution/lucid");

      // 1 + 2. One record builder, shared with the plain anchor, so the
      //        digest covers the same bytes either way.
      const identity = buildIdentityRecord(p, paymentCredentialOf(addr).hash);
      const digest = identityDigest(identity);

      // 3. Seal it — after the record is final, before submission, because
      //    the envelope quotes the sequence of the event that sealed it.
      const sequence = await p.seal(digest);

      // 4. Derive the envelope from that same digest, and hand both to the
      //    builder, which refuses to proceed if they disagree.
      return await buildThreadTx({
        client,
        where: p.where,
        aid: p.aid,
        digest,
        meta: identityMetadata(identity, { sequence }) as Record<number, unknown>,
        step: "identity",
      });
    });

  const execute = (p: AnchorThroughThreadParams) => executeTx(prepare(p));
  return { prepare, execute };
};

export interface QuoteThroughThreadParams {
  aid: string;
  corridor: string;
  spreadBps: number;
  referenceRate: number;
  validForMin?: number;
  maxOrderUsdc: bigint;
  seal: Sealer;
  where: ThreadLocation;
}

/**
 * Publish a rate quote through the same thread.
 *
 * A quote is an attestation by the same AID as the identity anchor, so it
 * belongs in the same log rather than a parallel one. Reusing the quote
 * record and digest from `quote.ts` keeps one definition of what a quote
 * is; only the transaction around it changes.
 */
export const quoteThroughThread = (client: QrpayClient) => {
  const prepare = (p: QuoteThroughThreadParams) =>
    fromTx(async () => {
      const lucid = client.cfg.lucid;
      const pkh = (
        await import("@lucid-evolution/lucid")
      ).paymentCredentialOf(await lucid.wallet().address()).hash;
      const now = Date.now();
      const quote = {
        v: 1 as const,
        aid: p.aid,
        pkh,
        corridor: p.corridor,
        spreadBps: p.spreadBps,
        referenceRateMicro: Math.round(p.referenceRate * 1e6),
        validUntil: now + (p.validForMin ?? 1440) * 60_000,
        maxOrderUsdc: p.maxOrderUsdc.toString(),
        at: now,
      };
      const digest = quoteDigest(quote);
      const sequence = await p.seal(digest);
      return await buildThreadTx({
        client,
        where: p.where,
        aid: p.aid,
        digest,
        meta: quoteMetadata(quote, { sequence }) as Record<number, unknown>,
        step: "quote",
      });
    });

  const execute = (p: QuoteThroughThreadParams) => executeTx(prepare(p));
  return { prepare, execute };
};

export { IdentityStateDatum };

export interface ReputationThroughThreadParams {
  /** The RATER's AID — the attestation is published under their identity. */
  aid: string;
  orderId: string;
  /** Payment key hash of the party being rated. Never the rater's own. */
  subject: string;
  role: "merchant" | "buyer";
  /**
   * The attestation's own vocabulary, which is NOT the order-history one.
   * `settled` covers both a buyer-confirmed release and a merchant
   * timeout claim, because to a counterparty they are the same outcome:
   * the trade completed. `resolved_against` is the subject losing an
   * arbitration, which history calls `resolved` without saying who won.
   */
  outcome: "refunded" | "settled" | "disputed" | "resolved_against";
  settleMs: number;
  usdcAmount: bigint;
  fiatCurrency: string;
  seal: Sealer;
  where: ThreadLocation;
}

/**
 * Stamp a counterparty's reputation at close, through the rater's thread.
 *
 * WHOSE THREAD. The rater's, not the subject's. An attestation is a
 * statement BY someone ABOUT someone, and it is sealed in the rater's key
 * event log — so it belongs in the rater's log of what they have attested.
 * A subject cannot be made to advance their own thread by someone else
 * rating them, which is just as well: otherwise anyone could force a
 * desk's counter upward from outside.
 *
 * `reputationMetadata` refuses an attestation whose subject is its rater,
 * because a reputation anyone can mint about themselves is not reputation.
 */
export const reputationThroughThread = (client: QrpayClient) => {
  const prepare = (p: ReputationThroughThreadParams) =>
    fromTx(async () => {
      const { paymentCredentialOf } = await import("@lucid-evolution/lucid");
      const rater = paymentCredentialOf(
        await client.cfg.lucid.wallet().address(),
      ).hash;
      const attestation = {
        v: 1 as const,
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
      const digest = reputationDigest(attestation);
      const sequence = await p.seal(digest);
      return await buildThreadTx({
        client,
        where: p.where,
        aid: p.aid,
        digest,
        meta: reputationMetadata(attestation, p.aid, { sequence }) as Record<
          number,
          unknown
        >,
        step: "identity",
      });
    });

  const execute = (p: ReputationThroughThreadParams) => executeTx(prepare(p));
  return { prepare, execute };
};
