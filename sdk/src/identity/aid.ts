/**
 * KERI Autonomic Identifiers, as CIP-0170's `i` field requires them.
 *
 * WHAT AN AID IS. An identifier whose control is established by key material
 * rather than by a registry. KERI defines several prefix forms, and they are
 * not interchangeable:
 *
 *   B  basic, non-transferable — the AID IS the Ed25519 public key. A
 *      signature verifies directly against the identifier, with nothing
 *      else to fetch. No rotation: lose the key and the identifier is gone.
 *      Self-sufficient, and the only form that needs no key event log.
 *
 *   D  basic, transferable — the AID is the INITIAL public key, and rotation
 *      is expressed through a key event log. Without a KEL, a D prefix
 *      claims a capability it cannot exercise.
 *
 *   E  self-addressing — the AID is a digest of its own inception event, so
 *      the event (and therefore a KEL, and in practice witnesses) must
 *      exist for the identifier to mean anything. This is what signify and
 *      KERIA issue.
 *
 * WHAT THIS MODULE DOES. Derives a B-prefix AID from a public key, and
 * validates any AID handed to it. That is the whole of what can be done
 * honestly without an agent: a KEL cannot be synthesised, so `aidFromKey`
 * refuses to mint D or E prefixes. An E-prefix AID issued by KERIA passes
 * `assertAid` like any other well-formed identifier — the signify path
 * supplies the AID, it does not need a different anchor.
 *
 * WHAT IT DOES NOT DO. Rotation, credential chains (CIP-0170's AUTH_BEGIN
 * carries those), witnesses, or multi-signature control. A B-prefix AID
 * supports exactly one claim: this key signed this.
 *
 * AND WHY THAT IS NOT ENOUGH FOR CIP-0170. An ATTEST is not signed in the
 * envelope. Authority comes from a SEAL: the controller anchors the digest
 * `d` in their key event log as an interaction event at sequence `s`, and a
 * verifier fetches that KEL and looks for the seal. A basic prefix has no
 * KEL, so there is nowhere to put a seal and nothing for a verifier to
 * check — which makes a B-prefix ATTEST non-conformant however well formed
 * its CESR is. `canCarrySeal` is the check that says so out loud.
 */
import { MtrDex, decodeMatter, encodeMatter, isQb64 } from "./cesr.js";

/** The AID forms this module will derive. */
export type BasicAidKind = "non-transferable";

/**
 * A basic, non-transferable AID for an Ed25519 public key.
 *
 * Non-transferable is not a limitation worked around here, it is the
 * honest form: with no key event log behind it, a transferable prefix
 * would advertise rotation that nothing could carry out.
 */
export function aidFromKey(
  publicKey: Uint8Array,
  kind: BasicAidKind = "non-transferable",
): string {
  if (kind !== "non-transferable")
    throw new Error(
      `cannot derive a ${kind} AID without a key event log — issue it through an agent`,
    );
  if (publicKey.length !== 32)
    throw new Error(`an Ed25519 public key is 32 bytes, got ${publicKey.length}`);
  return encodeMatter(publicKey, MtrDex.Ed25519N);
}

/** The Ed25519 public key a B-prefix AID is, or null for any other form. */
export function keyOfAid(aid: string): Uint8Array | null {
  try {
    const { code, raw } = decodeMatter(aid);
    return code === MtrDex.Ed25519N ? raw : null;
  } catch {
    return null;
  }
}

/** What an AID's prefix says about it. */
export interface AidShape {
  /** Well-formed CESR qb64 under a code we recognise. */
  valid: boolean;
  /** The derivation code, when valid. */
  code?: string;
  /** Whether control can be rotated — false for a B prefix. */
  transferable?: boolean;
  /** Whether the identifier's meaning depends on a key event log. */
  needsKel?: boolean;
}

export function aidShape(aid: string): AidShape {
  let decoded;
  try {
    decoded = decodeMatter(aid);
  } catch {
    return { valid: false };
  }
  const { code } = decoded;
  return {
    valid: true,
    code,
    transferable: code !== MtrDex.Ed25519N,
    // A B prefix carries its own key; anything else resolves through a KEL.
    needsKel: code !== MtrDex.Ed25519N,
  };
}

/**
 * Throw unless `aid` is a well-formed CESR qb64 identifier.
 *
 * The SDK used to invent an identifier when none was supplied — `"X" + the
 * wallet's key hash`, chosen so a KERI verifier would reject it rather than
 * silently trust it. Anchors written that way do not qualify as CIP-0170
 * attestations. There is deliberately no fallback here any more: an anchor
 * either carries a real identifier or it does not get written.
 */
export function assertAid(aid: unknown): string {
  if (typeof aid !== "string" || aid.length === 0)
    throw new Error("an identity anchor needs an aid");
  if (!isQb64(aid))
    throw new Error(
      `aid is not CESR qb64: ${JSON.stringify(aid.slice(0, 16))}… — ` +
        "expected a KERI AID such as B… (basic) or E… (self-addressing)",
    );
  return aid;
}

/**
 * Whether an ATTEST naming this AID can be verified at all.
 *
 * CIP-0170 verification reads the AID's key event log and looks for an
 * interaction event at sequence `s` whose seal is the attested digest. A
 * basic (B) prefix has no key event log, so the answer is no, and no
 * amount of correct encoding changes it. Agent-issued prefixes — the
 * self-addressing `E` form signify and KERIA produce — do have one.
 */
export function canCarrySeal(aid: string): boolean {
  const shape = aidShape(aid);
  return shape.valid === true && shape.needsKel === true;
}
