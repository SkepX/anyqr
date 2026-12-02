/**
 * AUTH_BEGIN and AUTH_END — publishing and revoking signing authority.
 *
 * These are the two CIP-0170 envelopes that bracket an attestation. The
 * spec's verification has four steps, and these are the first and the
 * fourth:
 *
 *   1. an AUTH_BEGIN for the AID is published and not superseded
 *   2. the digest recomputes over the attested record
 *   3. the AID's key event log holds the seal at the quoted sequence
 *   4. the attestation falls between that AUTH_BEGIN and any AUTH_END
 *
 * Steps 2 and 3 live in `anchor.ts` and `agent.ts`. This module is the
 * other two.
 *
 * WHAT IS OURS AND WHAT IS NOT. The envelope, the chunking, the parsing and
 * the authority-period check are ours, and they are complete here. The
 * CREDENTIAL CHAIN at `c` is an ACDC byte-stream issued through KERI — it
 * comes from `credentials().get(said, true)` on a signify client, against a
 * schema whose SAID resolves. Issuing that credential is KERI operational
 * work, so it is an input rather than something this module invents: a
 * chain we fabricated would be a chain that establishes nothing.
 */
import { z } from "zod";
import type { QrpayClient } from "../client.js";
import { COLLATERAL_LOVELACE, executeTx, fromTx, parseParams } from "../actions/_prepare.js";
import { MESSAGE_LABEL, messageMetadata } from "../tag.js";
import { isQb64 } from "./cesr.js";
import { assertAid } from "./aid.js";
import { CIP170_LABEL } from "./schema.js";

/** Cardano rejects metadata strings over 64 bytes. */
const MAX_METADATA_STRING = 64;

/** Version block. CIP version always; KERI and ACDC on authority events. */
export interface AuthVersions {
  /** CIP-0170 version, e.g. "1.0". */
  v: string;
  /** KERI version, e.g. "KERI10". */
  k: string;
  /** ACDC version, e.g. "ACDC10". */
  a: string;
}

export const DEFAULT_VERSIONS: AuthVersions = {
  v: "1.0",
  k: "KERI10",
  a: "ACDC10",
};

/**
 * Split a byte-stream into metadata-sized pieces.
 *
 * A credential chain is far longer than 64 bytes and Cardano rejects any
 * metadata string past that, so `c` is a list.
 *
 * The budget is in BYTES and the cut is on CHARACTER boundaries, and it has
 * to be both. Slicing the encoded bytes at 64 splits a multi-byte
 * character, which decodes to a replacement character — three bytes where
 * one slice-worth was expected, so the chunk comes out LONGER than the
 * limit and the stream no longer reassembles. Counting characters instead
 * overruns the limit the moment anything non-ASCII appears. A chain is
 * CESR, so ASCII, and for ASCII the two agree; this is correct for the case
 * where they do not.
 */
export function chunkStream(stream: string): string[] {
  if (stream.length === 0) throw new Error("nothing to chunk");
  const encoder = new TextEncoder();
  const out: string[] = [];
  let current = "";
  let size = 0;
  // Iterate code points, so a surrogate pair is never split either.
  for (const ch of stream) {
    const width = encoder.encode(ch).length;
    if (width > MAX_METADATA_STRING)
      throw new Error(
        `a single character of ${width} bytes cannot fit a ${MAX_METADATA_STRING}-byte metadata string`,
      );
    if (size + width > MAX_METADATA_STRING) {
      out.push(current);
      current = "";
      size = 0;
    }
    current += ch;
    size += width;
  }
  if (current) out.push(current);
  return out;
}

/** Reassemble a chunked stream. */
export const joinStream = (chunks: readonly string[]): string => chunks.join("");

export interface AuthorityParams {
  /** The signer's AID, CESR qb64. */
  aid: string;
  /** SAID of the leaf credential's schema, CESR qb64. */
  schemaSaid: string;
  /**
   * The credential chain, as a CESR byte-stream.
   *
   * From `credentials().get(said, true)`. Not something to hand-roll — a
   * fabricated chain establishes nothing and a verifier will say so.
   */
  credentialChain: string;
  versions?: AuthVersions;
  /** Optional indexing aid, carried through verbatim. */
  meta?: Record<string, unknown>;
}

const Params = z.object({
  aid: z.string().refine(isQb64, { message: "aid must be CESR qb64" }),
  schemaSaid: z
    .string()
    .refine(isQb64, { message: "schemaSaid must be a CESR qb64 SAID" }),
  credentialChain: z.string().min(1, "a credential chain is required"),
  versions: z.custom<AuthVersions>().optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
});

/** Build an authority envelope, for either end of the period. */
function authorityMetadata(
  t: "AUTH_BEGIN" | "AUTH_END",
  p: AuthorityParams,
): { [CIP170_LABEL]: Record<string, unknown> } {
  assertAid(p.aid);
  if (!isQb64(p.schemaSaid))
    throw new Error(`schemaSaid is not CESR qb64: ${p.schemaSaid.slice(0, 16)}…`);
  if (!p.credentialChain.length)
    throw new Error(
      "a credential chain is required: AUTH_BEGIN publishes the chain that " +
        "establishes authority, and an empty one establishes none",
    );

  const envelope: Record<string, unknown> = {
    t,
    i: p.aid,
    s: p.schemaSaid,
    c: chunkStream(p.credentialChain),
    v: p.versions ?? DEFAULT_VERSIONS,
  };
  if (p.meta) envelope.m = p.meta;
  return { [CIP170_LABEL]: envelope };
}

export const authBeginMetadata = (p: AuthorityParams) =>
  authorityMetadata("AUTH_BEGIN", p);

export const authEndMetadata = (p: AuthorityParams) =>
  authorityMetadata("AUTH_END", p);

/* -------------------------------------------------------------------- */
/* Reading them back                                                     */
/* -------------------------------------------------------------------- */

export interface PublishedAuthority {
  txHash: string;
  t: "AUTH_BEGIN" | "AUTH_END";
  aid: string;
  aidValid: boolean;
  schemaSaid: string;
  /** The reassembled credential chain. */
  credentialChain: string;
  versions: Partial<AuthVersions>;
  /** Unix ms of the block that carried it, when the caller knows it. */
  at?: number;
}

const join = (v: unknown): string =>
  Array.isArray(v) ? v.map(String).join("") : String(v ?? "");

export function parseAuthorityMetadata(
  txHash: string,
  labels: Record<string, unknown>,
  at?: number,
): PublishedAuthority | null {
  const env = labels[String(CIP170_LABEL)] as Record<string, unknown> | undefined;
  if (!env) return null;
  if (env.t !== "AUTH_BEGIN" && env.t !== "AUTH_END") return null;

  const aid = join(env.i);
  const chain = Array.isArray(env.c) ? joinStream(env.c.map(String)) : join(env.c);
  if (!chain) return null;

  return {
    txHash,
    t: env.t,
    aid,
    aidValid: isQb64(aid),
    schemaSaid: join(env.s),
    credentialChain: chain,
    versions: (env.v ?? {}) as Partial<AuthVersions>,
    at,
  };
}

/* -------------------------------------------------------------------- */
/* Verification steps 1 and 4                                            */
/* -------------------------------------------------------------------- */

/** Why an attestation falls outside its signer's authority, if it does. */
export interface AuthorityVerdict {
  /** Whether an attestation at `at` is inside a published authority period. */
  authorised: boolean;
  /** The AUTH_BEGIN that authorises it, when one does. */
  begin?: PublishedAuthority;
  /** The AUTH_END that revoked it, when one did. */
  end?: PublishedAuthority;
  reasons: string[];
}

/**
 * Whether an AID was authorised to attest at a given moment.
 *
 * CIP-0170's first and fourth steps together: find an AUTH_BEGIN for the
 * AID that precedes the attestation, and make sure no AUTH_END superseded
 * it before the attestation was made.
 *
 * Both are needed, and separately: an attestation made before any
 * AUTH_BEGIN is unauthorised, and so is one made after an AUTH_END, and the
 * two failures mean different things — the first is premature, the second
 * is revoked.
 */
export function checkAuthority(
  aid: string,
  attestedAt: number,
  authorities: readonly PublishedAuthority[],
): AuthorityVerdict {
  const mine = authorities
    .filter((a) => a.aid === aid && a.aidValid && a.at !== undefined)
    .sort((x, y) => (x.at ?? 0) - (y.at ?? 0));

  const begin = [...mine]
    .reverse()
    .find((a) => a.t === "AUTH_BEGIN" && (a.at ?? 0) <= attestedAt);

  if (!begin)
    return {
      authorised: false,
      reasons: [
        mine.some((a) => a.t === "AUTH_BEGIN")
          ? "the attestation predates every AUTH_BEGIN for this aid"
          : "no AUTH_BEGIN is published for this aid",
      ],
    };

  // An AUTH_END only revokes an authority that began before it.
  const end = mine.find(
    (a) =>
      a.t === "AUTH_END" &&
      (a.at ?? 0) > (begin.at ?? 0) &&
      (a.at ?? 0) <= attestedAt,
  );

  if (end)
    return {
      authorised: false,
      begin,
      end,
      reasons: ["authority was revoked by an AUTH_END before this attestation"],
    };

  return { authorised: true, begin, reasons: [] };
}

/* -------------------------------------------------------------------- */
/* Publishing                                                            */
/* -------------------------------------------------------------------- */

const publish = (t: "AUTH_BEGIN" | "AUTH_END") => (client: QrpayClient) => {
  const prepare = (raw: AuthorityParams) =>
    parseParams(Params, raw).asyncAndThen((p) =>
      fromTx(async () => {
        const lucid = client.cfg.lucid;
        const addr = await lucid.wallet().address();
        const meta = authorityMetadata(t, p as AuthorityParams);
        // Self-payment: the transaction exists to carry metadata, and the
        // AID's own wallet signs and pays for it.
        const tx = lucid.newTx().pay.ToAddress(addr, { lovelace: 2_000_000n });
        type Meta = Parameters<typeof tx.attachMetadata>[1];
        return await tx
          .attachMetadata(CIP170_LABEL, meta[CIP170_LABEL] as unknown as Meta)
          .attachMetadata(
            MESSAGE_LABEL,
            messageMetadata("identity") as unknown as Meta,
          )
          .complete({ setCollateral: COLLATERAL_LOVELACE });
      }),
    );
  const execute = (raw: AuthorityParams) => executeTx(prepare(raw));
  return { prepare, execute };
};

export const publishAuthBegin = publish("AUTH_BEGIN");
export const publishAuthEnd = publish("AUTH_END");
