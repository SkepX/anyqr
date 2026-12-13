"use client";
import { quoteThroughThread } from "@qrpay/sdk";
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
 * Publish a rate quote as a CIP-0170 attestation.
 *
 * Why a merchant would bother: a quote is the open book. A buyer's app
 * picks the cheapest quote that covers their order, so quoting is how a
 * merchant gets routed orders at all — and under §6.7 each quote is an
 * identity use in its own right, which is the lever the adoption target
 * leans on. One anchor per merchant is 25 attestations; a desk quoting
 * daily is 25 a day.
 *
 * The seal is a callback for the reason spelled out on `Sealer`: the
 * digest covers the quote's own timestamp and the publishing wallet's key
 * hash, neither of which exists before `prepare` runs. Handing over a
 * sequence number instead would seal a record that was never published.
 */
export async function publishMyQuote(
  getApi: (opts?: { fresh?: boolean }) => Promise<Cip30Api | null>,
  address: string,
  params: {
    corridor: string;
    spreadBps: number;
    /** Local currency per USD, as quoted. Scaled to an integer by the SDK. */
    referenceRate: number;
    validForMin?: number;
    maxOrderUsdc: bigint;
  },
): Promise<{ txHash: string; aid: string; sequence: string }> {
  const api = await getApi();
  if (!api) throw new Error("Wallet unavailable");

  const { paymentCredentialOf } = await import("@lucid-evolution/lucid");
  const pkh = paymentCredentialOf(address).hash;

  // The same AID the merchant anchored their identity under, so a reader
  // can tie this quote to the corridors that identity declared.
  const agent = await walletAgent(api, address);
  const aidName = aidNameFor("merchant", pkh);
  const aid = await agent.aidFor(aidName);
  rememberAid("merchant", pkh, aid);

  // A desk anchored before authority was published gets it here, ahead of
  // the quote, so the quote verifies. A no-op once it exists.
  await ensureAuthority(getApi, { aid, pkh, role: "merchant", corridors: [params.corridor] });

  let sealedAt: string | null = null;
  const seal = async (digest: string): Promise<string> => {
    sealedAt = await agent.anchorSeal(aidName, digest);
    return sealedAt;
  };

  const cfg = await fetchConfig();

  const runOnce = async (live: Cip30Api): Promise<string> => {
    const client = await buildClient(live, 3);
    const prepared = await quoteThroughThread(client).prepare({
      aid,
      seal,
      // Server-resolved for the configured network: Preprod and Mainnet
      // both work without the browser branching on which it is.
      where: {
        address: cfg.identity.address,
        policyId: cfg.identity.policyId,
        validator: cfg.identity.validator,
      },
      corridor: params.corridor,
      spreadBps: params.spreadBps,
      referenceRate: params.referenceRate,
      ...(params.validForMin ? { validForMin: params.validForMin } : {}),
      maxOrderUsdc: params.maxOrderUsdc,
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
