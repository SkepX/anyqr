/**
 * Anchor an anyqr identity on chain as a CIP-0170 attestation.
 *
 * Writes an `ATTEST` envelope at metadata label 170 beside the anyqr record
 * at label 1170, signed and paid by the identity's own wallet, and reads
 * back. Label 170 carries authority, 1170 carries meaning.
 *
 * CONFORMANCE. CIP-0170 requires `i` to be a KERI AID in CESR qb64 and `d`
 * to be a Blake3-256 digest under derivation code `E`, also qb64. Both are
 * now exactly that — see `cesr.ts`, which is cross-checked against
 * signify-ts's reference implementation. Earlier versions wrote `"X" +
 * hex` for both, a deliberate non-code so a verifier would reject them;
 * those anchors are not CIP-0170 attestations and do not count as such.
 *
 * The caller supplies the AID. This module will not invent one: an
 * identifier's authority comes from key material and, for the rotatable
 * forms, a key event log — none of which an encoder can manufacture. See
 * `aid.ts` for deriving a basic AID from a key, or pass one issued by an
 * agent.
 *
 * HOW AN ATTEST IS AUTHENTICATED — and what is still missing.
 *
 * The envelope carries no signature. A verifier establishes authority in
 * four steps, and only the second is satisfied by this module:
 *
 *   1. An `AUTH_BEGIN` for the AID has been published on chain, and no
 *      `AUTH_END` has superseded it. REQUIRED BEFORE ANY ATTEST.
 *   2. The digest `d` recomputes over the attested record.   <- done here
 *   3. The AID's key event log holds an interaction event at sequence `s`
 *      whose seal is `d`.
 *   4. The ATTEST falls between the AUTH_BEGIN and any AUTH_END.
 *
 * Steps 1, 3 and 4 need a key event log, which needs an agent. Until then
 * an anchor written here is well-formed CESR that no verifier will accept —
 * so `identityMetadata` demands a seal reference rather than defaulting to
 * `s: "0"`, and `checkAnchorConformance` reports what is unverifiable
 * instead of passing it silently.
 *
 * ORDERING. `d` must exist before the seal can contain it, and the seal
 * must exist before this transaction is submitted. So: build the record,
 * take `identityDigest`, anchor that digest in the AID's KEL, then anchor
 * on chain quoting the sequence number of the event you just wrote.
 */
import { z } from "zod";
import type { QrpayClient } from "../client.js";
import { walletPkh } from "../actions/_common.js";
import { COLLATERAL_LOVELACE, executeTx, fromTx, parseParams } from "../actions/_prepare.js";
import {
  ANYQR_LABEL,
  CIP170_LABEL,
  ClaimKind,
  type Identity,
  type Sealer,
} from "./schema.js";
import { digestOf, isQb64 } from "./cesr.js";
import { MESSAGE_LABEL, messageMetadata } from "../tag.js";
import { aidShape, assertAid, canCarrySeal } from "./aid.js";

/** Cardano rejects metadata strings over 64 bytes; nothing below may exceed it. */
const MAX_METADATA_STRING = 64;

const AnchorParams = z.object({
  /** The signer's KERI AID, CESR qb64. Required — nothing is invented. */
  aid: z.string().refine(isQb64, {
    message:
      "aid must be a KERI AID in CESR qb64 (e.g. B… basic, or E… self-addressing)",
  }),
  /**
   * Sequence number, hex, of the KEL interaction event whose seal is this
   * record's digest. Anchor that seal BEFORE calling this — see the
   * ordering note at the top of the file.
   */
  /**
   * Takes the seal and reports the sequence it landed at. See `Sealer`:
   * this cannot be a plain sequence number, because the digest the seal
   * must contain covers fields built below.
   */
  seal: z.custom<Sealer>((v) => typeof v === "function", {
    message: "seal must be a function taking a digest and returning a sequence",
  }),
  role: z.enum(["merchant", "buyer"]),
  displayName: z.string().min(1).max(48).optional(),
  /** Merchant only. At least one rail they can settle. */
  corridors: z
    .array(z.object({ rail: z.string().max(12), currency: z.string().length(3) }))
    .optional(),
  /** Merchant only. secp256k1 pubkey buyers encrypt the shop QR to. */
  eciesPubkey: z.string().regex(/^[0-9a-f]{128}$/).optional(),
  /** Claim hashes already proved off chain via Reclaim. */
  claims: z
    .array(
      z.object({
        kind: ClaimKind,
        provider: z.string().max(32),
        identifier: z.string().max(MAX_METADATA_STRING),
      }),
    )
    .default([]),
});
export type AnchorIdentityParams = z.input<typeof AnchorParams>;

/**
 * The key event log event that authorises an attestation.
 *
 * `sequence` is the KEL event's sequence number, hex, as CIP-0170 writes
 * it at `s`. It is not cosmetic: it is what tells a verifier which event to
 * look in for the seal.
 */
export interface KelSeal {
  sequence: string;
}

/**
 * The `d` value for an identity record.
 *
 * Exposed separately because of the ordering above: the seal anchored in
 * the KEL has to contain this digest, so the caller needs it before there
 * is a transaction to build.
 */
export function identityDigest(identity: Identity): string {
  assertAid(identity.aid);
  return digestOf(identityBody(identity));
}

/** Split anything that could exceed the 64-byte metadata limit. */
const chunk = (s: string): string | string[] =>
  s.length <= MAX_METADATA_STRING
    ? s
    : (s.match(/.{1,64}/g) ?? [s]);

/**
 * Build the two metadata blocks for an identity anchor.
 *
 * Label 170 carries authority, label 1170 carries meaning. Kept separate so
 * an indexer can verify the first without understanding the second.
 */
/** The anyqr record at label 1170. One builder, so the digest and the
 *  metadata can never be computed over different bytes. */
function identityBody(identity: Identity): Record<string, unknown> {
  const body: Record<string, unknown> = {
    v: identity.v,
    role: identity.role,
    pkh: identity.pkh,
    at: identity.createdAt,
    claims: identity.claims.map((c) => ({
      k: c.kind,
      p: c.provider,
      i: chunk(c.identifier),
    })),
  };
  if (identity.displayName) body.name = identity.displayName;
  if (identity.role === "merchant") {
    body.corridors = identity.corridors.map((c) => `${c.rail}:${c.currency}`);
    body.ecies = chunk(identity.eciesPubkey);
  }
  return body;
}

/**
 * Build the two metadata blocks for an identity anchor.
 *
 * Label 170 carries authority, label 1170 carries meaning. Kept separate so
 * an indexer can verify the first without understanding the second.
 *
 * `seal` is required. It used to default to sequence 0, which produced an
 * envelope pointing at a key event log event that did not exist — well
 * formed, and unverifiable. Making it an argument puts the burden where it
 * belongs: on a caller who has actually written the seal.
 */
export function identityMetadata(
  identity: Identity,
  seal: KelSeal,
): {
  [CIP170_LABEL]: Record<string, unknown>;
  [ANYQR_LABEL]: Record<string, unknown>;
} {
  assertAid(identity.aid);
  if (!/^[0-9a-f]+$/.test(seal.sequence))
    throw new Error(
      `seal.sequence must be a lowercase hex string, got ${JSON.stringify(seal.sequence)}`,
    );
  if (!canCarrySeal(identity.aid))
    throw new Error(
      `aid ${identity.aid.slice(0, 12)}… is a basic prefix with no key event log, ` +
        "so no ATTEST seal can exist for it — issue a self-addressing AID through an agent",
    );

  const body = identityBody(identity);
  return {
    [CIP170_LABEL]: {
      t: "ATTEST",
      i: chunk(identity.aid),
      // Blake3-256 over the canonical JSON of `body`, qb64 under code E.
      // Canonical, because a verifier recomputes this from metadata it
      // read back off the chain, where key order is not ours to control.
      d: digestOf(body),
      s: seal.sequence,
      v: { v: "1.0" },
    },
    [ANYQR_LABEL]: { kind: "identity", body },
  };
}

/**
 * Anchor the caller's identity.
 *
 * The transaction pays the wallet's own address — it exists only to carry
 * metadata, and self-payment keeps the value movement a no-op. The buyer or
 * merchant signs and pays for it themselves, so the fee counts as theirs.
 */
/**
 * Build the record an anchor publishes.
 *
 * Extracted so the plain anchor and the thread anchor construct it
 * identically. The digest covers every field below, including the
 * `createdAt` stamped here — so two builders producing "the same" record
 * by different code is exactly the divergence the seal-ordering tests
 * exist to catch. There is one builder.
 */
export function buildIdentityRecord(
  p: {
    aid: string;
    role: "merchant" | "buyer";
    displayName?: string;
    corridors?: Array<{ rail: string; currency: string }>;
    eciesPubkey?: string;
    claims: Array<{ kind: string; provider: string; identifier: string }>;
  },
  pkh: string,
): Identity {
  const now = Date.now();
  return {
    v: 1 as const,
    aid: p.aid,
    pkh,
    createdAt: now,
    claims: p.claims.map((c) => ({ ...c, provedAt: now })),
    ...(p.role === "merchant"
      ? {
          role: "merchant" as const,
          displayName: p.displayName ?? "merchant",
          corridors: p.corridors!,
          eciesPubkey: p.eciesPubkey!,
        }
      : { role: "buyer" as const, displayName: p.displayName }),
  } as Identity;
}

export const anchorIdentity = (client: QrpayClient) => {
  const prepare = (raw: AnchorIdentityParams) =>
    parseParams(AnchorParams, raw).asyncAndThen((p) =>
      fromTx(async () => {
        const lucid = client.cfg.lucid;
        const pkh = await walletPkh(lucid);
        const addr = await lucid.wallet().address();

        if (p.role === "merchant" && (!p.corridors?.length || !p.eciesPubkey))
          throw new Error("a merchant anchor needs corridors and an ecies pubkey");

        const identity = buildIdentityRecord(p, pkh);

        // The digest covers `identity`, so the seal has to be taken over
        // this exact record — including the `createdAt` stamped above —
        // and only then can the envelope quote a sequence.
        const sequence = await p.seal(identityDigest(identity));
        const meta = identityMetadata(identity, { sequence });
        const tx = lucid.newTx().pay.ToAddress(addr, { lovelace: 2_000_000n });
        // Lucid types metadata as a CBOR-ish union; ours is a plain JSON
        // object, which the encoder accepts but the type does not name.
        type Meta = Parameters<typeof tx.attachMetadata>[1];
        return await tx
          .attachMetadata(CIP170_LABEL, meta[CIP170_LABEL] as unknown as Meta)
          .attachMetadata(ANYQR_LABEL, meta[ANYQR_LABEL] as unknown as Meta)
          // Identity transactions are counted as their own integration, so
          // they carry the same tag as the escrow flow.
          .attachMetadata(
            MESSAGE_LABEL,
            messageMetadata("identity") as unknown as Meta,
          )
          .complete({ setCollateral: COLLATERAL_LOVELACE });
      }),
    );

  const execute = (raw: AnchorIdentityParams) => executeTx(prepare(raw));
  return { prepare, execute };
};

/* -------------------------------------------------------------------- */
/* Reading it back                                                       */
/* -------------------------------------------------------------------- */

/** One anchored identity, as reconstructed from chain metadata. */
export interface AnchoredIdentity {
  txHash: string;
  aid: string;
  /** Whether `aid` is a well-formed CESR qb64 identifier. */
  aidValid: boolean;
  /** Derivation code, when the aid is well formed. */
  aidCode?: string;
  /** The `d` digest as written in the envelope. */
  digest: string;
  /** Whether `d` matches a digest recomputed over the record we read back. */
  digestValid: boolean;
  /** Sequence number from the envelope, as written (hex). */
  sequence: string;
  role: "merchant" | "buyer";
  pkh: string;
  displayName?: string;
  corridors: string[];
  claims: Array<{ kind: string; provider: string; identifier: string }>;
  anchoredAt: number;
}

const join = (v: unknown): string => (Array.isArray(v) ? v.join("") : String(v ?? ""));

/**
 * Rebuild an identity from a transaction's metadata.
 *
 * Writing metadata is the easy half; this is the half that proves the
 * anchor is real, because it round-trips the record back out of the chain
 * rather than trusting what we think we wrote.
 */
export function parseIdentityMetadata(
  txHash: string,
  labels: Record<string, unknown>,
): AnchoredIdentity | null {
  const env = labels[String(CIP170_LABEL)] as Record<string, unknown> | undefined;
  const app = labels[String(ANYQR_LABEL)] as Record<string, unknown> | undefined;
  if (!env || !app || env.t !== "ATTEST") return null;
  if (app.kind !== "identity") return null;

  const body = app.body as Record<string, unknown>;
  const role = body.role === "merchant" ? "merchant" : "buyer";
  const aid = join(env.i);
  const shape = aidShape(aid);
  // The point of a digest is that a reader can recompute it. Doing so here
  // is what distinguishes an attestation from a decorative hash: if `body`
  // was altered after signing, or we serialised it differently from the
  // writer, this is where it shows.
  const digest = join(env.d);
  return {
    txHash,
    aid,
    aidValid: shape.valid,
    aidCode: shape.code,
    digest,
    digestValid: isQb64(digest) && digest === digestOf(body),
    sequence: String(env.s ?? ""),
    role,
    pkh: String(body.pkh ?? ""),
    displayName: body.name ? String(body.name) : undefined,
    corridors: Array.isArray(body.corridors) ? body.corridors.map(String) : [],
    claims: Array.isArray(body.claims)
      ? body.claims.map((c: Record<string, unknown>) => ({
          kind: String(c.k),
          provider: String(c.p),
          identifier: join(c.i),
        }))
      : [],
    anchoredAt: Number(body.at ?? 0),
  };
}

/* -------------------------------------------------------------------- */
/* Conformance                                                           */
/* -------------------------------------------------------------------- */

/**
 * Everything about an anchor that can be judged without fetching a KEL.
 *
 * Deliberately NOT a pass/fail verdict: CIP-0170 verification has four
 * steps and two of them need the AID's key event log, which this process
 * cannot reach. `problems` are defects visible offline — an anchor with
 * any of these will never verify. `unchecked` names the steps a real
 * verifier still has to perform, so a clean `problems` list is never
 * mistaken for a verified attestation.
 */
export function checkAnchorConformance(
  anchored: AnchoredIdentity | null,
): string[] {
  if (!anchored) return ["not a CIP-0170 anyqr identity anchor"];
  const problems: string[] = [];
  if (!anchored.aidValid)
    problems.push(`aid is not CESR qb64: ${anchored.aid.slice(0, 16)}…`);
  else if (!canCarrySeal(anchored.aid))
    // A basic prefix has no key event log, so the seal this ATTEST points
    // at cannot exist. Structurally unverifiable, not merely unverified.
    problems.push(
      `aid ${anchored.aid.slice(0, 12)}… is a basic prefix with no key event log, ` +
        "so the ATTEST seal it points at cannot exist",
    );
  if (!anchored.digestValid)
    problems.push("digest does not match the record it attests");
  if (!/^[0-9a-f]+$/.test(anchored.sequence))
    problems.push(`sequence is not a hex string: ${anchored.sequence}`);
  if (!anchored.pkh) problems.push("record names no wallet");
  return problems;
}

/** The CIP-0170 verification steps that need the AID's key event log. */
export function unverifiableOffline(): string[] {
  return [
    "an AUTH_BEGIN for this aid is published on chain and not superseded by an AUTH_END",
    "the aid's key event log holds an event at this sequence whose seal is this digest",
    "this attestation falls between that AUTH_BEGIN and any AUTH_END",
  ];
}
