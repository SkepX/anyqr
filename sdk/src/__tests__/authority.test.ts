/**
 * AUTH_BEGIN, AUTH_END, and the authority period.
 *
 * `checkAuthority` is CIP-0170's first and fourth verification steps, so
 * the tests are mostly about boundaries and about the two failures meaning
 * different things: an attestation made before any AUTH_BEGIN is premature,
 * one made after an AUTH_END is revoked.
 */
import { describe, expect, it } from "vitest";
import {
  CIP170_LABEL,
  DEFAULT_VERSIONS,
  MtrDex,
  authBeginMetadata,
  authEndMetadata,
  checkAuthority,
  chunkStream,
  encodeMatter,
  joinStream,
  parseAuthorityMetadata,
  type PublishedAuthority,
} from "../index.js";

const AID = encodeMatter(new Uint8Array(32).fill(0x33), MtrDex.Blake3_256);
const OTHER_AID = encodeMatter(new Uint8Array(32).fill(0x44), MtrDex.Blake3_256);
const SCHEMA = encodeMatter(new Uint8Array(32).fill(0x55), MtrDex.Blake3_256);
/** Stand-in for an ACDC byte-stream: long, ASCII, CESR-shaped. */
const CHAIN = "-FAB" + "A".repeat(500) + "-EAB" + "B".repeat(300);

const params = () => ({
  aid: AID,
  schemaSaid: SCHEMA,
  credentialChain: CHAIN,
});

describe("chunking the credential chain", () => {
  it("splits into pieces Cardano will accept", () => {
    const chunks = chunkStream(CHAIN);
    for (const c of chunks)
      expect(new TextEncoder().encode(c).length).toBeLessThanOrEqual(64);
    expect(chunks.length).toBeGreaterThan(1);
  });

  it("round-trips exactly", () => {
    expect(joinStream(chunkStream(CHAIN))).toBe(CHAIN);
  });

  it("budgets bytes but cuts on character boundaries", () => {
    // Both halves matter. A byte-slice splits a multi-byte character into a
    // replacement character that is BIGGER than the slice, so the chunk
    // exceeds the limit and the stream stops reassembling. A character
    // count overruns the limit as soon as anything non-ASCII appears.
    const multibyte = "₹".repeat(40); // 3 bytes each, 120 total
    const chunks = chunkStream(multibyte);
    for (const c of chunks)
      expect(new TextEncoder().encode(c).length).toBeLessThanOrEqual(64);
    expect(joinStream(chunks)).toBe(multibyte);
    expect(chunks.join("")).not.toContain("�");
  });

  it("never splits a surrogate pair", () => {
    const emoji = "🇮🇳".repeat(20);
    const chunks = chunkStream(emoji);
    for (const c of chunks)
      expect(new TextEncoder().encode(c).length).toBeLessThanOrEqual(64);
    expect(joinStream(chunks)).toBe(emoji);
    expect(joinStream(chunks)).not.toContain("�");
  });

  it("handles a chain shorter than one chunk", () => {
    expect(chunkStream("-FAB")).toEqual(["-FAB"]);
  });

  it("refuses an empty chain", () => {
    expect(() => chunkStream("")).toThrow(/nothing to chunk/);
  });
});

describe("the AUTH_BEGIN envelope", () => {
  const env = authBeginMetadata(params())[CIP170_LABEL] as Record<string, unknown>;

  it("is an AUTH_BEGIN at label 170", () => {
    expect(CIP170_LABEL).toBe(170);
    expect(env.t).toBe("AUTH_BEGIN");
  });

  it("carries the aid, the schema SAID and the chunked chain", () => {
    expect(env.i).toBe(AID);
    expect(env.s).toBe(SCHEMA);
    expect(Array.isArray(env.c)).toBe(true);
    expect(joinStream(env.c as string[])).toBe(CHAIN);
  });

  it("declares CIP, KERI and ACDC versions", () => {
    // Unlike an ATTEST, an authority transition states all three.
    expect(env.v).toEqual(DEFAULT_VERSIONS);
    expect((env.v as Record<string, string>).k).toMatch(/^KERI/);
    expect((env.v as Record<string, string>).a).toMatch(/^ACDC/);
  });

  it("carries an optional indexing block verbatim", () => {
    const withMeta = authBeginMetadata({ ...params(), meta: { role: "merchant" } });
    expect((withMeta[CIP170_LABEL] as Record<string, unknown>).m).toEqual({
      role: "merchant",
    });
  });

  it("omits the indexing block when there is none", () => {
    expect("m" in env).toBe(false);
  });

  it("refuses an identifier that is not CESR qb64", () => {
    expect(() => authBeginMetadata({ ...params(), aid: "X" + "ab".repeat(28) })).toThrow(
      /not CESR qb64/,
    );
  });

  it("refuses a schema SAID that is not CESR qb64", () => {
    expect(() => authBeginMetadata({ ...params(), schemaSaid: "nope" })).toThrow(
      /schemaSaid is not CESR qb64/,
    );
  });

  it("refuses an empty credential chain", () => {
    // AUTH_BEGIN exists to publish the chain that establishes authority.
    expect(() => authBeginMetadata({ ...params(), credentialChain: "" })).toThrow(
      /credential chain is required/,
    );
  });

  it("builds AUTH_END the same way", () => {
    const end = authEndMetadata(params())[CIP170_LABEL] as Record<string, unknown>;
    expect(end.t).toBe("AUTH_END");
    expect(end.i).toBe(AID);
  });
});

describe("reading an authority envelope back", () => {
  it("round-trips an AUTH_BEGIN, reassembling the chain", () => {
    const back = parseAuthorityMetadata("tx1", {
      [String(CIP170_LABEL)]: authBeginMetadata(params())[CIP170_LABEL],
    });
    expect(back!.t).toBe("AUTH_BEGIN");
    expect(back!.aid).toBe(AID);
    expect(back!.aidValid).toBe(true);
    expect(back!.credentialChain).toBe(CHAIN);
  });

  it("round-trips an AUTH_END", () => {
    const back = parseAuthorityMetadata("tx2", {
      [String(CIP170_LABEL)]: authEndMetadata(params())[CIP170_LABEL],
    });
    expect(back!.t).toBe("AUTH_END");
  });

  it("ignores an ATTEST, which is not an authority event", () => {
    expect(
      parseAuthorityMetadata("tx3", {
        [String(CIP170_LABEL)]: { t: "ATTEST", i: AID, d: SCHEMA, s: "1" },
      }),
    ).toBeNull();
  });

  it("returns null for an authority event with no chain", () => {
    expect(
      parseAuthorityMetadata("tx4", {
        [String(CIP170_LABEL)]: { t: "AUTH_BEGIN", i: AID, s: SCHEMA, c: [] },
      }),
    ).toBeNull();
  });

  it("flags an invalid identifier rather than discarding the record", () => {
    const back = parseAuthorityMetadata("tx5", {
      [String(CIP170_LABEL)]: {
        t: "AUTH_BEGIN",
        i: "X" + "ab".repeat(28),
        s: SCHEMA,
        c: ["-FAB"],
      },
    });
    expect(back!.aidValid).toBe(false);
  });
});

describe("the authority period", () => {
  const auth = (
    t: "AUTH_BEGIN" | "AUTH_END",
    at: number,
    aid = AID,
  ): PublishedAuthority => ({
    txHash: `${t}-${at}`,
    t,
    aid,
    aidValid: true,
    schemaSaid: SCHEMA,
    credentialChain: CHAIN,
    versions: DEFAULT_VERSIONS,
    at,
  });

  it("authorises an attestation after an AUTH_BEGIN", () => {
    const v = checkAuthority(AID, 2_000, [auth("AUTH_BEGIN", 1_000)]);
    expect(v.authorised).toBe(true);
    expect(v.begin?.at).toBe(1_000);
    expect(v.reasons).toEqual([]);
  });

  it("refuses when nothing is published", () => {
    const v = checkAuthority(AID, 2_000, []);
    expect(v.authorised).toBe(false);
    expect(v.reasons[0]).toMatch(/no AUTH_BEGIN is published/);
  });

  it("refuses an attestation that predates every AUTH_BEGIN", () => {
    // Premature, which is a different failure from revoked.
    const v = checkAuthority(AID, 500, [auth("AUTH_BEGIN", 1_000)]);
    expect(v.authorised).toBe(false);
    expect(v.reasons[0]).toMatch(/predates every AUTH_BEGIN/);
  });

  it("refuses an attestation made after an AUTH_END", () => {
    const v = checkAuthority(AID, 3_000, [
      auth("AUTH_BEGIN", 1_000),
      auth("AUTH_END", 2_000),
    ]);
    expect(v.authorised).toBe(false);
    expect(v.end?.at).toBe(2_000);
    expect(v.reasons[0]).toMatch(/revoked/);
  });

  it("still authorises an attestation made before the AUTH_END", () => {
    const v = checkAuthority(AID, 1_500, [
      auth("AUTH_BEGIN", 1_000),
      auth("AUTH_END", 2_000),
    ]);
    expect(v.authorised).toBe(true);
  });

  it("re-authorises after a fresh AUTH_BEGIN following a revocation", () => {
    // Authority can be re-established; the latest beginning wins.
    const v = checkAuthority(AID, 4_000, [
      auth("AUTH_BEGIN", 1_000),
      auth("AUTH_END", 2_000),
      auth("AUTH_BEGIN", 3_000),
    ]);
    expect(v.authorised).toBe(true);
    expect(v.begin?.at).toBe(3_000);
  });

  it("ignores an AUTH_END that predates the authority it would revoke", () => {
    const v = checkAuthority(AID, 4_000, [
      auth("AUTH_END", 1_000),
      auth("AUTH_BEGIN", 2_000),
    ]);
    expect(v.authorised).toBe(true);
  });

  it("authorises at the exact instant of the AUTH_BEGIN", () => {
    expect(checkAuthority(AID, 1_000, [auth("AUTH_BEGIN", 1_000)]).authorised).toBe(
      true,
    );
  });

  it("refuses at the exact instant of the AUTH_END", () => {
    const v = checkAuthority(AID, 2_000, [
      auth("AUTH_BEGIN", 1_000),
      auth("AUTH_END", 2_000),
    ]);
    expect(v.authorised).toBe(false);
  });

  it("does not let another AID's authority carry over", () => {
    const v = checkAuthority(AID, 2_000, [auth("AUTH_BEGIN", 1_000, OTHER_AID)]);
    expect(v.authorised).toBe(false);
  });

  it("ignores authority records with an invalid identifier", () => {
    const bad = { ...auth("AUTH_BEGIN", 1_000), aidValid: false };
    expect(checkAuthority(AID, 2_000, [bad]).authorised).toBe(false);
  });

  it("ignores records with no timestamp, which cannot be ordered", () => {
    const undated = { ...auth("AUTH_BEGIN", 1_000), at: undefined };
    expect(checkAuthority(AID, 2_000, [undated]).authorised).toBe(false);
  });
});
