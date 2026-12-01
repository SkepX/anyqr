/**
 * Verifying a Reclaim zkTLS proof.
 *
 * A Reclaim proof says an attestor watched a TLS session and witnessed a
 * fact — that this person holds a Binance P2P merchant account, say. The
 * proof is not a zero-knowledge object we check ourselves; it is a claim
 * SIGNED by an attestor, and verifying it means recomputing what the
 * attestor signed and recovering who signed it.
 *
 * Until now the record had a place for claim hashes and the anchor carried
 * them, but nothing verified anything, so a merchant could have anchored a
 * claim hash they invented. This closes that.
 *
 * THE CANONICALISATION IS NOT OURS TO CHOOSE. Every byte below is taken
 * from the published `@reclaimprotocol/js-sdk` (read at 5.8.3), because a
 * verifier that hashes the claim differently from the attestor rejects
 * every valid proof, and one that hashes it more loosely accepts invalid
 * ones:
 *
 *   identifier = keccak256(`${provider}\n${parameters}\n${context}`)
 *   signData   = [identifier, owner.toLowerCase(), timestampS, epoch]
 *                  .join("\n")
 *
 * where `context`, when non-empty, is re-serialised as canonical JSON
 * first, and the signature is an EIP-191 personal-sign over `signData`.
 *
 * TWO DELIBERATE DIFFERENCES FROM THE REFERENCE IMPLEMENTATION, both
 * tightening:
 *
 *   1. `signData` recomputes the identifier from the claim info, so the
 *      signature says nothing about the `identifier` FIELD carried
 *      alongside it. Reclaim's own `assertVerifiedProof` never compares
 *      the two. We do, because the stated identifier is exactly what we
 *      anchor on chain — accepting a proof whose stated hash differs from
 *      the signed one would anchor a hash no attestor ever saw.
 *
 *   2. We never trust `proof.witnesses`. The proof is supplied by the
 *      party who benefits from it, so the list of witnesses inside it is
 *      their claim about who vouched, not evidence. Trust comes only from
 *      the attestor set the caller passes in, and an empty set verifies
 *      nothing rather than everything.
 */
import { z } from "zod";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { canonicalJson } from "./cesr.js";
import { ClaimKind, ReclaimProof, type ReclaimClaim } from "./schema.js";

export type ReclaimProofInput = unknown;

/** The claim fields the identifier is computed over. */
export interface ReclaimClaimInfo {
  provider: string;
  parameters: string;
  context: string;
}

/**
 * The claim identifier: keccak256 of provider, parameters and context,
 * newline separated, as 0x-prefixed lowercase hex.
 *
 * A non-empty context must be JSON and is re-serialised canonically — the
 * attestor signed the canonical form, so a context that differs only in
 * key order has to hash the same.
 */
export function reclaimIdentifier(info: ReclaimClaimInfo): string {
  let context = info.context || "";
  if (context.length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(context);
    } catch {
      // Reclaim throws here rather than hashing the raw string, and so do
      // we: silently hashing an unparseable context would produce an
      // identifier that disagrees with the attestor's for a reason nobody
      // could see.
      throw new Error("a non-empty Reclaim context must be JSON");
    }
    context = canonicalJson(parsed);
  }
  const str = `${info.provider}\n${info.parameters}\n${context}`;
  return "0x" + bytesToHex(keccak_256(utf8ToBytes(str)));
}

/** Exactly the string an attestor signs. */
export function reclaimSignData(claim: {
  provider: string;
  parameters: string;
  context: string;
  owner: string;
  timestampS: number;
  epoch: number;
}): string {
  return [
    reclaimIdentifier(claim),
    claim.owner.toLowerCase(),
    String(claim.timestampS),
    String(claim.epoch),
  ].join("\n");
}

/** The EIP-191 digest of a personal-signed message. */
function personalSignDigest(message: string): Uint8Array {
  const body = utf8ToBytes(message);
  const prefix = utf8ToBytes(`\x19Ethereum Signed Message:\n${body.length}`);
  const joined = new Uint8Array(prefix.length + body.length);
  joined.set(prefix, 0);
  joined.set(body, prefix.length);
  return keccak_256(joined);
}

/** An Ethereum address from an uncompressed public key. */
function addressOf(uncompressedPubkey: Uint8Array): string {
  return "0x" + bytesToHex(keccak_256(uncompressedPubkey.slice(1))).slice(-40);
}

/**
 * Recover the address that personal-signed `message`.
 *
 * Accepts the 65-byte Ethereum layout (r‖s‖v) with `v` as 27/28 or 0/1,
 * hex-encoded or raw. Returns lowercase, because every comparison against
 * an attestor list is case-insensitive and normalising once is safer than
 * remembering to.
 */
export function recoverReclaimSigner(
  message: string,
  signature: string | Uint8Array,
): string {
  const raw =
    typeof signature === "string"
      ? hexToBytes(signature.replace(/^0x/, ""))
      : signature;
  if (raw.length !== 65)
    throw new Error(`a signature must be 65 bytes, got ${raw.length}`);

  const v = raw[64]!;
  // Both conventions appear in the wild; anything else is not a recovery
  // id and must not be coerced into one.
  const recovery = v === 27 || v === 28 ? v - 27 : v;
  if (recovery !== 0 && recovery !== 1)
    throw new Error(`bad recovery id ${v}`);

  const digest = personalSignDigest(message);
  const point = secp256k1.Signature.fromBytes(raw.slice(0, 64), "compact")
    .addRecoveryBit(recovery)
    .recoverPublicKey(digest);
  return addressOf(point.toBytes(false));
}

/**
 * The context a proof must be requested with, binding it to one wallet
 * and keeping its identifier unguessable.
 *
 * TWO JOBS, and the second is not obvious.
 *
 * The first is binding. A proof is a bearer object: whoever holds it can
 * present it. Putting the wallet's key hash in the context ties the proof
 * to one merchant, so another cannot paste it and inherit the standing.
 *
 * The second is entropy, and it exists because of what real providers
 * actually extract. The anchored identifier is
 * `keccak256(provider ‖ parameters ‖ context)`, and `parameters` carries
 * the proven values — for Reclaim's Binance KYC provider that is a full
 * name, a date of birth and a KYC level; for its HDFC provider, a
 * transaction amount and an account balance. Those are LOW ENTROPY. An
 * identifier over them alone is a commitment anyone can attack by
 * guessing: suspect a merchant is a particular person with a particular
 * birthday, recompute the hash, and the public ledger confirms it.
 *
 * The schema says of these records that "anyone holding the full proof
 * can verify it against that hash; anyone else learns only that a claim
 * of a given kind was made". Without a nonce that sentence is false. With
 * one it is true: the nonce lives only inside the proof, so a holder can
 * still verify and a guesser cannot.
 *
 * Nothing needs to remember the nonce. It travels in the proof and
 * verification reads it back out.
 */
export function bindingContext(pkh: string): { contextMessage: string } {
  const nonce = new Uint8Array(16);
  crypto.getRandomValues(nonce);
  return { contextMessage: `anyqr:${pkh}:${bytesToHex(nonce)}` };
}

export interface VerifyReclaimOptions {
  /**
   * Addresses we accept as attestors. Required, and an empty list is an
   * error rather than a pass: "no configured attestors" must not read as
   * "any signer will do".
   */
  attestors: readonly string[];
  /**
   * A Cardano payment key hash the proof must be bound to.
   *
   * A proof is a bearer object: whoever holds it can present it. Without
   * binding, one merchant can anchor another's proof and inherit their
   * standing. Reclaim carries a `context` for this, so the request should
   * put the wallet's key hash in it and this should always be passed.
   */
  boundTo?: string;
  /**
   * The hostname the proof must have been taken from.
   *
   * `claimData.provider` is the TRANSPORT — every Reclaim HTTP provider
   * reports `"http"`, whatever it proves — so the proof carries nothing
   * naming which provider produced it. What it does carry is the request
   * URL inside `parameters`. Checking that host is what stops a merchant
   * presenting a proof of one thing and having it recorded as another.
   */
  expectUrlHost?: string;
  /** Reject proofs older than this, in ms. */
  maxAgeMs?: number;
  now?: number;
}

export interface ReclaimVerdict {
  valid: boolean;
  /** Why not, in the order checked. Empty when valid. */
  reasons: string[];
  /** Addresses recovered from the signatures, lowercase. */
  signers: string[];
  /** Which of those are trusted attestors. */
  trustedSigners: string[];
  /** The identifier RECOMPUTED from the claim, not the one asserted. */
  identifier: string | null;
  /** Whether the proof is bound to the key hash in `boundTo`. */
  bound: boolean;
  /** The host the proof was taken from, when it could be read. */
  urlHost: string | null;
}

/**
 * Verify a proof, reporting every reason it failed rather than the first.
 *
 * Returns a verdict instead of throwing: a merchant pasting a proof into a
 * form deserves to be told what is wrong with it, and callers that want an
 * exception can check `valid`.
 */
export function verifyReclaimProof(
  proof: ReclaimProofInput,
  opts: VerifyReclaimOptions,
): ReclaimVerdict {
  const reasons: string[] = [];
  const fail = (
    extra: Partial<ReclaimVerdict> = {},
  ): ReclaimVerdict => ({
    valid: false,
    reasons,
    signers: [],
    trustedSigners: [],
    identifier: null,
    bound: false,
    urlHost: null,
    ...extra,
  });

  const parsed = ReclaimProof.safeParse(proof);
  if (!parsed.success) {
    reasons.push(`not a Reclaim proof: ${parsed.error.issues[0]?.message}`);
    return fail();
  }
  const p = parsed.data;

  if (opts.attestors.length === 0) {
    reasons.push(
      "no attestors configured, so nothing can be trusted — refusing to " +
        "report a proof as valid",
    );
    return fail();
  }

  let identifier: string;
  try {
    identifier = reclaimIdentifier(p.claimData);
  } catch (e) {
    reasons.push(String(e instanceof Error ? e.message : e));
    return fail();
  }

  // The hardening described at the top of this file.
  const asserted = p.claimData.identifier.toLowerCase();
  const outer = p.identifier.toLowerCase();
  if (asserted !== identifier)
    reasons.push(
      `claimData.identifier does not match the claim it accompanies ` +
        `(${asserted} vs recomputed ${identifier})`,
    );
  if (outer !== identifier)
    reasons.push(
      `proof.identifier does not match the claim (${outer} vs ${identifier})`,
    );

  const signData = reclaimSignData(p.claimData);
  const signers: string[] = [];
  for (const sig of p.signatures) {
    try {
      signers.push(recoverReclaimSigner(signData, sig));
    } catch (e) {
      reasons.push(`unusable signature: ${String(e instanceof Error ? e.message : e)}`);
    }
  }

  const trusted = new Set(opts.attestors.map((a) => a.toLowerCase()));
  const trustedSigners = signers.filter((s) => trusted.has(s));
  if (trustedSigners.length === 0)
    reasons.push(
      signers.length
        ? "signed, but by no attestor we trust"
        : "no recoverable signature",
    );

  // Binding. Checked against the raw context rather than a parsed field,
  // because Reclaim's context shape is provider-dependent and a key hash
  // appearing anywhere in it is what the request put there.
  const bound = opts.boundTo
    ? p.claimData.context.toLowerCase().includes(opts.boundTo.toLowerCase())
    : false;
  if (opts.boundTo && !bound)
    reasons.push(
      "the proof is not bound to this wallet: its context does not mention " +
        "the key hash, so it could belong to someone else",
    );

  // Which site the proof was actually taken from.
  let urlHost: string | null = null;
  try {
    const params = JSON.parse(p.claimData.parameters) as { url?: string };
    if (params.url) urlHost = new URL(params.url).hostname;
  } catch {
    // Parameters are provider-defined; an unreadable one is only fatal
    // when a host was required.
  }
  if (opts.expectUrlHost && urlHost !== opts.expectUrlHost)
    reasons.push(
      `the proof was taken from ${urlHost ?? "an unreadable url"}, not ` +
        `${opts.expectUrlHost} — it does not prove what it is being filed as`,
    );

  const now = opts.now ?? Date.now();
  const provedAtMs = p.claimData.timestampS * 1000;
  if (provedAtMs > now + 60_000)
    reasons.push("the proof is timestamped in the future");
  if (opts.maxAgeMs !== undefined && now - provedAtMs > opts.maxAgeMs)
    reasons.push(
      `the proof is older than the ${Math.round(opts.maxAgeMs / 86_400_000)}-day ` +
        "freshness window",
    );

  return {
    valid: reasons.length === 0,
    reasons,
    signers,
    trustedSigners,
    identifier,
    bound,
    urlHost,
  };
}

/**
 * The claim an identity record carries, from a proof that verifies.
 *
 * Refuses an unbound proof outright. `verifyReclaimProof` reports binding
 * as one reason among others so a form can explain itself, but nothing
 * should reach the chain unbound, and the function that writes the record
 * is the right place to insist.
 */
export function claimFromProof(
  proof: ReclaimProofInput,
  kind: z.infer<typeof ClaimKind>,
  opts: VerifyReclaimOptions & {
    boundTo: string;
    expiresAt?: number;
    /**
     * What to record as the provider.
     *
     * Required, because the proof cannot answer it. `claimData.provider`
     * is the transport and reads `"http"` for every HTTP provider
     * Reclaim offers, so a record built from it would say the same
     * meaningless thing about a bank statement and an email address.
     * Pass the Reclaim provider id: it is canonical, and a reader can
     * resolve it against Reclaim's public provider API.
     */
    providerLabel: string;
  },
): ReclaimClaim {
  const verdict = verifyReclaimProof(proof, opts);
  if (!verdict.valid)
    throw new Error(`proof does not verify: ${verdict.reasons.join("; ")}`);
  if (!verdict.bound)
    throw new Error("refusing to anchor a proof not bound to this wallet");

  const p = ReclaimProof.parse(proof);
  return {
    kind,
    provider: opts.providerLabel,
    // The recomputed identifier, never the asserted one — they were
    // checked equal above, and this way the anchored value is the one
    // derived from what was signed.
    identifier: verdict.identifier!,
    provedAt: p.claimData.timestampS * 1000,
    ...(opts.expiresAt !== undefined ? { expiresAt: opts.expiresAt } : {}),
  };
}

/**
 * The attestor set from the environment, or an empty list.
 *
 * Never defaulted to a hardcoded address. Reclaim rotates attestors and
 * publishes the current set; baking one in means either trusting a stale
 * key or shipping an update to follow a rotation. An empty list makes
 * verification fail closed.
 */
export function reclaimAttestors(
  env: Record<string, string | undefined>,
): string[] {
  return (env.RECLAIM_ATTESTORS ?? "")
    .split(",")
    .map((a) => a.trim().toLowerCase())
    .filter((a) => /^0x[0-9a-f]{40}$/.test(a));
}
