/**
 * The Reclaim providers this deployment offers, and what each one costs
 * the merchant in privacy.
 *
 * A provider is not just an id. It decides which fields leave the
 * merchant's account and pass through our verification route, and those
 * fields end up inside the digest we anchor. So each entry records what
 * the provider actually extracts — read from
 * `api.reclaimprotocol.org/api/providers/<id>`, not from its title — and
 * the UI shows it before anyone starts a proof.
 *
 * The ids come from the Reclaim portal. There is no API that lists an
 * application's providers, so this list is maintained by hand.
 *
 * VETTING RULE, learned the hard way: only add providers Reclaim marks
 * `isVerified: true`, and read the provider API before adding one —
 * never the catalogue title.
 *
 * Both rejects so far came from the same catalogue and both looked fine
 * by name:
 *
 *   HDFC Last Transaction     matches `dattxn[l_count] = '…'`, server
 *                             rendered JS from HDFC's old frames-based
 *                             netbanking. The redesigned app never emits
 *                             it, so the capture cannot fire. Confirmed
 *                             by a tester: Reclaim polled to timeout
 *                             twice with no proof submitted.
 *
 *   SBI DBG Transaction TEST  logs the merchant in at
 *                             retail.onlinesbi.sbi but captures from
 *                             netbanking.hdfcbank.com — a clone of the
 *                             HDFC provider whose request url was never
 *                             repointed. It would send a merchant to one
 *                             bank and wait on another.
 *
 * Both are `isVerified: false` and v1.0.0. The two that work, Gmail and
 * Binance, are `isVerified: true` and v2.x. That is the whole signal.
 */

export type ClaimKindName =
  | "payment_account"
  | "p2p_history"
  | "social"
  | "email"
  | "venue_kyc";

export interface ReclaimProvider {
  id: string;
  /** The provider's name in the portal. */
  name: string;
  /** Which kind of claim a proof from it earns. */
  kind: ClaimKindName;
  /** What a merchant learns they are proving. */
  proves: string;
  /**
   * The fields the provider pulls out of the merchant's account.
   *
   * Shown to the merchant verbatim. None of it is published — only a
   * digest is — but it does pass through this server during
   * verification, and a merchant deserves to know that before they
   * start rather than after.
   */
  discloses: readonly string[];
  /**
   * The hostname a proof from this provider is taken from.
   *
   * The proof itself does not say which provider made it —
   * `claimData.provider` is the transport and reads "http" for all of
   * them. The request url inside the parameters is the only thing that
   * distinguishes them, so this is what ties a proof to the claim it is
   * being filed as. Read from the provider API's requestData.
   */
  urlHost: string;
  /** Reclaim marks some providers verified; most are only approved. */
  reclaimVerified: boolean;
  /**
   * Set when the provider is known not to work, with the reason.
   *
   * Kept listed rather than deleted so nobody re-adds it after finding
   * it in the catalogue and wondering why it is missing.
   */
  broken?: string;
}

export const PROVIDERS: readonly ReclaimProvider[] = [
  {
    id: "343537da-09a8-4b34-a1dd-06a1166ff872",
    name: "HDFC Last Transaction",
    urlHost: "netbanking.hdfcbank.com",
    // KNOWN BROKEN, confirmed by testing on 2026-11-19. It matches on
    // `dattxn[l_count] = '…'` and friends — server-rendered JavaScript
    // from HDFC's old frames-based netbanking. Current netbanking is a
    // redesigned app that never emits those variables, so the capture
    // cannot fire however far the merchant gets: Reclaim polled its own
    // session to timeout twice with "Interval ended without receiving
    // proofs". The provider is community-built, isVerified: false and
    // still v1.0.0 while the working ones are v2.x. Needs replacing,
    // ideally with a UPI provider: what this slot has to establish is
    // "controls the account they settle from", and a VPA proves that
    // directly while disclosing far less than a statement and a balance.
    broken: "HDFC redesigned netbanking; this provider matches the old markup",
    kind: "payment_account",
    proves: "You control an HDFC bank account that has recent activity.",
    discloses: [
      "the date of your last transaction",
      "its description and reference",
      "its amount",
      "your account balance after it",
    ],
    reclaimVerified: false,
  },
  {
    id: "2b22db5c-78d9-4d82-84f0-a9e0a4ed0470",
    name: "Binance KYC Level",
    urlHost: "www.binance.com",
    // NOT p2p_history. This proves a venue checked who you are; it says
    // nothing about whether you have ever traded.
    kind: "venue_kyc",
    proves: "Binance has verified your identity, and to what level.",
    discloses: ["your first and last name", "your date of birth", "your KYC level"],
    reclaimVerified: true,
  },
  {
    // The id arrived with a character missing from its final group and
    // did not resolve; recovered by searching the single-character
    // insertions against the provider API, then confirmed by name.
    id: "f9f383fd-32d9-4c54-942f-5e9fda349762",
    name: "Gmail Account",
    urlHost: "developers.google.com",
    kind: "email",
    proves: "You control this Gmail address.",
    // The thinnest of the three: one field, and it is the thing being
    // asserted rather than a by-product of proving it.
    discloses: ["your email address"],
    reclaimVerified: true,
  },
];

export const providerById = (id: string): ReclaimProvider | undefined =>
  PROVIDERS.find((p) => p.id === id);
