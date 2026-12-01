/**
 * The identity state thread: one UTxO per AID, holding that identifier's
 * anchor log.
 *
 * WHY THIS EXISTS. Before it, an identity anchor was a wallet self-payment
 * carrying metadata, and three things followed from that:
 *
 *   - "Has this AID anchored?" meant downloading the last hundred
 *     transactions at label 1170 and parsing each one. O(history), unable
 *     to answer past the window, and a large part of why this project
 *     keeps meeting Blockfrost's rate limits.
 *   - Nothing ordered anchors, so a record meant to sit beside a key event
 *     log was a pile rather than a log.
 *   - Nothing bound an anchor to any state a script could check.
 *
 * The thread fixes the first two outright. The third it fixes PARTLY, and
 * the limit is the ledger's: a Plutus V3 script context carries no
 * transaction metadata, so no Cardano validator can read the CIP-0170
 * envelope at label 170, the anyqr record at 1170, or the CIP-20 tag at
 * 674. What the validator enforces instead is the digest and AID in the
 * datum — and this module DERIVES the envelope from that same datum, so
 * our builder cannot produce two different answers. A verifier comparing
 * the thread's digest against the envelope's catches the one case left,
 * which is somebody bypassing this module.
 *
 * BUILDER ORDER IS FORCED, and more so than before, because the digest now
 * covers data a script enforces:
 *
 *   build record -> digest -> build datum carrying it -> seal digest ->
 *   derive envelope from datum -> submit
 *
 * The seal must exist before submission, because an ATTEST quotes the
 * sequence number of the key event that sealed it. The datum must carry
 * the digest before the seal, because the digest is what gets sealed.
 */
import { blake2b } from "@noble/hashes/blake2.js";
import { Data, type Script, type SpendingValidator } from "@lucid-evolution/lucid";
import type { Blueprint } from "../blueprint.js";

/** `identity.identity.spend` and `.mint` share a hash: one validator, two purposes. */
export const IDENTITY_SPEND_TITLE = "identity.identity.spend";
export const IDENTITY_MINT_TITLE = "identity.identity.mint";

/**
 * Min-ADA locked in a thread.
 *
 * Deliberately NOT a fee lever. The CBOR for 2 ADA and 50 ADA differs by a
 * byte, so a larger lock buys nothing but a larger lock — and this ADA is
 * the merchant's, parked for as long as the thread lives.
 */
export const THREAD_LOVELACE = 2_000_000n;

/** The on-chain `IdentityState`, field order matching the Aiken record. */
export const IdentityStateSchema = Data.Object({
  /** CESR qb64 AID as ASCII bytes. Immutable for the thread's life. */
  aid: Data.Bytes(),
  /** Anchors published. Advances by exactly one. */
  anchors: Data.Integer(),
  /** POSIX ms, inside the transaction's validity range. */
  last_at: Data.Integer(),
  /** CESR qb64 digest under code `E`, as ASCII bytes. */
  digest: Data.Bytes(),
});
export type IdentityStateDatum = Data.Static<typeof IdentityStateSchema>;
export const IdentityStateDatum = IdentityStateSchema as unknown as IdentityStateDatum;

/**
 * Thread actions.
 *
 * APPEND ONLY, from this its first commit: a constructor's position is its
 * on-chain tag, so a new action goes at the end or it renumbers one the
 * chain already speaks.
 */
export const IdentityActionSchema = Data.Enum([Data.Literal("Anchor")]);
export type IdentityAction = Data.Static<typeof IdentityActionSchema>;
export const IdentityAction = IdentityActionSchema as unknown as IdentityAction;

/**
 * `Anchor` on the wire: constructor 0, no fields.
 *
 * Encoded explicitly rather than through the schema above, because Lucid
 * collapses a single-member `Data.Enum` to void and refuses to cast it —
 * "Could not type cast to void". The schema is kept for the moment a
 * second action exists, and `anchorRedeemer` is pinned by a test to the
 * constructor index Aiken assigns, which is what actually has to match.
 */
export const ANCHOR_REDEEMER = "d87980";

/** ASCII bytes of a qb64 string, as the hex that Data.Bytes wants. */
export const asciiHex = (s: string): string =>
  Buffer.from(s, "utf8").toString("hex");

/** Back the other way, for reading a datum off the chain. */
export const hexAscii = (hex: string): string =>
  Buffer.from(hex, "hex").toString("utf8");

/**
 * The asset name of an AID's thread token: blake2b-224 of the AID's ASCII.
 *
 * A hash and not the AID itself, because an asset name is capped at 32
 * bytes and a qb64 AID is 44. One-way and total, so exactly one token name
 * exists per identifier and nobody chooses which thread they open. Must
 * match `thread_name` in the Aiken rules exactly or nothing will validate.
 */
export function threadName(aid: string): string {
  return Buffer.from(
    blake2b(Buffer.from(aid, "utf8"), { dkLen: 28 }),
  ).toString("hex");
}

/** The identity validator, for either purpose — they share a compiled script. */
export function identityValidator(
  blueprint: Blueprint,
): SpendingValidator & Script {
  const v = blueprint.validators.find((x) => x.title === IDENTITY_SPEND_TITLE);
  if (!v)
    throw new Error(
      `"${IDENTITY_SPEND_TITLE}" not found in the blueprint — run \`aiken build\``,
    );
  return { type: "PlutusV3", script: v.compiledCode };
}

/**
 * The datum for an anchor, built FROM the digest rather than beside it.
 *
 * `anchors` is the new count: 1 when opening a thread, old + 1 when
 * advancing. The caller decides which, because only the caller knows
 * whether a thread was found.
 */
export function threadDatum(args: {
  aid: string;
  anchors: number;
  at: number;
  digest: string;
}): IdentityStateDatum {
  return {
    aid: asciiHex(args.aid),
    anchors: BigInt(args.anchors),
    last_at: BigInt(args.at),
    digest: asciiHex(args.digest),
  } as IdentityStateDatum;
}

/** Read a thread's datum back into plain values. */
export function readThreadDatum(datum: IdentityStateDatum): {
  aid: string;
  anchors: number;
  at: number;
  digest: string;
} {
  return {
    aid: hexAscii(datum.aid),
    anchors: Number(datum.anchors),
    at: Number(datum.last_at),
    digest: hexAscii(datum.digest),
  };
}
