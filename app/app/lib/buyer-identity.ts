"use client";
import { anchorMyIdentity } from "./anchor";
import { aidNameFor, knownAid, rememberAid, walletAgent } from "./keri";
import type { Cip30Api } from "./wallet";

/**
 * A buyer's identity, required before their first payment.
 *
 * It used to be offered on the home page and could be dismissed. Each
 * anchor is an identity use towards the adoption target, and an offer most
 * people pass over made few of them, so the pay screen now asks for it,
 * once per wallet, before the first order.
 */

type GetApi = (opts?: { fresh?: boolean }) => Promise<Cip30Api | null>;

/** The key IdentityCard also reads, so either screen stops asking. */
const anchoredKey = (pkh: string) => `anyqr.buyer.identityTx.${pkh}`;

const pkhOf = async (address: string) => {
  const { paymentCredentialOf } = await import("@lucid-evolution/lucid");
  return paymentCredentialOf(address).hash;
};

/**
 * Whether this wallet's buyer identity is on chain.
 *
 * Asks the chain, not this browser, unless this browser has already seen
 * it anchored: a buyer on a new device must not be asked again. The AID
 * comes from the wallet (one signature, the first time in a browser).
 *
 * THROWS when the chain cannot say. "Could not check" must not read as
 * "not anchored": the buyer would pay for a second anchor.
 */
export async function buyerAnchored(getApi: GetApi, address: string): Promise<boolean> {
  const pkh = await pkhOf(address);
  try {
    if (localStorage.getItem(anchoredKey(pkh))) return true;
  } catch {
    /* storage blocked: ask the chain */
  }

  let aid = knownAid("buyer", pkh);
  if (!aid) {
    const api = await getApi();
    if (!api) throw new Error("Wallet unavailable");
    const agent = await walletAgent(api, address);
    aid = await agent.aidFor(aidNameFor("buyer", pkh));
    rememberAid("buyer", pkh, aid);
  }

  for (let attempt = 1; ; attempt++) {
    const r = await fetch(`/api/identity/mine?aid=${encodeURIComponent(aid)}`).catch(() => null);
    if (r?.ok) {
      const d = (await r.json()) as { anchored?: boolean; txHash?: string };
      if (d.anchored && d.txHash)
        try {
          localStorage.setItem(anchoredKey(pkh), d.txHash);
        } catch {
          /* asked again next time */
        }
      return d.anchored === true;
    }
    if (attempt >= 3)
      throw new Error("Couldn't check your payment identity on chain. Try again in a moment.");
    await new Promise((ok) => setTimeout(ok, 1_500 * attempt));
  }
}

/** Anchor this wallet's buyer identity; resolves with the transaction hash. */
export async function anchorBuyer(getApi: GetApi, address: string): Promise<string> {
  const pkh = await pkhOf(address);
  const { txHash } = await anchorMyIdentity(getApi, address, {
    v: 1,
    pkh,
    claims: [],
    role: "buyer",
  });
  try {
    localStorage.setItem(anchoredKey(pkh), txHash);
  } catch {
    /* the chain is the record */
  }
  return txHash;
}
