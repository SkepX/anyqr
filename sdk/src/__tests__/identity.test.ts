/**
 * The CIP-0170 envelope, end to end: build it, read it back the way an
 * indexer would, and verify it.
 *
 * The load-bearing test is `digest survives the round trip`. Writing a
 * digest is trivial; the attestation only means something if a reader who
 * rebuilt the record from chain metadata — where key order is not ours to
 * control — recomputes the same value.
 */
import { describe, expect, it } from "vitest";
import {
  ANYQR_LABEL,
  CIP170_LABEL,
  MtrDex,
  aidFromKey,
  aidShape,
  assertAid,
  canCarrySeal,
  checkAnchorConformance,
  encodeMatter,
  identityDigest,
  identityMetadata,
  isQb64,
  keyOfAid,
  parseIdentityMetadata,
  unverifiableOffline,
  type Identity,
} from "../index.js";
import type { IdentityDraft } from "../index.js";

const PKH = "ab".repeat(28);
const key = (b: number) => new Uint8Array(32).fill(b);

/** A basic prefix — valid CESR, but no key event log behind it. */
const BASIC_AID = aidFromKey(key(0x11));

/**
 * Stands in for what an agent issues: a self-addressing prefix, which is a
 * Blake3-256 digest of the inception event under code E. Structurally what
 * KERIA returns; the inception event itself is the agent's business.
 */
const AID = encodeMatter(key(0x22), MtrDex.Blake3_256);

/** A KEL event the seal would live in. */
const SEAL = { sequence: "1" };

const merchant = (over: Partial<Identity> = {}): Identity =>
  ({
    v: 1,
    aid: AID,
    pkh: PKH,
    createdAt: 1_763_000_000_000,
    claims: [],
    role: "merchant",
    displayName: "Chai Point",
    corridors: [{ rail: "UPI", currency: "INR" }],
    eciesPubkey: "cd".repeat(64),
    ...over,
  }) as Identity;

const buyer = (over: Partial<Identity> = {}): Identity =>
  ({
    v: 1,
    aid: AID,
    pkh: PKH,
    createdAt: 1_763_000_000_000,
    claims: [],
    role: "buyer",
    displayName: "Bob",
    ...over,
  }) as Identity;

/** Metadata as a chain reader sees it: labels are string-keyed. */
const asChainLabels = (m: Record<number, unknown>) => ({
  [String(CIP170_LABEL)]: m[CIP170_LABEL],
  [String(ANYQR_LABEL)]: m[ANYQR_LABEL],
});

describe("AID derivation", () => {
  it("derives a basic non-transferable AID from an Ed25519 key", () => {
    expect(BASIC_AID).toHaveLength(44);
    expect(BASIC_AID.startsWith("B")).toBe(true);
    expect(isQb64(BASIC_AID)).toBe(true);
  });

  it("recovers the key the AID is", () => {
    expect(keyOfAid(BASIC_AID)).toEqual(key(0x11));
  });

  it("describes what the prefix can do", () => {
    expect(aidShape(BASIC_AID)).toEqual({
      valid: true,
      code: "B",
      transferable: false,
      needsKel: false,
    });
  });

  it("does not hand back a key for a self-addressing prefix", () => {
    // An E prefix is a digest of an inception event, not a key.
    expect(keyOfAid(AID)).toBeNull();
  });

  it("refuses to mint a form it cannot back with a key event log", () => {
    // @ts-expect-error — deliberately outside the allowed union
    expect(() => aidFromKey(key(1), "transferable")).toThrow(/key event log/);
  });

  it("rejects a key of the wrong size", () => {
    expect(() => aidFromKey(new Uint8Array(31))).toThrow(/32 bytes/);
  });

  it("accepts an agent-issued self-addressing AID", () => {
    // What KERIA/signify issues: an E prefix over the inception event.
    const issued = "E" + "A".repeat(43);
    expect(assertAid(issued)).toBe(issued);
    expect(aidShape(issued)).toMatchObject({ valid: true, code: "E", needsKel: true });
  });

  it("knows which prefixes can carry an ATTEST seal", () => {
    // The authority behind an ATTEST is a seal in the AID's key event log.
    // A basic prefix has no KEL, so the seal cannot exist — well-formed
    // CESR is necessary and nowhere near sufficient.
    expect(isQb64(BASIC_AID)).toBe(true);
    expect(canCarrySeal(BASIC_AID)).toBe(false);
    expect(canCarrySeal(AID)).toBe(true);
    expect(canCarrySeal("X" + PKH)).toBe(false);
  });
});

describe("the aid the SDK used to invent", () => {
  const OLD = "X" + PKH;

  it("is not valid CESR", () => {
    expect(isQb64(OLD)).toBe(false);
  });

  it("is refused rather than written", () => {
    expect(() => assertAid(OLD)).toThrow(/not CESR qb64/);
  });

  it("cannot be anchored even by going round the params", () => {
    expect(() =>
      identityMetadata(merchant({ aid: OLD } as Partial<Identity>), SEAL),
    ).toThrow(/not CESR qb64/);
  });

  it("is refused when absent entirely", () => {
    expect(() => assertAid(undefined)).toThrow(/needs an aid/);
    expect(() => assertAid("")).toThrow(/needs an aid/);
  });
});

describe("the seal an ATTEST points at", () => {
  it("refuses a basic-prefix aid, whose seal could not exist", () => {
    expect(() =>
      identityMetadata(merchant({ aid: BASIC_AID } as Partial<Identity>), SEAL),
    ).toThrow(/no key event log/);
  });

  it("refuses a sequence number that is not hex", () => {
    expect(() => identityMetadata(merchant(), { sequence: "" })).toThrow(/hex/);
    expect(() => identityMetadata(merchant(), { sequence: "0x1" })).toThrow(/hex/);
    expect(() => identityMetadata(merchant(), { sequence: "1F" })).toThrow(/hex/);
  });

  it("exposes the digest before there is a transaction, so the seal can hold it", () => {
    // Ordering: `d` must exist before the KEL seal can contain it, and the
    // seal before the Cardano tx is submitted.
    const d = identityDigest(merchant());
    expect(d).toHaveLength(44);
    expect(d.startsWith("E")).toBe(true);
    expect(identityMetadata(merchant(), SEAL)[CIP170_LABEL].d).toBe(d);
  });

  it("names the steps it cannot check offline", () => {
    const steps = unverifiableOffline();
    expect(steps).toHaveLength(3);
    expect(steps.join(" ")).toMatch(/AUTH_BEGIN/);
    expect(steps.join(" ")).toMatch(/key event log/);
  });
});

describe("the ATTEST envelope", () => {
  const meta = identityMetadata(merchant(), SEAL);
  const env = meta[CIP170_LABEL] as Record<string, unknown>;

  it("sits at label 170, with the anyqr record at 1170", () => {
    expect(CIP170_LABEL).toBe(170);
    expect(ANYQR_LABEL).toBe(1170);
    expect(meta[ANYQR_LABEL]).toMatchObject({ kind: "identity" });
  });

  it("is an ATTEST", () => {
    expect(env.t).toBe("ATTEST");
  });

  it("carries the aid at i, in qb64", () => {
    expect(env.i).toBe(AID);
    expect(isQb64(env.i as string)).toBe(true);
  });

  it("carries a Blake3-256 digest at d, under code E", () => {
    const d = env.d as string;
    expect(d).toHaveLength(44);
    expect(d.startsWith("E")).toBe(true);
    expect(isQb64(d)).toBe(true);
  });

  it("carries the sequence number of the seal's KEL event", () => {
    expect(env.s).toBe("1");
    expect(identityMetadata(merchant(), { sequence: "1f" })[CIP170_LABEL].s).toBe("1f");
  });

  it("declares a CIP version", () => {
    expect(env.v).toEqual({ v: "1.0" });
  });

  it("keeps every string inside Cardano's 64-byte metadata limit", () => {
    const strings: string[] = [];
    const walk = (v: unknown) => {
      if (typeof v === "string") strings.push(v);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") Object.values(v).forEach(walk);
    };
    walk(meta);
    expect(strings.length).toBeGreaterThan(0);
    for (const s of strings) expect(s.length).toBeLessThanOrEqual(64);
  });

  it("chunks the 128-char ecies pubkey rather than truncating it", () => {
    const body = (meta[ANYQR_LABEL] as { body: Record<string, unknown> }).body;
    expect(Array.isArray(body.ecies)).toBe(true);
    expect((body.ecies as string[]).join("")).toBe("cd".repeat(64));
  });
});

describe("reading it back", () => {
  it("round-trips a merchant, and the digest still verifies", () => {
    const back = parseIdentityMetadata(
      "tx1",
      asChainLabels(identityMetadata(merchant(), SEAL)),
    );
    expect(back).not.toBeNull();
    expect(back!.aid).toBe(AID);
    expect(back!.aidValid).toBe(true);
    expect(back!.aidCode).toBe("E");
    expect(back!.role).toBe("merchant");
    expect(back!.pkh).toBe(PKH);
    expect(back!.corridors).toEqual(["UPI:INR"]);
    expect(back!.digestValid).toBe(true);
    expect(checkAnchorConformance(back)).toEqual([]);
  });

  it("round-trips a buyer", () => {
    const back = parseIdentityMetadata(
      "tx2",
      asChainLabels(identityMetadata(buyer(), SEAL)),
    );
    expect(back!.role).toBe("buyer");
    expect(back!.displayName).toBe("Bob");
    expect(back!.digestValid).toBe(true);
    expect(checkAnchorConformance(back)).toEqual([]);
  });

  it("round-trips claims, reassembling chunked identifiers", () => {
    const long = "f".repeat(64);
    const back = parseIdentityMetadata(
      "tx3",
      asChainLabels(
        identityMetadata(
          merchant({
            claims: [
              { kind: "p2p_history", provider: "binance-p2p", identifier: long, provedAt: 1 },
            ],
          }),
          SEAL,
        ),
      ),
    );
    expect(back!.claims).toEqual([
      { kind: "p2p_history", provider: "binance-p2p", identifier: long },
    ]);
    expect(back!.digestValid).toBe(true);
  });

  it("verifies regardless of the key order metadata comes back in", () => {
    // A chain reader has no reason to preserve our insertion order, and a
    // digest over non-canonical JSON would break here.
    const m = identityMetadata(merchant(), SEAL);
    const body = (m[ANYQR_LABEL] as { body: Record<string, unknown> }).body;
    const shuffled = Object.fromEntries(Object.entries(body).reverse());
    const back = parseIdentityMetadata("tx4", {
      [String(CIP170_LABEL)]: m[CIP170_LABEL],
      [String(ANYQR_LABEL)]: { kind: "identity", body: shuffled },
    });
    expect(back!.digestValid).toBe(true);
  });

  it("catches a record altered after it was attested", () => {
    const m = identityMetadata(merchant(), SEAL);
    const body = (m[ANYQR_LABEL] as { body: Record<string, unknown> }).body;
    const back = parseIdentityMetadata("tx5", {
      [String(CIP170_LABEL)]: m[CIP170_LABEL],
      [String(ANYQR_LABEL)]: {
        kind: "identity",
        // One corridor added after signing — the kind of tampering the
        // digest exists to catch.
        body: { ...body, corridors: ["UPI:INR", "PIX:BRL"] },
      },
    });
    expect(back!.digestValid).toBe(false);
    expect(checkAnchorConformance(back)).toContain(
      "digest does not match the record it attests",
    );
  });

  it("flags a basic-prefix anchor as structurally unverifiable", () => {
    // Someone could still write one by hand. Our own indexer has to say
    // it will never count, rather than passing it because the CESR parses.
    const problems = checkAnchorConformance({
      txHash: "tx",
      aid: BASIC_AID,
      aidValid: true,
      aidCode: "B",
      digest: "E" + "A".repeat(43),
      digestValid: true,
      sequence: "1",
      role: "buyer",
      pkh: PKH,
      corridors: [],
      claims: [],
      anchoredAt: 1,
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/no key event log/);
  });

  it("flags an anchor written with the old X identifier", () => {
    // Exactly what sits on Preprod today: readable, but not conformant.
    const legacy = parseIdentityMetadata("tx6", {
      [String(CIP170_LABEL)]: {
        t: "ATTEST",
        i: "X" + PKH,
        d: "X" + "0".repeat(56),
        s: "0",
        v: { v: "1.0" },
      },
      [String(ANYQR_LABEL)]: {
        kind: "identity",
        body: { v: 1, role: "buyer", pkh: PKH, at: 1, claims: [] },
      },
    });
    expect(legacy!.aidValid).toBe(false);
    expect(legacy!.digestValid).toBe(false);
    const problems = checkAnchorConformance(legacy);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/not CESR qb64/);
  });

  it("returns null for metadata that is not an identity anchor", () => {
    expect(parseIdentityMetadata("tx7", {})).toBeNull();
    expect(
      parseIdentityMetadata("tx8", {
        [String(CIP170_LABEL)]: { t: "AUTH_BEGIN", i: AID },
        [String(ANYQR_LABEL)]: { kind: "identity", body: {} },
      }),
    ).toBeNull();
    expect(
      parseIdentityMetadata("tx9", {
        [String(CIP170_LABEL)]: { t: "ATTEST", i: AID },
        [String(ANYQR_LABEL)]: { kind: "reputation", body: {} },
      }),
    ).toBeNull();
  });

  it("reports a missing anchor as non-conformant rather than throwing", () => {
    expect(checkAnchorConformance(null)).toEqual([
      "not a CIP-0170 anyqr identity anchor",
    ]);
  });
});

/* -------------------------------------------------------------------- */
/* IdentityDraft — a type test, because this failure is invisible at    */
/* runtime                                                              */
/* -------------------------------------------------------------------- */

/**
 * These assertions are checked by `pnpm -C sdk typecheck`, not by the
 * runtime expectations below them. They exist because the first version
 * of this type was `Omit<Identity, "aid" | "createdAt">`, which collapses
 * the discriminated union to its shared keys: a merchant draft with no
 * corridors and no ECIES key typechecked, and the app happily offered to
 * anchor one. Nothing fails at runtime — zod is never asked, because the
 * anchor path builds the metadata from the draft it was given — so the
 * only place this can be caught is here.
 */
describe("IdentityDraft keeps the union apart", () => {
  it("accepts a complete merchant draft", () => {
    const merchant: IdentityDraft = {
      v: 1,
      pkh: "a".repeat(56),
      claims: [],
      role: "merchant",
      displayName: "Chai Stall",
      corridors: [{ rail: "UPI", currency: "INR" }],
      eciesPubkey: "b".repeat(128),
    };
    expect(merchant.role).toBe("merchant");
  });

  it("accepts a buyer draft without the merchant fields", () => {
    const buyer: IdentityDraft = {
      v: 1,
      pkh: "a".repeat(56),
      claims: [],
      role: "buyer",
    };
    expect(buyer.role).toBe("buyer");
  });

  it("rejects a merchant draft missing its corridors", () => {
    // @ts-expect-error a merchant needs displayName, corridors and eciesPubkey
    const bad: IdentityDraft = {
      v: 1,
      pkh: "a".repeat(56),
      claims: [],
      role: "merchant",
    };
    expect(bad).toBeTruthy();
  });

  it("rejects a buyer draft carrying merchant fields", () => {
    const bad: IdentityDraft = {
      v: 1,
      pkh: "a".repeat(56),
      claims: [],
      role: "buyer",
      // @ts-expect-error a buyer has no corridors
      corridors: [{ rail: "UPI", currency: "INR" }],
    };
    expect(bad).toBeTruthy();
  });

  it("still refuses an aid, which anchoring produces", () => {
    const draft: IdentityDraft = {
      v: 1,
      pkh: "a".repeat(56),
      claims: [],
      role: "buyer",
      // @ts-expect-error the aid comes from the agent, it is not chosen
      aid: "EAAA",
    };
    expect(draft).toBeTruthy();
  });
});
