export * from "./types.js";
export * from "./network.js";
export * from "./provider.js";
export * from "./tag.js";
export * from "./resolution.js";
export * from "./settlement.js";
export type { EscrowParams, Settlement } from "./escrow.js";
export { applyEscrowParams } from "./escrow.js";
export * from "./qr/index.js";
export * from "./quote.js";
export * from "./crypto/ecies.js";
export * from "./adoption.js";
export * from "./orderhistory.js";
export * from "./errors.js";
export * from "./client.js";
export { DEPLOYMENTS, anyqrClient, deploymentValidator } from "./deployments.js";
export type { AnyqrClientOptions, Deployment } from "./deployments.js";
export { ESCROW_CODE } from "./escrow-code.js";
export { merchantAddressOf } from "./merchant-address.js";
// NOTE: blueprint.js is NOT re-exported here because it imports node:fs.
// Server code imports it directly from "@qrpay/sdk/blueprint" (see below).

// Actions — each returns { prepare, execute }
export { placeOrder } from "./actions/placeOrder.js";
export { acceptOrder } from "./actions/acceptOrder.js";
export { setPaymentAddr } from "./actions/setPaymentAddr.js";
export { markPaid } from "./actions/markPaid.js";
export { confirmAndRelease } from "./actions/confirmAndRelease.js";
export { complete } from "./actions/complete.js";
export { cancelUnaccepted } from "./actions/cancelUnaccepted.js";
export { refund } from "./actions/refund.js";
export { raiseDispute } from "./actions/raiseDispute.js";
export { resolveDispute } from "./actions/resolveDispute.js";
export { timeoutRefund } from "./actions/timeoutRefund.js";

// Identity — CIP-0170 attestations (schema + a minimal anchor/read path)
export { anchorIdentity, identityDigest, identityMetadata, parseIdentityMetadata, checkAnchorConformance, unverifiableOffline } from "./identity/anchor.js";
export { checkAttestationConformance } from "./identity/attestation.js";
export type { KelSeal } from "./identity/anchor.js";
// CESR qb64 primitives and KERI AID helpers — CIP-0170 conformance.
export { MtrDex, blake3Digest, canonicalJson, decodeMatter, digestOf, encodeMatter, isQb64, qb64Size } from "./identity/cesr.js";
export { aidFromKey, aidShape, assertAid, canCarrySeal, keyOfAid } from "./identity/aid.js";
export { signifyAgent, agentFromEnv } from "./identity/agent.js";
export { authBeginMetadata, authEndMetadata, parseAuthorityMetadata, checkAuthority, chunkStream, joinStream, publishAuthBegin, publishAuthEnd, DEFAULT_VERSIONS } from "./identity/authority.js";
export type { AuthorityParams, AuthorityVerdict, AuthVersions, PublishedAuthority } from "./identity/authority.js";
export type { IdentityAgent, SignifyAgentConfig } from "./identity/agent.js";
export { publishQuote, quoteMetadata, quoteDigest, parseQuoteMetadata, bestQuote, liveQuotes, referenceRateOf } from "./identity/quote.js";
export { publishReputation, reputationMetadata, reputationDigest, parseReputationMetadata, computeScore, tierFor, maxOrderFor, TIER_CEILING, TIER_STAKE } from "./identity/reputation.js";
export type { PublishReputationParams, PublishedReputation, Tier, ScoreOptions } from "./identity/reputation.js";
export type { PublishQuoteParams, PublishedQuote, QuoteSeal } from "./identity/quote.js";
export type { AidShape, BasicAidKind } from "./identity/aid.js";
export type { DerivationCode } from "./identity/cesr.js";
export type { AnchorIdentityParams, AnchoredIdentity } from "./identity/anchor.js";
export { routeOrders, orderVisibility, headStartFor, HEAD_START_MS, OBSERVABILITY_FLOOR_MS } from "./identity/routing.js";
export type { RoutableOrder, RoutingOptions } from "./identity/routing.js";
export { verifyReclaimProof, claimFromProof, bindingContext, reclaimIdentifier, reclaimSignData, recoverReclaimSigner, reclaimAttestors } from "./identity/reclaim.js";
export type { ReclaimVerdict, VerifyReclaimOptions, ReclaimClaimInfo } from "./identity/reclaim.js";
export { matchPaymentProof, checkPaymentFields, maskedVpaMatches, namesAgree, parseMinorUnits, parsePaidAt, withUniquePaise, PaymentFields } from "./identity/payment-proof.js";
export { BANKS, bankById, bankForSender, senderAddress, parseBankDate, istInstant, IST_OFFSET_MS } from "./identity/banks.js";
export type { BankProfile, BankDateFormat } from "./identity/banks.js";
export { ALERT_TEMPLATES, templatesFor, strengthOf, bankReadiness, banksReady, normaliseAlertText, parseAlert } from "./identity/bank-alerts.js";
export type { AlertTemplate, ParsedAlert, PayeeKind, Provenance, Strength, TemplatePayee } from "./identity/bank-alerts.js";
export { ALERT_PROVIDERS, alertProviderById, alertFromProof, unreadableProviders } from "./identity/alert-providers.js";
export type { AlertProvider, ResponseMatch } from "./identity/alert-providers.js";
export type { PaymentExpectation, PaymentMatch, PaymentSource } from "./identity/payment-proof.js";
export type { IdentityDraft, Sealer } from "./identity/schema.js";
export * from "./identity/schema.js";

export type { PlaceOrderParams } from "./actions/placeOrder.js";
export type { AcceptOrderParams } from "./actions/acceptOrder.js";
export type { SetPaymentAddrParams } from "./actions/setPaymentAddr.js";
export type { MarkPaidParams } from "./actions/markPaid.js";
export type { ConfirmAndReleaseParams } from "./actions/confirmAndRelease.js";
export type { CompleteParams } from "./actions/complete.js";
export type { CancelParams } from "./actions/cancelUnaccepted.js";
export type { RefundParams } from "./actions/refund.js";
export type { RaiseDisputeParams } from "./actions/raiseDispute.js";
export type { ResolveDisputeParams } from "./actions/resolveDispute.js";
export type { TimeoutRefundParams } from "./actions/timeoutRefund.js";

/* -- the identity state thread ---------------------------------------- */
export {
  IDENTITY_MINT_TITLE,
  IDENTITY_SPEND_TITLE,
  ANCHOR_REDEEMER,
  IdentityActionSchema,
  IdentityStateSchema,
  THREAD_LOVELACE,
  asciiHex,
  hexAscii,
  identityValidator,
  readThreadDatum,
  threadDatum,
  threadName,
} from "./identity/thread.js";
export {
  anchorThroughThread,
  buildThreadTx,
  findThread,
  quoteThroughThread,
  reputationThroughThread,
  type AnchorThroughThreadParams,
  type FoundThread,
  type QuoteThroughThreadParams,
  type ReputationThroughThreadParams,
  type ThreadLocation,
} from "./identity/anchor-thread.js";
