"use client";
import { useEffect, useState } from "react";
import { anchorMyIdentity } from "../lib/anchor";
import { buyerAnchored } from "../lib/buyer-identity";
import { keriConfig, knownAid } from "../lib/keri";
import { scanTxUrl, plainTxError } from "../lib/client-sdk";
import { useWalletConnect } from "../lib/wallet";

/**
 * A buyer anchoring their own identity.
 *
 * Required before a wallet's first payment, and asked for on the pay
 * screen (lib/buyer-identity). This card lets a buyer do it ahead of time;
 * "Not now" only puts it off to the pay screen. It used to be optional,
 * and an optional step most people pass over made few identity uses for
 * the adoption target.
 *
 * The identifier comes from their own wallet, so it is theirs: reconnecting
 * the same wallet anywhere recovers the same identity, and nobody,
 * including us, can attest as them.
 */
export function IdentityCard() {
  const { conn, getApi } = useWalletConnect();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [txHash, setTxHash] = useState<string | null>(null);
  const [aid, setAid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);

  // Per wallet: this used to be one browser-wide flag, so a second wallet
  // connected in the same browser showed "Anchored" for the first one's
  // record, and the AID itself vanished on every reload.
  const [pkh, setPkh] = useState<string | null>(null);
  // While the chain is being asked, offer nothing rather than "Anchor".
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    let live = true;
    setTxHash(null);
    setAid(null);
    if (!conn) return;
    void import("@lucid-evolution/lucid").then(({ paymentCredentialOf }) => {
      if (!live) return;
      const h = paymentCredentialOf(conn.address).hash;
      setPkh(h);
      try {
        setDismissed(localStorage.getItem(`anyqr.buyer.identityDismissed.${h}`) === "1");
        setTxHash(localStorage.getItem(`anyqr.buyer.identityTx.${h}`));
      } catch {
        /* storage blocked: the card offers anchoring, which is harmless */
      }
      const known = knownAid("buyer", h);
      setAid(known);
      // The chain is the authority on whether this wallet is anchored; the
      // browser only remembers it. Without asking, a buyer anchored before
      // this card kept its record per wallet was offered "Anchor" again,
      // and a second anchor costs a second fee.
      if (!known) return;
      setChecking(true);
      void fetch(`/api/identity/mine?aid=${encodeURIComponent(known)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d: { anchored?: boolean; txHash?: string } | null) => {
          if (!live || !d?.anchored || !d.txHash) return;
          setTxHash(d.txHash);
          try {
            localStorage.setItem(`anyqr.buyer.identityTx.${h}`, d.txHash);
          } catch {
            /* asked again next time */
          }
        })
        .catch(() => {})
        .finally(() => live && setChecking(false));
    });
    return () => {
      live = false;
    };
  }, [conn]);

  if (keriConfig() === null || !conn || dismissed || (checking && !txHash)) return null;

  const anchor = async () => {
    setBusy(true);
    setError(null);
    try {
      const { paymentCredentialOf } = await import("@lucid-evolution/lucid");
      const pkh = paymentCredentialOf(conn.address).hash;
      // Ask the chain first, as the pay screen does. The check on load
      // runs only when this browser already knows the wallet's AID, so on
      // a new device, or after storage was cleared, an anchored wallet was
      // offered "Set up" again and paid for a second anchor. This works the
      // AID out from the wallet (one signature) and throws when the chain
      // cannot say, rather than reading "could not check" as "not anchored".
      if (await buyerAnchored(getApi, conn.address)) {
        setAid(knownAid("buyer", pkh));
        try {
          setTxHash(localStorage.getItem(`anyqr.buyer.identityTx.${pkh}`) ?? "");
        } catch {
          setTxHash("");
        }
        return;
      }
      const result = await anchorMyIdentity(getApi, conn.address, {
        v: 1,
        pkh,
        claims: [],
        role: "buyer",
        ...(name.trim() ? { displayName: name.trim() } : {}),
      });
      setTxHash(result.txHash);
      setAid(result.aid);
      try {
        localStorage.setItem(`anyqr.buyer.identityTx.${pkh}`, result.txHash);
      } catch {
        /* the chain is the record; this is only so the card stops asking */
      }
    } catch (e) {
      setError(plainTxError(e));
    } finally {
      setBusy(false);
    }
  };

  const dismiss = () => {
    setDismissed(true);
    try {
      localStorage.setItem(`anyqr.buyer.identityDismissed.${pkh}`, "1");
    } catch {
      /* it will ask again next time, which is a small cost */
    }
  };

  // An empty hash is anchored, with the transaction unknown to this
  // browser (storage blocked): still nothing to set up.
  if (txHash !== null)
    return (
      <div className="card mb-6">
        <div className="eyebrow mb-2">Your identity</div>
        {aid && <div className="text-xs font-mono break-all mb-2">{aid}</div>}
        {txHash ? (
          <a
            href={scanTxUrl(txHash) ?? undefined}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sm underline text-[color:var(--success)]"
          >
            Anchored on chain ✓
          </a>
        ) : (
          <span className="text-sm text-[color:var(--success)]">Anchored on chain ✓</span>
        )}
      </div>
    );

  return (
    <div className="card mb-6">
      <div className="eyebrow mb-2">One-time setup</div>
      <div className="text-sm font-medium mb-1">Set up your payment identity</div>
      <div className="text-sm text-[color:var(--text-muted)] mb-3 max-w-prose">
        Needed once before your first payment. Gives this wallet a history
        that merchants can see, signed by an identifier only you control.
        Costs up to two small network fees. Do it now, or the pay screen asks for it.
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          value={name}
          onChange={(e) => setName(e.target.value.slice(0, 48))}
          placeholder="Display name (optional)"
          className="px-3 py-2 rounded border border-[color:var(--border-soft)] bg-[color:var(--surface)] text-sm"
        />
        <button
          type="button"
          onClick={anchor}
          disabled={busy}
          className="btn btn-primary text-sm px-4 py-2 disabled:opacity-50"
        >
          {busy ? "Setting up…" : "Set up"}
        </button>
        <button
          type="button"
          onClick={dismiss}
          className="text-xs text-[color:var(--text-muted)] hover:text-[color:var(--text)] underline"
        >
          Not now
        </button>
      </div>
      {error && (
        <div className="text-xs text-[color:var(--warning)] mt-2 break-words">
          {error}
        </div>
      )}
    </div>
  );
}
