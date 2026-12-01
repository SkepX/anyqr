/**
 * Reclaim proof verification.
 *
 * The vectors below are KNOWN ANSWERS taken from the published
 * `@reclaimprotocol/js-sdk` at 5.8.3, not from our own implementation.
 * That distinction is the whole point: a verifier can be
 * self-consistently wrong, and a test that signs with our own
 * canonicalisation and then checks it with our own canonicalisation
 * passes no matter how wrong both are. These identifiers and this
 * signature were produced by their code and ethers, and we have to agree
 * with them or reject every real proof.
 *
 * The signature is from a well-known test key, over a claim we
 * constructed. Nothing here is a real attestation and the key is public.
 */
import { describe, expect, it } from "vitest";
import {
  bindingContext,
  claimFromProof,
  reclaimAttestors,
  reclaimIdentifier,
  reclaimSignData,
  recoverReclaimSigner,
  verifyReclaimProof,
} from "../index.js";

/* -- vectors from the reference implementation --------------------------- */

const VECTORS = [
  {
    info: {
      provider: "binance-p2p-merchant",
      parameters: '{"minTrades":"50"}',
      context: "",
    },
    identifier:
      "0xcb76fe5445bfef0229be109a5a0328eb6b819c9a62b80491065e084d155ddbe4",
  },
  {
    info: {
      provider: "upi-account",
      parameters: '{"vpa":"asha@okhdfc"}',
      context: '{"contextMessage":"anyqr:aabbcc","contextAddress":"0x0"}',
    },
    identifier:
      "0xcb0f49a6d6417816194d11dc960fcd8da95730127fb35ed8a6080ad4eef70de9",
  },
  {
    // The same context with its keys in the other order. Canonicalisation
    // has to collapse these to one identifier, or a proof would verify or
    // fail depending on how the attestor happened to serialise its JSON.
    info: {
      provider: "upi-account",
      parameters: '{"vpa":"asha@okhdfc"}',
      context: '{"contextAddress":"0x0","contextMessage":"anyqr:aabbcc"}',
    },
    identifier:
      "0xcb0f49a6d6417816194d11dc960fcd8da95730127fb35ed8a6080ad4eef70de9",
  },
  {
    // Non-ASCII, a fractional number, a nested object and an array.
    info: {
      provider: "gmail",
      parameters: '{"email":"ashä@example.com"}',
      context: '{"n":1.5,"deep":{"b":2,"a":[1,"x"]}}',
    },
    identifier:
      "0x721283854fa10492b44dd019cd6dfa5a0071d5d4e13707f25328515953956864",
  },
] as const;

const PKH = "aabbcc";
const CLAIM = {
  provider: "binance-p2p-merchant",
  parameters: '{"minTrades":"50"}',
  context: '{"contextMessage":"anyqr:aabbcc"}',
  owner: "0xAbC0000000000000000000000000000000000001",
  timestampS: 1_794_000_000,
  epoch: 1,
};
const SIGN_DATA =
  "0x5204536835e3c7dc451145e62cda3f12bf576e979c9d4288592d4769ce297747\n" +
  "0xabc0000000000000000000000000000000000001\n1794000000\n1";
const SIGNATURE =
  "0xeed2792bcb8eb58a5a232ca4887d9bd21d69e12b29593dc6f4a54234df4da97f" +
  "690303298e1de7d26b8e2c43389654895f0c230f41c7b0e26cf11fb74b4f70cb1c";
const SIGNER = "0x2c7536e3605d9c16a7a3d7b1898e529396a65c23";

const NOW = CLAIM.timestampS * 1000 + 60_000;

/** A well-formed proof carrying the real signature. */
const proof = (over: Record<string, unknown> = {}) => ({
  identifier: reclaimIdentifier(CLAIM),
  claimData: { ...CLAIM, identifier: reclaimIdentifier(CLAIM) },
  signatures: [SIGNATURE],
  witnesses: [{ id: SIGNER, url: "https://attestor.example.com" }],
  ...over,
});

/* -- the canonicalisation ------------------------------------------------ */

describe("canonicalisation matches the reference implementation", () => {
  for (const [i, v] of VECTORS.entries()) {
    it(`vector ${i}: ${v.info.provider}`, () => {
      expect(reclaimIdentifier(v.info)).toBe(v.identifier);
    });
  }

  it("key order in the context does not change the identifier", () => {
    expect(reclaimIdentifier(VECTORS[1].info)).toBe(
      reclaimIdentifier(VECTORS[2].info),
    );
  });

  it("builds the exact string an attestor signs", () => {
    expect(reclaimSignData(CLAIM)).toBe(SIGN_DATA);
  });

  it("lowercases the owner, because the attestor did", () => {
    const upper = reclaimSignData({ ...CLAIM, owner: CLAIM.owner.toUpperCase() });
    expect(upper).toBe(SIGN_DATA);
  });

  it("refuses a non-empty context that is not JSON", () => {
    expect(() =>
      reclaimIdentifier({ ...CLAIM, context: "not json" }),
    ).toThrow(/must be JSON/);
  });
});

describe("signature recovery", () => {
  it("recovers the address ethers recovers", () => {
    expect(recoverReclaimSigner(SIGN_DATA, SIGNATURE)).toBe(SIGNER);
  });

  it("a different message recovers a different address", () => {
    expect(recoverReclaimSigner(SIGN_DATA + "x", SIGNATURE)).not.toBe(SIGNER);
  });

  it("rejects a truncated signature rather than guessing", () => {
    expect(() => recoverReclaimSigner(SIGN_DATA, SIGNATURE.slice(0, 40))).toThrow(
      /65 bytes/,
    );
  });

  it("rejects an impossible recovery id", () => {
    const bad = SIGNATURE.slice(0, -2) + "07";
    expect(() => recoverReclaimSigner(SIGN_DATA, bad)).toThrow(/recovery id/);
  });
});

/* -- the verdict --------------------------------------------------------- */

describe("verifyReclaimProof", () => {
  const ok = { attestors: [SIGNER], boundTo: PKH, now: NOW };

  it("accepts a well-formed, signed, bound proof", () => {
    const v = verifyReclaimProof(proof(), ok);
    expect(v.reasons).toEqual([]);
    expect(v.valid).toBe(true);
    expect(v.trustedSigners).toEqual([SIGNER]);
    expect(v.bound).toBe(true);
  });

  it("verifies nothing when no attestor is configured", () => {
    // The dangerous default: an empty trust set must not read as "anyone".
    const v = verifyReclaimProof(proof(), { ...ok, attestors: [] });
    expect(v.valid).toBe(false);
    expect(v.reasons[0]).toMatch(/no attestors configured/);
  });

  it("rejects a signature from someone we do not trust", () => {
    const v = verifyReclaimProof(proof(), {
      ...ok,
      attestors: ["0x0000000000000000000000000000000000000001"],
    });
    expect(v.valid).toBe(false);
    expect(v.reasons.join()).toMatch(/no attestor we trust/);
    // Still reports who signed, so the operator can see whether it is a
    // rotation they have not picked up.
    expect(v.signers).toEqual([SIGNER]);
  });

  it("does NOT trust the witness list inside the proof", () => {
    // The proof is supplied by whoever benefits from it, so its own claim
    // about who vouched is not evidence. An attacker naming themselves as
    // witness gets nowhere.
    const attacker = "0x000000000000000000000000000000000000dead";
    const v = verifyReclaimProof(
      proof({ witnesses: [{ id: attacker, url: "https://evil.example.com" }] }),
      { ...ok, attestors: [attacker] },
    );
    expect(v.valid).toBe(false);
  });

  it("rejects a stated identifier that disagrees with the signed claim", () => {
    // The hardening the reference implementation lacks. The signature is
    // over a RECOMPUTED identifier, so swapping the field leaves the
    // signature valid — and the field is what we anchor.
    const forged = "0x" + "11".repeat(32);
    const v = verifyReclaimProof(
      proof({
        identifier: forged,
        claimData: { ...CLAIM, identifier: forged },
      }),
      ok,
    );
    expect(v.valid).toBe(false);
    expect(v.reasons.join()).toMatch(/does not match/);
  });

  it("rejects a proof whose outer and inner identifiers disagree", () => {
    const v = verifyReclaimProof(
      proof({ identifier: "0x" + "22".repeat(32) }),
      ok,
    );
    expect(v.valid).toBe(false);
    expect(v.reasons.join()).toMatch(/proof.identifier does not match/);
  });

  it("rejects a proof not bound to this wallet", () => {
    const v = verifyReclaimProof(proof(), { ...ok, boundTo: "ffffff" });
    expect(v.valid).toBe(false);
    expect(v.bound).toBe(false);
    expect(v.reasons.join()).toMatch(/not bound to this wallet/);
  });

  it("reports unbound when no binding was asked for", () => {
    const { boundTo: _omitted, ...unbound } = ok;
    const v = verifyReclaimProof(proof(), unbound);
    // Valid as a signature, but not bound — which is why claimFromProof
    // refuses it separately.
    expect(v.valid).toBe(true);
    expect(v.bound).toBe(false);
  });

  it("rejects a proof timestamped in the future", () => {
    const v = verifyReclaimProof(proof(), {
      ...ok,
      now: CLAIM.timestampS * 1000 - 600_000,
    });
    expect(v.valid).toBe(false);
    expect(v.reasons.join()).toMatch(/future/);
  });

  it("rejects a proof past its freshness window", () => {
    const v = verifyReclaimProof(proof(), {
      ...ok,
      now: NOW + 40 * 86_400_000,
      maxAgeMs: 30 * 86_400_000,
    });
    expect(v.valid).toBe(false);
    expect(v.reasons.join()).toMatch(/freshness window/);
  });

  it("rejects something that is not a proof at all", () => {
    expect(verifyReclaimProof({ hello: "world" }, ok).valid).toBe(false);
    expect(verifyReclaimProof(null, ok).valid).toBe(false);
  });

  it("collects every reason rather than stopping at the first", () => {
    const v = verifyReclaimProof(proof({ identifier: "0x" + "33".repeat(32) }), {
      ...ok,
      boundTo: "ffffff",
      attestors: ["0x0000000000000000000000000000000000000002"],
    });
    expect(v.reasons.length).toBeGreaterThan(2);
  });
});

/* -- what reaches the chain ---------------------------------------------- */

describe("claimFromProof", () => {
  const LABEL = "f9f383fd-32d9-4c54-942f-5e9fda349762";
  const ok = {
    attestors: [SIGNER],
    boundTo: PKH,
    now: NOW,
    providerLabel: LABEL,
  };

  it("builds the record claim from a verified proof", () => {
    const claim = claimFromProof(proof(), "p2p_history", ok);
    expect(claim).toEqual({
      kind: "p2p_history",
      // The recorded provider is what we passed, never claimData.provider
      // — that field is the transport and reads "http" for every real
      // Reclaim HTTP provider.
      provider: LABEL,
      identifier: reclaimIdentifier(CLAIM),
      provedAt: CLAIM.timestampS * 1000,
    });
  });

  it("carries an expiry when one is given", () => {
    const claim = claimFromProof(proof(), "social", { ...ok, expiresAt: 99 });
    expect(claim.expiresAt).toBe(99);
  });

  it("anchors the recomputed identifier, not the asserted one", () => {
    const claim = claimFromProof(proof(), "email", ok);
    expect(claim.identifier).toBe(reclaimIdentifier(CLAIM));
  });

  it("refuses an unverifiable proof", () => {
    expect(() =>
      claimFromProof(proof(), "email", { ...ok, attestors: [] }),
    ).toThrow(/does not verify/);
  });

  it("refuses a proof that is not bound, even though it verifies", () => {
    // Nothing unbound should reach the chain, so the function that writes
    // the record insists rather than leaving it to the caller.
    const v = verifyReclaimProof(proof(), { attestors: [SIGNER], now: NOW });
    expect(v.valid).toBe(true);
    expect(() =>
      claimFromProof(proof(), "email", {
        attestors: [SIGNER],
        now: NOW,
        boundTo: "ffffff",
        providerLabel: LABEL,
      }),
    ).toThrow();
  });
});

describe("reclaimAttestors", () => {
  it("reads a comma-separated list", () => {
    const a = "0x" + "ab".repeat(20);
    const b = "0x" + "cd".repeat(20);
    expect(reclaimAttestors({ RECLAIM_ATTESTORS: `${a}, ${b}` })).toEqual([a, b]);
  });

  it("lowercases, so comparisons cannot miss on case", () => {
    const a = "0x" + "AB".repeat(20);
    expect(reclaimAttestors({ RECLAIM_ATTESTORS: a })).toEqual([a.toLowerCase()]);
  });

  it("drops anything that is not an address rather than trusting it", () => {
    expect(
      reclaimAttestors({ RECLAIM_ATTESTORS: "not-an-address,0xdeadbeef" }),
    ).toEqual([]);
  });

  it("is empty when unset, which fails closed", () => {
    expect(reclaimAttestors({})).toEqual([]);
  });
});

/* -- the binding context ------------------------------------------------- */

describe("bindingContext", () => {
  it("carries the key hash, so the proof is tied to one wallet", () => {
    const { contextMessage } = bindingContext(PKH);
    expect(contextMessage).toContain(PKH);
  });

  it("is different every time", () => {
    // The nonce is what stops the anchored digest being guessable. Real
    // providers extract low-entropy values — a name, a date of birth, a
    // KYC level — and a digest over those alone is a commitment anyone
    // can attack by guessing.
    const seen = new Set(
      Array.from({ length: 50 }, () => bindingContext(PKH).contextMessage),
    );
    expect(seen.size).toBe(50);
  });

  it("carries enough entropy to resist guessing", () => {
    const nonce = bindingContext(PKH).contextMessage.split(":")[2];
    expect(nonce).toMatch(/^[0-9a-f]{32}$/); // 128 bits
  });

  it("produces a context the verifier accepts as bound", () => {
    const ctx = bindingContext(PKH);
    const claim = { ...CLAIM, context: JSON.stringify(ctx) };
    const id = reclaimIdentifier(claim);
    // Signed over the nonce'd context, as a real attestor would.
    const v = verifyReclaimProof(
      {
        identifier: id,
        claimData: { ...claim, identifier: id },
        signatures: [SIGNATURE],
        witnesses: [{ id: SIGNER, url: "https://attestor.example.com" }],
      },
      { attestors: [SIGNER], boundTo: PKH, now: NOW },
    );
    expect(v.bound).toBe(true);
  });

  it("the nonce changes the identifier, so a guess of the values is not enough", () => {
    const a = { ...CLAIM, context: JSON.stringify(bindingContext(PKH)) };
    const b = { ...CLAIM, context: JSON.stringify(bindingContext(PKH)) };
    // Same provider, same parameters, same wallet — different digest.
    expect(reclaimIdentifier(a)).not.toBe(reclaimIdentifier(b));
  });
});

/* -- which provider a proof is actually from ----------------------------- */

describe("expectUrlHost", () => {
  // Real values, taken from a live Gmail proof: every Reclaim HTTP
  // provider reports `provider: "http"`, and the request url inside
  // `parameters` is the only thing in the proof that says which site it
  // came from.
  const GMAIL_URL = "https://developers.google.com/_d/profile/user";
  const HDFC_HOST = "netbanking.hdfcbank.com";

  const withUrl = (url: string) => {
    const claim = { ...CLAIM, parameters: JSON.stringify({ url, method: "POST" }) };
    const id = reclaimIdentifier(claim);
    return {
      identifier: id,
      claimData: { ...claim, identifier: id },
      signatures: [SIGNATURE],
      witnesses: [{ id: SIGNER, url: "https://attestor.example.com" }],
    };
  };

  it("reads the host the proof was taken from", () => {
    const v = verifyReclaimProof(withUrl(GMAIL_URL), {
      attestors: [SIGNER],
      boundTo: PKH,
      now: NOW,
    });
    expect(v.urlHost).toBe("developers.google.com");
  });

  it("accepts a proof from the expected host", () => {
    const v = verifyReclaimProof(withUrl(GMAIL_URL), {
      attestors: [SIGNER],
      boundTo: PKH,
      now: NOW,
      expectUrlHost: "developers.google.com",
    });
    // The signature is over a different claim here, so only the host
    // result is under test.
    expect(v.reasons.join()).not.toMatch(/does not prove what/);
  });

  it("refuses a proof from a different site than the one being claimed", () => {
    // A merchant proving their bank account and filing it as an email
    // address. Without this the record would say whatever they chose.
    const v = verifyReclaimProof(withUrl(`https://${HDFC_HOST}/x`), {
      attestors: [SIGNER],
      boundTo: PKH,
      now: NOW,
      expectUrlHost: "developers.google.com",
    });
    expect(v.valid).toBe(false);
    expect(v.reasons.join()).toMatch(/netbanking\.hdfcbank\.com/);
    expect(v.reasons.join()).toMatch(/does not prove what it is being filed as/);
  });

  it("refuses when the url cannot be read at all", () => {
    const claim = { ...CLAIM, parameters: "not json" };
    const id = reclaimIdentifier(claim);
    const v = verifyReclaimProof(
      {
        identifier: id,
        claimData: { ...claim, identifier: id },
        signatures: [SIGNATURE],
        witnesses: [{ id: SIGNER, url: "https://attestor.example.com" }],
      },
      { attestors: [SIGNER], boundTo: PKH, now: NOW, expectUrlHost: "x.com" },
    );
    expect(v.valid).toBe(false);
    expect(v.reasons.join()).toMatch(/unreadable url/);
  });

  it("does not require a host when none is asked for", () => {
    const v = verifyReclaimProof(withUrl(GMAIL_URL), {
      attestors: [SIGNER],
      boundTo: PKH,
      now: NOW,
    });
    expect(v.reasons.join()).not.toMatch(/does not prove what/);
  });
});
