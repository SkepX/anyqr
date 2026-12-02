import { aidShape, canCarrySeal } from "./aid.js";
import { checkAnchorConformance, parseIdentityMetadata } from "./anchor.js";
import { parseQuoteMetadata } from "./quote.js";
import { parseReputationMetadata } from "./reputation.js";
import { ANYQR_LABEL, CIP170_LABEL } from "./schema.js";

/**
 * The offline CIP-0170 checks, for any attestation anyqr writes.
 *
 * Three kinds share one envelope and one thread: an identity anchor, a
 * merchant's rate quote, and a counterparty's reputation stamp. Each is an
 * ATTEST by the attester's own AID, signed and paid from their own wallet,
 * so each is an identity use (§6.7, as read in
 * docs/filings/catalyst-ticket-questions.md). The adoption indexer judged
 * every one with `checkAnchorConformance`, written before quotes and stamps
 * existed, and so rejected all of them as "not a CIP-0170 anyqr identity
 * anchor": the transactions meant to carry the identity target counted as
 * nothing.
 *
 * Anchors keep their own check, which also requires the record to name a
 * wallet. Quotes and stamps get the same envelope checks: an AID that is
 * CESR and can carry a seal, a digest that recomputes over the record, a
 * hex sequence. As for anchors, these are the defects visible offline, not
 * a verification; see `unverifiableOffline`.
 */
export function checkAttestationConformance(
  txHash: string,
  labels: Record<string, unknown>,
): string[] {
  const app = labels[String(ANYQR_LABEL)] as { kind?: unknown } | undefined;
  if (app?.kind === "identity")
    return checkAnchorConformance(parseIdentityMetadata(txHash, labels));
  const parsed =
    app?.kind === "quote"
      ? parseQuoteMetadata(txHash, labels)
      : app?.kind === "reputation"
        ? parseReputationMetadata(txHash, labels)
        : null;
  if (!parsed) return ["not a CIP-0170 anyqr attestation"];

  const env = labels[String(CIP170_LABEL)] as Record<string, unknown>;
  const aid = Array.isArray(env.i) ? env.i.join("") : String(env.i ?? "");
  const problems: string[] = [];
  if (!aidShape(aid).valid) problems.push(`aid is not CESR qb64: ${aid.slice(0, 16)}…`);
  else if (!canCarrySeal(aid))
    problems.push(
      `aid ${aid.slice(0, 12)}… is a basic prefix with no key event log, ` +
        "so the ATTEST seal it points at cannot exist",
    );
  if (!parsed.digestValid) problems.push("digest does not match the record it attests");
  if (!/^[0-9a-f]+$/.test(parsed.sequence))
    problems.push(`sequence is not a hex string: ${parsed.sequence}`);
  return problems;
}
