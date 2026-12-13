"use client";
import { publishAuthBegin } from "@qrpay/sdk";
import {
  awaitConfirmed,
  buildClient,
  signAndSubmitPrepared,
  withTxLock,
} from "./client-sdk";
import { isDeadChannelError, withWalletKeepAlive, type Cip30Api } from "./wallet";

/**
 * Make sure this identity has published its authority before it attests.
 *
 * CIP-0170 verifies an attestation in four steps, and the first is that an
 * AUTH_BEGIN for the AID is on chain: the credential chain that says why
 * this identifier may attest at all. Without one every anchor, quote and
 * stamp the identity writes is well formed and sealed, and still fails
 * verification. The fourth step needs the attestation to come AFTER it, so
 * this runs before the attestation and waits for the AUTH_BEGIN to confirm.
 *
 * Once per identity. The answer is cached in this browser, and the chain is
 * asked before publishing, so a second device or a cleared browser does
 * not publish it again.
 *
 * The credential comes from anyqr's issuer (`/api/identity/credential`):
 * the chain is anyqr saying it recognises this identity, which is the point
 * of it being someone else's statement. The wallet signs and pays for the
 * AUTH_BEGIN itself, like every other identity transaction.
 *
 * NEVER BLOCKING. A failure here is logged and the caller carries on. A
 * buyer's first payment runs through this, and an issuer that is down must
 * not stop a payment; it costs that one attestation its first verification
 * step, and the next attestation tries again.
 */
const cacheKey = (aid: string) => `anyqr.authority.${aid}`;

function cached(aid: string): string | null {
  try {
    return localStorage.getItem(cacheKey(aid));
  } catch {
    return null;
  }
}

function remember(aid: string, txHash: string): void {
  try {
    localStorage.setItem(cacheKey(aid), txHash);
  } catch {
    /* only a cache: the chain answers again */
  }
}

/** Whether the chain already holds a standing AUTH_BEGIN for `aid`. Null when unknown. */
async function onChain(aid: string): Promise<string | null | undefined> {
  try {
    const r = await fetch(`/api/identity/authority?aid=${encodeURIComponent(aid)}`);
    if (!r.ok) return undefined;
    const j = (await r.json()) as { authorised?: boolean; txHash?: string };
    return j.authorised && j.txHash ? j.txHash : null;
  } catch {
    return undefined;
  }
}

export async function ensureAuthority(
  getApi: (opts?: { fresh?: boolean }) => Promise<Cip30Api | null>,
  p: {
    aid: string;
    pkh: string;
    role: "buyer" | "merchant";
    corridors?: readonly string[];
  },
): Promise<void> {
  if (cached(p.aid)) return;
  try {
    const known = await onChain(p.aid);
    if (known) {
      remember(p.aid, known);
      return;
    }

    const r = await fetch("/api/identity/credential", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        aid: p.aid,
        pkh: p.pkh,
        role: p.role,
        ...(p.role === "merchant" && p.corridors?.length ? { corridors: p.corridors } : {}),
      }),
    });
    const issued = (await r.json().catch(() => ({}))) as {
      chain?: string;
      schemaSaid?: string;
      error?: string;
    };
    if (!r.ok || !issued.chain || !issued.schemaSaid)
      throw new Error(issued.error ?? `credential: HTTP ${r.status}`);
    const { chain, schemaSaid } = issued;

    let lucid: Awaited<ReturnType<typeof buildClient>>["cfg"]["lucid"] | null = null;
    const runOnce = async (live: Cip30Api): Promise<string> => {
      const client = await buildClient(live, 3);
      lucid = client.cfg.lucid;
      const prepared = await publishAuthBegin(client).prepare({
        aid: p.aid,
        schemaSaid,
        credentialChain: chain,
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
      let hash: string;
      try {
        hash = await withWalletKeepAlive(live, () => runOnce(live));
      } catch (e) {
        if (!isDeadChannelError(e)) throw e;
        const fresh = await getApi({ fresh: true });
        if (!fresh) throw e;
        hash = await withWalletKeepAlive(fresh, () => runOnce(fresh));
      }
      // Inside the lock: the attestation that follows must land after this
      // one, and must not be built against coins this one just spent.
      if (lucid) await awaitConfirmed(lucid, hash);
      return hash;
    });
    console.log("[authority] AUTH_BEGIN", txHash);
    remember(p.aid, txHash);
  } catch (e) {
    console.warn("[authority] not published, continuing without it:", e);
  }
}
