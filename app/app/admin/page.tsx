"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { WalletButton } from "../components/WalletButton";
import { EvidenceDetails } from "../components/DisputeProof";
import { fetchConfig, scanTxUrl, withTxLock } from "../lib/client-sdk";
import { fiatText } from "../lib/countries";
import {
  cosignRuling,
  resubmitRuling,
  disputeState,
  proposeRuling,
  readEvidence,
  signRequest,
  type DisputeState,
  type EvidenceRecord,
} from "../lib/dispute-client";
import {
  isDeadChannelError,
  useWalletConnect,
  withWalletKeepAlive,
  type Cip30Api,
} from "../lib/wallet";
import type { WireOrder } from "../lib/wire";

/** A disputed order, with both parties' payout addresses resolved. */
interface DisputedOrder extends WireOrder {
  merchantAddress: string | null;
  userAddress: string | null;
}

const short = (k: string) => `${k.slice(0, 6)}…${k.slice(-4)}`;
const when = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/**
 * Dispute resolution, by a threshold of resolvers.
 *
 * Each order names its own resolvers and how many must agree, in its
 * datum, and the validator counts their signatures. So a ruling is a
 * transaction one resolver builds and signs partially, naming who will
 * co-sign; the others review the same evidence and add their signatures;
 * the last one submits it.
 *
 * Nobody here holds anyone else's key, and the validator still constrains
 * the outcome: the escrow can reach only the buyer or the merchant named in
 * the datum, in full. A wrong ruling needs a threshold of resolvers to
 * agree to it.
 */
export default function ResolversPage() {
  const { conn, getApi } = useWalletConnect();
  const [orders, setOrders] = useState<DisputedOrder[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connPkh, setConnPkh] = useState<string | null>(null);

  useEffect(() => {
    void fetchConfig().catch(() => setError("Couldn't load the escrow config."));
  }, []);

  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/orders/list", { cache: "no-store" });
      if (!r.ok) return;
      const { orders: all } = (await r.json()) as { orders: DisputedOrder[] };
      setOrders(all.filter((o) => o.status === "Disputed"));
    } catch {
      /* a failed poll is not worth a red card; the next one retries */
    }
  }, []);

  useEffect(() => {
    void load();
    const iv = setInterval(load, 15_000);
    return () => clearInterval(iv);
  }, [load]);

  // The datum names payment key hashes; derive the connected one rather
  // than ask the wallet, so it is compared against exactly what the
  // validator checks.
  useEffect(() => {
    if (!conn) {
      setConnPkh(null);
      return;
    }
    let live = true;
    void import("@lucid-evolution/lucid").then(({ paymentCredentialOf }) => {
      if (!live) return;
      try {
        setConnPkh(paymentCredentialOf(conn.address).hash);
      } catch {
        setConnPkh(null);
      }
    });
    return () => {
      live = false;
    };
  }, [conn]);

  return (
    <main className="flex-1 flex flex-col items-center px-5 py-8">
      <div className="max-w-2xl w-full">
        <div className="flex items-center justify-between mb-8">
          <Link
            href="/"
            className="text-sm text-[color:var(--text-muted)] hover:text-[color:var(--text)]"
          >
            ← anyqr
          </Link>
          <WalletButton />
        </div>

        <div className="eyebrow mb-3">Arbitration</div>
        <h1 className="display text-3xl leading-tight mb-2">Disputed orders</h1>
        <p className="text-sm text-[color:var(--text-muted)] mb-8 max-w-prose">
          Each order names its resolvers and how many must agree. One proposes a ruling and signs
          it; the others review the same evidence and co-sign. The escrow can only go to the buyer
          or the merchant, in full. That is enforced on chain, so the question here is who was
          right.
        </p>

        {!conn && (
          <div className="card mb-6 text-sm">Connect a resolver wallet to review and sign.</div>
        )}
        {error && (
          <div role="alert" className="card mb-4 text-sm text-[color:var(--warning)] break-words">
            {error}
          </div>
        )}
        {orders === null && <div className="text-sm text-[color:var(--text-muted)]">Loading…</div>}
        {orders?.length === 0 && (
          <div className="card text-sm text-[color:var(--text-muted)]">Nothing is disputed right now.</div>
        )}

        <div className="flex flex-col gap-3">
          {orders?.map((o) => (
            <DisputeCard
              key={o.orderId}
              o={o}
              me={connPkh}
              address={conn?.address ?? null}
              getApi={getApi}
              onSettled={load}
            />
          ))}
        </div>
      </div>
    </main>
  );
}

function DisputeCard({
  o,
  me,
  address,
  getApi,
  onSettled,
}: {
  o: DisputedOrder;
  me: string | null;
  address: string | null;
  getApi: (opts?: { fresh?: boolean }) => Promise<Cip30Api | null>;
  onSettled: () => void;
}) {
  const [state, setState] = useState<DisputeState | null>(null);
  const [evidence, setEvidence] = useState<EvidenceRecord | null | undefined>(undefined);
  const [toMerchant, setToMerchant] = useState<boolean | null>(null);
  const [cosigners, setCosigners] = useState<string[]>([]);
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setState(await disputeState(o.orderId));
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    }
  }, [o.orderId]);

  useEffect(() => {
    void refresh();
    const iv = setInterval(refresh, 15_000);
    return () => clearInterval(iv);
  }, [refresh]);

  const mine = !!me && o.resolvers.includes(me);
  const others = o.resolvers.filter((k) => k !== me);
  const needed = Math.max(0, o.resolverThreshold - 1);

  /** Run a wallet action, surviving the extension's idle shutdown once. */
  const withWallet = async <T,>(fn: (api: Cip30Api) => Promise<T>): Promise<T> =>
    withTxLock(async () => {
      const api = await getApi();
      if (!api) throw new Error("Wallet unavailable");
      try {
        return await withWalletKeepAlive(api, () => fn(api));
      } catch (e) {
        if (!isDeadChannelError(e)) throw e;
        const fresh = await getApi({ fresh: true });
        if (!fresh) throw e;
        return await withWalletKeepAlive(fresh, () => fn(fresh));
      }
    });

  const run = async (label: string, fn: () => Promise<void>) => {
    setError(null);
    setStep(label);
    try {
      await fn();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e).slice(0, 400));
    } finally {
      setStep(null);
    }
  };

  const review = () =>
    run("Confirm in your wallet to read the evidence…", async () => {
      if (!address) throw new Error("Connect your wallet first.");
      const { record } = await withWallet((api) => signRequest(api, address, "evidence", o.orderId).then((auth) => readEvidence(o.orderId, auth)));
      setEvidence(record);
    });

  const propose = () =>
    run("Building the ruling and asking your wallet to sign…", async () => {
      if (toMerchant === null) throw new Error("Choose who the escrow goes to.");
      if (!me) throw new Error("Connect your wallet first.");
      if (cosigners.length < needed) throw new Error(`Pick ${needed} co-signer${needed === 1 ? "" : "s"}.`);
      const s = await withWallet((api) =>
        proposeRuling(api, o, toMerchant, [me, ...cosigners], state?.proof.state === "verified" ? state.proof.hash : null),
      );
      setState(s);
    });

  const cosign = () =>
    run("Asking your wallet to co-sign…", async () => {
      const p = state?.proposal;
      if (!p) return;
      const s = await withWallet((api) => cosignRuling(api, o.orderId, p));
      setState(s);
      if (s.proposal?.submittedTxHash) onSettled();
    });

  const resubmit = () =>
    run("Submitting the ruling…", async () => {
      const p = state?.proposal;
      if (!p) return;
      const s = await resubmitRuling(o.orderId, p.id);
      setState(s);
      if (s.proposal?.submittedTxHash) onSettled();
    });

  const proof = state?.proof;
  const proposal = state?.proposal;
  const iMustSign = !!proposal && !!me && proposal.missing.includes(me);

  return (
    <div className="card">
      <div className="flex items-baseline justify-between gap-3 mb-2 flex-wrap">
        <span className="font-mono text-xs break-all">#{o.orderId.slice(0, 16)}</span>
        <a
          href={scanTxUrl(o.txHash) ?? undefined}
          target="_blank"
          rel="noopener noreferrer"
          className="text-xs underline text-[color:var(--text-muted)]"
        >
          escrow utxo
        </a>
      </div>
      <div className="text-sm mb-1">
        {o.fiatCurrency} {fiatText(o.fiatAmount, o.fiatCurrency)} ·{" "}
        {(Number(o.usdcAmount) / 1_000_000).toFixed(6)} locked
      </div>
      <div className="text-xs text-[color:var(--text-muted)] mb-3">
        {o.resolverThreshold} of {o.resolvers.length} resolvers must sign
        {o.resolveDeadline > 0 && <> · if nobody rules by {when(o.resolveDeadline)}, the buyer can take a refund</>}
        {mine ? " · you are one of them" : me ? " · you are not a resolver for this order" : ""}
      </div>

      {/* The merchant's proof */}
      <div className="border-t border-[color:var(--border-soft)] pt-3 mb-3 text-sm">
        <div className="eyebrow mb-1">Merchant&apos;s payment proof</div>
        {!proof && <span className="text-[color:var(--text-muted)]">Loading…</span>}
        {proof?.state === "none" && (
          <span className="text-[color:var(--text-muted)]">None yet. The merchant hasn&apos;t proven a payment.</span>
        )}
        {proof?.state === "pending" && (
          <span className="text-[color:var(--text-muted)]">The merchant is proving it now.</span>
        )}
        {proof?.state === "failed" && (
          <span className="text-[color:var(--warning)]">Their last attempt failed ({proof.reason}).</span>
        )}
        {proof?.state === "verified" && (
          <span className={proof.matches ? "text-[color:var(--success)]" : "text-[color:var(--warning)]"}>
            {proof.matches ? "✓ Matches this order" : "⚠ Recorded, but doesn't match this order"}
            {proof.matches &&
              (proof.strength === "decisive"
                ? ": the bank names the shop's full UPI ID"
                : ". Supporting evidence: confirm it before paying the merchant")}
          </span>
        )}
        {proof?.state === "verified" && (
          <div className="mt-1">
            <button onClick={review} disabled={!!step || !mine} className="text-xs underline disabled:opacity-50">
              Review the evidence
            </button>
            <span className="text-xs text-[color:var(--text-faint)] font-mono ml-2">{proof.hash.slice(0, 16)}…</span>
          </div>
        )}
        {evidence && <EvidenceDetails record={evidence} />}
        {evidence === null && <p className="text-xs text-[color:var(--text-muted)] mt-1">No evidence on record.</p>}
      </div>

      {/* The ruling */}
      <div className="border-t border-[color:var(--border-soft)] pt-3 text-sm">
        <div className="eyebrow mb-1">Ruling</div>

        {proposal?.submittedTxHash ? (
          <p role="status" className="text-[color:var(--success)]">
            Ruled for the {proposal.toMerchant ? "merchant" : "buyer"}:{" "}
            <a href={scanTxUrl(proposal.submittedTxHash) ?? undefined} target="_blank" rel="noopener noreferrer" className="underline font-mono">
              {proposal.submittedTxHash.slice(0, 12)}…
            </a>
          </p>
        ) : proposal ? (
          <div>
            <p>
              Proposed: <strong>{proposal.toMerchant ? "pay the merchant" : "refund the buyer"}</strong>, by{" "}
              <span className="font-mono">{proposal.by === me ? "you" : short(proposal.by)}</span>.
            </p>
            <p className="text-xs text-[color:var(--text-muted)] mt-1">
              {proposal.evidenceLine === "no-evidence"
                ? "Ruled without a payment proof."
                : `Commits to evidence ${proposal.evidenceLine.slice(0, 16)}….`}{" "}
              Waiting on:{" "}
              {proposal.missing.map((k) => (k === me ? "you" : short(k))).join(", ") || "nobody"}
            </p>
            {iMustSign && (
              <button onClick={cosign} disabled={!!step} className="btn btn-primary text-sm px-3 py-1.5 mt-2 disabled:opacity-50">
                Co-sign this ruling
              </button>
            )}
            {proposal.missing.length === 0 && (
              <div className="mt-2">
                <p className="text-xs text-[color:var(--warning)]">
                  Every resolver has signed, but the chain hasn&apos;t accepted it yet
                  {proposal.submitError ? <>: {proposal.submitError.error.slice(0, 200)}</> : "."}
                </p>
                <button onClick={resubmit} disabled={!!step} className="btn btn-primary text-sm px-3 py-1.5 mt-2 disabled:opacity-50">
                  Submit the ruling
                </button>
              </div>
            )}
          </div>
        ) : (
          <p className="text-xs text-[color:var(--text-muted)]">No ruling proposed yet.</p>
        )}

        {mine && !proposal?.submittedTxHash && (
          <details className="mt-3" open={!proposal}>
            <summary className="text-xs cursor-pointer text-[color:var(--text-muted)]">
              {proposal ? "Propose a different ruling" : "Propose a ruling"}
            </summary>
            <fieldset className="mt-2 space-y-2" disabled={!!step}>
              <legend className="sr-only">Who gets the escrow</legend>
              <div className="flex gap-4 text-sm">
                <label className="flex items-center gap-1">
                  <input type="radio" name={`d-${o.orderId}`} checked={toMerchant === false} onChange={() => setToMerchant(false)} disabled={!o.userAddress} />
                  Refund the buyer
                </label>
                <label className="flex items-center gap-1">
                  <input type="radio" name={`d-${o.orderId}`} checked={toMerchant === true} onChange={() => setToMerchant(true)} disabled={!o.merchantAddress} />
                  Pay the merchant
                </label>
              </div>
              {needed > 0 && (
                <div className="text-xs">
                  <div className="text-[color:var(--text-muted)] mb-1">
                    Who co-signs ({needed} needed). The transaction names them, and only they can complete it:
                  </div>
                  {others.map((k) => (
                    <label key={k} className="flex items-center gap-1 font-mono">
                      <input
                        type="checkbox"
                        checked={cosigners.includes(k)}
                        onChange={(e) =>
                          setCosigners((c) => (e.target.checked ? [...c, k] : c.filter((x) => x !== k)))
                        }
                      />
                      {short(k)}
                    </label>
                  ))}
                </div>
              )}
              <button onClick={propose} className="btn btn-ghost text-sm px-3 py-1.5 disabled:opacity-50">
                Sign and propose
              </button>
            </fieldset>
          </details>
        )}
      </div>

      {step && (
        <p role="status" className="text-xs text-[color:var(--text-muted)] mt-2">
          {step}
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-[color:var(--warning)] mt-2 break-words">
          {error}
        </p>
      )}
    </div>
  );
}
