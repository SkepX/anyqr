import { parseNetwork } from "@qrpay/sdk";

/**
 * Who anyqr admits as a merchant.
 *
 * THIS IS A POLICY, NOT A PROTOCOL GUARANTEE. The order book is the
 * escrow's open UTxO set: a merchant who ignores this app and builds an
 * Accept transaction themselves can take an order with no proof at all,
 * because the validator checks the order's state and deadlines, never who
 * is spending it. That is deliberate — it is what makes the book
 * permissionless — and it means everything here governs who anyqr admits
 * and routes to, not who is capable of spending a UTxO.
 *
 * Enforcing this on chain would mean the validator reading each merchant's
 * identity record as a reference input on every accept. Nothing in the
 * funded proposal or the decision-panel response commits to that, and it
 * would spend execution budget on every order to close a gap the open book
 * exists to leave open.
 *
 * Kept in one module so the desk, the order board and the written policy
 * cannot drift apart. See docs/MERCHANT-ADMISSION.md.
 */

/** What a verified claim of each kind actually establishes. */
export const CLAIM_MEANING: Record<string, string> = {
  payment_account: "controls an account that can move money",
  venue_kyc: "a regulated venue verified who they are",
  email: "controls an email address",
};

/**
 * Enforced on Mainnet, advisory on Preprod.
 *
 * Preprod exists to exercise the flow, and the demo wallets have no bank
 * accounts to prove. The desk states which mode it is in rather than
 * quietly behaving differently in the two places.
 */
export function admissionEnforced(): boolean {
  try {
    return parseNetwork(process.env.NEXT_PUBLIC_CARDANO_NETWORK) === "Mainnet";
  } catch {
    // An unreadable network is not a licence to skip the check. Fail to
    // the strict side: a desk that cannot tell where it is should not be
    // taking orders on the assumption it is a testnet.
    return true;
  }
}

export interface AdmissionInput {
  /** Does an identity record for this desk exist on chain? */
  anchored: boolean;
  /**
   * Claim kinds carried by that record.
   *
   * `undefined` means NOT READ — the thread pointed at a rate quote
   * rather than an identity record, so the claims were not in the one
   * transaction we fetched. It does NOT mean "no claims", and collapsing
   * the two would un-admit every desk that published a quote since its
   * last anchor.
   */
  claimKinds: readonly string[] | undefined;
}

export interface Admission {
  /** May this desk be routed orders by anyqr? */
  admitted: boolean;
  /** Whether a failure actually blocks, or only warns. */
  enforced: boolean;
  /** One sentence, for the desk to show. Empty when admitted. */
  reason: string;
}

export function admission(input: AdmissionInput | null): Admission {
  const enforced = admissionEnforced();
  const fail = (reason: string): Admission => ({
    admitted: !enforced,
    enforced,
    reason,
  });

  // Not knowing must not read as admitted. A failed chain read is the
  // same class of mistake as identityAnchors returning [] on a quota
  // refusal: it turns "could not check" into "checked and fine".
  if (!input) return fail("We could not read this desk's identity from the chain.");
  if (!input.anchored) return fail("This desk has not anchored an identity yet.");
  // Not read is not the same as none. A desk whose latest attestation is a
  // quote keeps the admission it already had rather than losing it because
  // of where its thread happens to point.
  if (input.claimKinds === undefined)
    return { admitted: true, enforced, reason: "" };
  if (input.claimKinds.length === 0)
    return fail("This desk holds no verified proof of who runs it.");

  return { admitted: true, enforced, reason: "" };
}

/**
 * The claim kind admission would most like to see, and the honest state
 * of being able to produce one.
 *
 * The only payment_account provider in the catalogue is HDFC Last
 * Transaction and it is broken — it matches server-rendered variables
 * from HDFC's old frames-based netbanking, which the redesigned app never
 * emits. So a desk today can satisfy the policy only with venue_kyc or
 * email, neither of which proves it can settle fiat. The policy says that
 * rather than implying a bank check it cannot perform.
 */
export const PREFERRED_KIND = "payment_account";
export const PREFERRED_KIND_AVAILABLE = false;
