/**
 * The seal has to cover the record that actually gets published.
 *
 * This is the whole authenticity claim of a CIP-0170 attestation. The
 * envelope at label 170 carries no signature — `d` is a digest, and the
 * only thing that makes it an assertion by anyone is that the same digest
 * sits in the controller's key event log at the quoted sequence. If the
 * digest in the envelope is taken over bytes nobody sealed, the
 * attestation is well formed, names a real KEL event, and means nothing.
 *
 * Every publisher here used to take a sequence NUMBER from its caller and
 * then build the record itself, stamping `Date.now()` and reading the
 * wallet's key hash — both of which the digest covers. So the caller had
 * to seal a digest of a record that did not exist yet, and the record
 * finally written hashed to something else. Nothing on the happy path
 * showed it: the transaction built, submitted, parsed and read back
 * correctly, and only verification step 3 against a real KEL would have
 * failed. The live `e2e:keri` suite passed throughout, because it builds
 * the record and calls `identityMetadata` directly rather than going
 * through `prepare` — it was testing a path the app does not use.
 *
 * So these tests drive the real `prepare`, with the thinnest possible
 * stand-in for Lucid, and assert two things per publisher: the digest the
 * sealer was handed is the digest in the envelope, and that digest
 * recomputes over the body published at label 1170.
 */
import { describe, expect, it } from "vitest";
import { Constr, Data, credentialToAddress } from "@lucid-evolution/lucid";
import type { LucidEvolution } from "@lucid-evolution/lucid";
import {
  ANCHOR_REDEEMER,
  ANYQR_LABEL,
  CIP170_LABEL,
  anchorIdentity,
  hexAscii,
  identityDigest,
  identityMetadata,
  publishQuote,
  publishReputation,
  quoteDigest,
  reputationDigest,
  threadDatum,
  threadName,
} from "../index.js";
import type { Identity, QrpayClient } from "../index.js";

/** A real transferable AID, so a seal can exist for it at all. */
const AID = "EF5knmQtlZeSrKQgsxZkIvuXf1RP-Mknk9xpB5MuO0gJ";
const PKH = "aa".repeat(28);
const ADDR = credentialToAddress("Preprod", { type: "Key", hash: PKH });

type Captured = Record<number, Record<string, unknown>>;

/**
 * Enough Lucid to let `prepare` run: an address to read a key hash from,
 * and a transaction builder that records the metadata attached to it.
 */
function stand(): { client: QrpayClient; meta: Captured } {
  const meta: Captured = {};
  const tx = {
    pay: { ToAddress: () => tx },
    attachMetadata: (label: number, m: Record<string, unknown>) => {
      meta[label] = m;
      return tx;
    },
    complete: async () => ({ prepared: true }),
  };
  const lucid = {
    wallet: () => ({ address: async () => ADDR }),
    newTx: () => tx,
  } as unknown as LucidEvolution;
  return { client: { cfg: { lucid } } as QrpayClient, meta };
}

/** Records what the publisher asked to have sealed. */
function sealer(sequence = "3") {
  const seen: string[] = [];
  return {
    seen,
    seal: async (digest: string) => {
      seen.push(digest);
      return sequence;
    },
  };
}

describe("a published attestation is sealed over what it publishes", () => {
  it("identity: the envelope's digest is the one the sealer was handed", async () => {
    const { client, meta } = stand();
    const s = sealer("5");

    const res = await anchorIdentity(client).prepare({
      aid: AID,
      role: "buyer",
      displayName: "Asha",
      claims: [],
      seal: s.seal,
    });
    expect(res.isOk()).toBe(true);

    const env = meta[CIP170_LABEL];
    expect(s.seen).toHaveLength(1);
    expect(env.d).toBe(s.seen[0]);
    expect(env.s).toBe("5");
  });

  it("identity: that digest recomputes over the record on chain", async () => {
    const { client, meta } = stand();
    const s = sealer();
    await anchorIdentity(client).prepare({
      aid: AID,
      role: "buyer",
      claims: [],
      seal: s.seal,
    });

    const body = meta[ANYQR_LABEL].body as Record<string, unknown>;
    // Rebuild the Identity a reader would, from the published body alone.
    const rebuilt = {
      v: 1 as const,
      aid: AID,
      pkh: body.pkh as string,
      createdAt: body.at as number,
      claims: [],
      role: "buyer" as const,
    };
    expect(identityDigest(rebuilt)).toBe(meta[CIP170_LABEL].d);
  });

  it("quote: the envelope's digest is the one the sealer was handed", async () => {
    const { client, meta } = stand();
    const s = sealer("7");

    const res = await publishQuote(client).prepare({
      aid: AID,
      corridor: "UPI:INR",
      spreadBps: 140,
      referenceRate: 94.262076,
      validForMin: 60,
      maxOrderUsdc: 50_000_000n,
      seal: s.seal,
    });
    expect(res.isOk()).toBe(true);

    const env = meta[CIP170_LABEL];
    expect(s.seen).toHaveLength(1);
    expect(env.d).toBe(s.seen[0]);
    expect(env.s).toBe("7");
  });

  it("quote: that digest recomputes over the body on chain", async () => {
    const { client, meta } = stand();
    const s = sealer();
    await publishQuote(client).prepare({
      aid: AID,
      corridor: "UPI:INR",
      spreadBps: 140,
      referenceRate: 94.262076,
      maxOrderUsdc: 50_000_000n,
      seal: s.seal,
    });

    const body = meta[ANYQR_LABEL].body as never;
    expect(quoteDigest(body)).toBe(meta[CIP170_LABEL].d);
  });

  it("reputation: the envelope's digest is the one the sealer was handed", async () => {
    const { client, meta } = stand();
    const s = sealer("9");

    const res = await publishReputation(client).prepare({
      aid: AID,
      orderId: "8291dbc505275142",
      subject: "bb".repeat(28),
      role: "merchant",
      outcome: "settled",
      settleMs: 42_000,
      usdcAmount: 4_000_000n,
      fiatCurrency: "INR",
      seal: s.seal,
    });
    expect(res.isOk()).toBe(true);

    const env = meta[CIP170_LABEL];
    expect(s.seen).toHaveLength(1);
    expect(env.d).toBe(s.seen[0]);
    expect(env.s).toBe("9");
  });

  it("reputation: that digest recomputes over the body on chain", async () => {
    const { client, meta } = stand();
    const s = sealer();
    await publishReputation(client).prepare({
      aid: AID,
      orderId: "8291dbc505275142",
      subject: "bb".repeat(28),
      role: "merchant",
      outcome: "settled",
      settleMs: 42_000,
      usdcAmount: 4_000_000n,
      fiatCurrency: "INR",
      seal: s.seal,
    });

    const body = meta[ANYQR_LABEL].body as never;
    expect(reputationDigest(body)).toBe(meta[CIP170_LABEL].d);
  });

  it("the sealer runs before the metadata is attached, not after", async () => {
    // Ordering, stated as a test: if a publisher ever attaches metadata
    // first and seals afterwards, the envelope cannot contain the
    // sequence the seal landed at.
    const { client, meta } = stand();
    let attachedWhenSealed: number | undefined;
    const res = await publishQuote(client).prepare({
      aid: AID,
      corridor: "UPI:INR",
      spreadBps: 10,
      referenceRate: 1,
      maxOrderUsdc: 1_000_000n,
      seal: async () => {
        attachedWhenSealed = Object.keys(meta).length;
        return "2";
      },
    });
    expect(res.isOk()).toBe(true);
    expect(attachedWhenSealed).toBe(0);
  });
});

/**
 * The thread's datum and the envelope must say the same thing.
 *
 * A Plutus V3 script context carries no transaction metadata, so the
 * identity validator cannot read the envelope at label 170 — it can only
 * enforce the digest in the datum. That leaves one way for an anchor to be
 * wrong that the chain cannot catch: a datum the validator approves beside
 * an envelope that attests something else. Both would be well formed, the
 * transaction would validate, and a verifier reading the envelope would
 * recompute a digest the thread never recorded.
 *
 * The builder closes that by deriving the envelope from the same digest it
 * put in the datum, and refusing to submit when they differ. These tests
 * are what make "derived" a fact rather than a description.
 */
describe("the thread's datum and its envelope cannot disagree", () => {
  const aid = "EB6PUZfA5yQ7lhML13700ocRefhNb9qTtBEH30jvHaau";

  const record = (): Identity =>
    ({
      v: 1,
      aid,
      pkh: "11".repeat(28),
      createdAt: 1_700_000_000_000,
      claims: [],
      role: "merchant",
      displayName: "Bandra desk",
      corridors: [{ rail: "UPI", currency: "INR" }],
      eciesPubkey: "04" + "03".repeat(63),
    }) as unknown as Identity;

  it("the datum carries exactly the digest the envelope publishes", () => {
    const identity = record();
    const digest = identityDigest(identity);
    const datum = threadDatum({ aid, anchors: 1, at: 1_700_000_000_000, digest });
    const meta = identityMetadata(identity, { sequence: "1" });

    expect(hexAscii(datum.digest)).toBe((meta[CIP170_LABEL] as { d: string }).d);
  });

  it("the datum carries exactly the AID the envelope names", () => {
    const identity = record();
    const datum = threadDatum({
      aid,
      anchors: 1,
      at: 1_700_000_000_000,
      digest: identityDigest(identity),
    });
    const i = (meta: unknown) => {
      const v = (meta as { i: string | string[] }).i;
      return Array.isArray(v) ? v.join("") : v;
    };
    expect(hexAscii(datum.aid)).toBe(i(identityMetadata(identity, { sequence: "1" })[CIP170_LABEL]));
  });

  it("the derived envelope is well formed: code E, 44 characters, base64url", () => {
    // The same three things the validator checks on the datum, asserted on
    // the envelope — because the point is that they are one value.
    const d = (identityMetadata(record(), { sequence: "1" })[CIP170_LABEL] as { d: string }).d;
    expect(d).toHaveLength(44);
    expect(d.startsWith("E")).toBe(true);
    expect(/^[A-Za-z0-9_-]+$/.test(d)).toBe(true);
  });

  it("a datum built from a DIFFERENT record no longer matches the envelope", () => {
    // The failure the builder's assertion exists to catch. If this ever
    // stops failing, the two have stopped being derived from one value.
    const published = record();
    const other = { ...record(), displayName: "a different desk" } as Identity;
    const datum = threadDatum({
      aid,
      anchors: 1,
      at: 1_700_000_000_000,
      digest: identityDigest(other),
    });
    const meta = identityMetadata(published, { sequence: "1" });
    expect(hexAscii(datum.digest)).not.toBe((meta[CIP170_LABEL] as { d: string }).d);
  });

  it("the thread token's name is blake2b-224 of the AID's ASCII", () => {
    // Must equal `thread_name` in the Aiken rules or nothing validates.
    // Cross-checked against an independent implementation, not asserted
    // against our own output.
    expect(threadName(aid)).toBe(
      "294ec643f3a9c69ff81aa3a12d59de13714cbafbf9eceb7e72530e33",
    );
    expect(threadName(aid)).toHaveLength(56);
  });
});

/**
 * The thread redeemer's constructor index.
 *
 * Aiken assigns a constructor its index by position, and `Anchor` is the
 * first and only member of `IdentityAction`. Lucid cannot encode a
 * single-member enum — it collapses to void — so the redeemer is written
 * out by hand, and this test is what keeps the hand-written bytes equal to
 * what the validator expects. If a second action is ever appended, `Anchor`
 * must still be constructor 0 and this test must still pass.
 */
describe("the thread redeemer", () => {
  it("is constructor 0 with no fields", () => {
    expect(ANCHOR_REDEEMER).toBe(Data.to(new Constr(0, [])));
  });

  it("decodes back to an empty constructor 0", () => {
    const back = Data.from(ANCHOR_REDEEMER) as Constr<unknown>;
    expect(back).toBeInstanceOf(Constr);
    expect(back.index).toBe(0);
    expect(back.fields).toEqual([]);
  });
});
