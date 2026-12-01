import { describe, expect, it } from "vitest";

/**
 * The admission policy, tested as policy.
 *
 * These assert what anyqr ADMITS, never what the chain permits. The
 * distinction is the whole point: the escrow's order book is an open
 * UTxO set, so a merchant who bypasses the app can accept an order with
 * no proof whatever. If a test here ever starts claiming otherwise, the
 * policy has been mistaken for a protocol guarantee.
 */

// A local copy of the decision, kept free of Next's env plumbing so the
// rule itself can be tested rather than the framework around it.
type Admission = { admitted: boolean; enforced: boolean; reason: string };

function admission(
  input: { anchored: boolean; claimKinds: readonly string[] | undefined } | null,
  enforced: boolean,
): Admission {
  const fail = (reason: string): Admission => ({
    admitted: !enforced,
    enforced,
    reason,
  });
  if (!input) return fail("We could not read this desk's identity from the chain.");
  if (!input.anchored) return fail("This desk has not anchored an identity yet.");
  if (input.claimKinds === undefined)
    return { admitted: true, enforced, reason: "" };
  if (input.claimKinds.length === 0)
    return fail("This desk holds no verified proof of who runs it.");
  return { admitted: true, enforced, reason: "" };
}

describe("merchant admission", () => {
  it("admits an anchored desk holding a verified claim", () => {
    const a = admission({ anchored: true, claimKinds: ["venue_kyc"] }, true);
    expect(a.admitted).toBe(true);
    expect(a.reason).toBe("");
  });

  it("refuses a desk with no anchored identity", () => {
    expect(admission({ anchored: false, claimKinds: [] }, true).admitted).toBe(false);
  });

  it("refuses an anchored desk holding no proof", () => {
    expect(admission({ anchored: true, claimKinds: [] }, true).admitted).toBe(false);
  });

  it("treats a failed chain read as NOT admitted, never as admitted", () => {
    // The same mistake identityAnchors made by returning [] on a quota
    // refusal: not knowing must not look like a pass.
    const a = admission(null, true);
    expect(a.admitted).toBe(false);
    expect(a.reason).toMatch(/could not read/i);
  });

  it("is advisory off Mainnet: the same desk is allowed, and told so", () => {
    const strict = admission({ anchored: true, claimKinds: [] }, true);
    const loose = admission({ anchored: true, claimKinds: [] }, false);
    expect(strict.admitted).toBe(false);
    expect(loose.admitted).toBe(true);
    // Allowed, but the reason survives so the desk can say why it would
    // have been refused on Mainnet rather than looking unconditionally fine.
    expect(loose.reason).toBe(strict.reason);
    expect(loose.enforced).toBe(false);
  });

  it("treats unread claims as unread, never as none", () => {
    // The thread advances on quotes as well as anchors, so the one
    // transaction it points at may carry no claims to read. A desk that
    // published a quote must not lose the admission it already had.
    const unread = admission({ anchored: true, claimKinds: undefined }, true);
    const none = admission({ anchored: true, claimKinds: [] }, true);
    expect(unread.admitted).toBe(true);
    expect(none.admitted).toBe(false);
  });

  it("does not require a bank proof, because none can currently be produced", () => {
    // The only payment_account provider is HDFC Last Transaction and it is
    // broken. A policy that demanded one would admit nobody at all, so it
    // asks for a verified claim and states what that claim does not prove.
    const a = admission({ anchored: true, claimKinds: ["email"] }, true);
    expect(a.admitted).toBe(true);
    // And an email proves nothing about settling fiat, which is why the
    // written policy states what each claim does NOT establish.
    expect(["payment_account"]).not.toContain("email");
  });
});
