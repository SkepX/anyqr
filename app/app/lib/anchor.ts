"use client";
import {
  anchorThroughThread,
  type IdentityDraft,
} from "@qrpay/sdk";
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
 * Anchor an identity on chain, seal and all.
 *
 * The ordering is not a preference, it is forced by how a CIP-0170
 * attestation is authenticated:
 *
 *   1. build the record — it has to be final, because the digest covers it
 *   2. take its digest
 *   3. anchor that digest in the AID's key event log as a seal
 *   4. submit the Cardano transaction quoting that event's sequence
 *
 * Out of order, the envelope points at a seal for bytes nobody published:
 * well formed, naming a real KEL event, and worthless.
 *
 * This function used to do steps 1 to 3 itself and hand `prepare` the
 * sequence — which was wrong, because `prepare` builds its own record with
 * its own `createdAt`, so the digest it published was never the digest
 * sealed here. The SDK now takes a sealer callback and runs all four steps
 * in the right order internally; this function's job is just to supply one
 * backed by the wallet's own agent.
 *
 * The user signs and pays for the Cardano transaction, as they do for
 * every other step, so the fee is theirs.
 */

export async function anchorMyIdentity(
  getApi: (opts?: { fresh?: boolean }) => Promise<Cip30Api | null>,
  address: string,
  record: IdentityDraft,
): Promise<{ txHash: string; aid: string; sequence: string }> {
  const api = await getApi();
  if (!api) throw new Error("Wallet unavailable");

  // The agent, and this wallet's own AID. The name is derived from the
  // key hash so reconnecting the same wallet finds the same identity.
  const agent = await walletAgent(api, address);
  const aidName = aidNameFor(record.role, record.pkh);
  const aid = await agent.aidFor(aidName);
  rememberAid(record.role, record.pkh, aid);

  // Authority first: CIP-0170 verifies an attestation only if an
  // AUTH_BEGIN for its AID was on chain before it. Once per identity.
  await ensureAuthority(getApi, {
    aid,
    pkh: record.pkh,
    role: record.role,
    ...(record.role === "merchant"
      ? { corridors: record.corridors.map((c) => `${c.rail}:${c.currency}`) }
      : {}),
  });

  // The seal, taken by the SDK over the record it is about to publish.
  //
  // A retried attempt (a dead wallet channel, below) builds a fresh
  // record and so writes a fresh seal, leaving the previous interaction
  // event unreferenced. That is harmless: a key event log is append-only,
  // and a seal nothing points at asserts nothing.
  let sealedAt: string | null = null;
  const seal = async (digest: string): Promise<string> => {
    sealedAt = await agent.anchorSeal(aidName, digest);
    return sealedAt;
  };

  // The transaction. `prepare` seals as it builds, so by the time this
  // returns, `sealedAt` holds the sequence the envelope quotes.
  const cfg = await fetchConfig();

  const runOnce = async (live: Cip30Api): Promise<string> => {
    const client = await buildClient(live, 3);
    const prepared = await anchorThroughThread(client).prepare({
      aid,
      seal,
      // Resolved server-side for the configured network, so this works on
      // Preprod and Mainnet without the browser knowing which it is on.
      where: {
        address: cfg.identity.address,
        policyId: cfg.identity.policyId,
        validator: cfg.identity.validator,
      },
      role: record.role,
      displayName: record.displayName,
      ...(record.role === "merchant"
        ? {
            corridors: record.corridors,
            eciesPubkey: record.eciesPubkey,
          }
        : {}),
      claims: record.claims.map((c) => ({
        kind: c.kind,
        provider: c.provider,
        identifier: c.identifier,
      })),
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
    throw new Error("anchored without a seal: refusing to report a sequence");
  return { txHash, aid, sequence: sealedAt };
}
