"use client";
import { reputationThroughThread } from "@qrpay/sdk";
import {
  buildClient,
  fetchConfig,
  signAndSubmitPrepared,
  withTxLock,
} from "./client-sdk";
import { ensureAuthority } from "./authority";
import { aidNameFor, rememberAid, walletAgent } from "./keri";
import { isDeadChannelError, withWalletKeepAlive, type Cip30Api } from "./wallet";

/**
 * Stamp a counterparty's reputation when an order closes.
 *
 * WHY THIS IS NOT OPTIONAL POLISH. A merchant's standing is the whole
 * basis of routing and limits, and before this it was computed from
 * attestations nothing in the app ever wrote — so every desk's score came
 * from whatever the e2e scripts happened to leave on chain. The proposal
 * promises "reputation stamped at close"; this is the step that keeps
 * that true for a real user rather than a test run.
 *
 * WHOSE IDENTITY SIGNS IT. The rater's. An attestation is a statement BY
 * one party ABOUT the other, sealed in the rater's own key event log, so
 * it advances the rater's thread and not the subject's. That asymmetry is
 * deliberate: if being rated advanced your thread, anyone could drive a
 * desk's counter from outside.
 *
 * The SDK refuses an attestation whose subject is its rater, because a
 * reputation anyone can mint about themselves is not reputation.
 *
 * BEST EFFORT, ON PURPOSE. The order has already settled on chain by the
 * time this runs — the money has moved and nothing here can undo it. A
 * failure to publish the attestation must therefore never surface as a
 * failed payment, so callers are expected to let it reject quietly and
 * log. The cost of a missing attestation is a slightly colder reputation
 * score; the cost of a scary error after a successful payment is a user
 * who thinks their money is gone.
 */
export async function stampReputation(
  getApi: (opts?: { fresh?: boolean }) => Promise<Cip30Api | null>,
  address: string,
  p: {
    orderId: string;
    /** Payment key hash of the party being rated. */
    subject: string;
    /** The role the SUBJECT played, not the rater's. */
    role: "merchant" | "buyer";
    outcome: "refunded" | "settled" | "disputed" | "resolved_against";
    /** Milliseconds from acceptance to settlement. */
    settleMs: number;
    usdcAmount: bigint;
    fiatCurrency: string;
    /** The rater's own role, used to derive their AID name. */
    raterRole: "merchant" | "buyer";
    raterPkh: string;
  },
): Promise<{ txHash: string; aid: string; sequence: string }> {
  const api = await getApi();
  if (!api) throw new Error("Wallet unavailable");

  const cfg = await fetchConfig();
  const agent = await walletAgent(api, address);
  const aidName = aidNameFor(p.raterRole, p.raterPkh);
  const aid = await agent.aidFor(aidName);
  rememberAid(p.raterRole, p.raterPkh, aid);

  // The stamp is the rater's attestation, so it needs the rater's
  // authority on chain first. Normally already there from setup.
  await ensureAuthority(getApi, { aid, pkh: p.raterPkh, role: p.raterRole });

  let sealedAt: string | null = null;
  const seal = async (digest: string): Promise<string> => {
    sealedAt = await agent.anchorSeal(aidName, digest);
    return sealedAt;
  };

  const runOnce = async (live: Cip30Api): Promise<string> => {
    const client = await buildClient(live, 3);
    const prepared = await reputationThroughThread(client).prepare({
      aid,
      orderId: p.orderId,
      subject: p.subject,
      role: p.role,
      outcome: p.outcome,
      settleMs: p.settleMs,
      usdcAmount: p.usdcAmount,
      fiatCurrency: p.fiatCurrency,
      seal,
      where: {
        address: cfg.identity.address,
        policyId: cfg.identity.policyId,
        validator: cfg.identity.validator,
      },
    });
    if (prepared.isErr()) {
      if (isDeadChannelError(prepared.error)) throw prepared.error;
      throw new Error(String(prepared.error.message).slice(0, 400));
    }
    return signAndSubmitPrepared(client, prepared.value, getApi);
  };

  const txHash = await withTxLock(async () => {
    const live = await getApi();
    if (!live) throw new Error("Wallet unavailable");
    try {
      return await withWalletKeepAlive(live, () => runOnce(live));
    } catch (e) {
      if (!isDeadChannelError(e)) throw e;
      const fresh = await getApi({ fresh: true });
      if (!fresh) throw e;
      return await withWalletKeepAlive(fresh, () => runOnce(fresh));
    }
  });

  if (sealedAt === null)
    throw new Error("published without a seal: refusing to report a sequence");
  return { txHash, aid, sequence: sealedAt };
}
