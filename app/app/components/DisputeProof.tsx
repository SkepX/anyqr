"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  disputeState,
  pollSession,
  readEvidence,
  signRequest,
  startProof,
  type DisputeState,
  type EvidenceRecord,
} from "../lib/dispute-client";
import { eciesKeys, ensureEciesKeys } from "../lib/identity";
import type { Cip30Api } from "../lib/wallet";
import type { WireOrder } from "../lib/wire";

/** Why a proof session ended, in words a merchant can act on. */
const OUTCOME: Record<string, string> = {
  not_started: "The proof page was never opened.",
  start_failed: "The proof page couldn't start. Try again.",
  sign_in_not_completed: "The Gmail sign-in wasn't finished.",
  data_not_found: "No bank alert was found on the page you opened.",
  proof_failed: "The alert was found, but proving it failed. Try again.",
  missing_data_points: "The alert was missing something the proof needs.",
  invalid_proof: "The proof didn't verify.",
  invalid: "The proof didn't verify.",
  closed_by_user: "You closed the proof page.",
  cancelled: "You closed the proof page.",
  expired: "The proof page expired before you finished.",
};

const when = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/**
 * The merchant's side of a dispute: prove the shop was paid.
 *
 * The proof is the bank's own UPI alert in the merchant's Gmail, proven
 * through Reclaim in a separate tab. The server checks it against the
 * order — shop, amount, day, and that the payment was not used before —
 * and the resolvers rule on what it records.
 */
export function DisputeProof({
  o,
  address,
  getApi,
}: {
  o: WireOrder;
  address: string;
  getApi: () => Promise<Cip30Api | null>;
}) {
  const [state, setState] = useState<DisputeState | null>(null);
  const [bank, setBank] = useState<string>("");
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [waitingSince, setWaitingSince] = useState<number | null>(null);
  const [details, setDetails] = useState<EvidenceRecord | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const busy = step !== null;
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const refresh = useCallback(async () => {
    try {
      const s = await disputeState(o.orderId);
      setState(s);
      if (!bank && s.banks[0]) setBank(s.banks[0].id);
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    }
  }, [o.orderId, bank]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // While a session is open, ask the server — which asks Reclaim — until it
  // ends. Stops on any terminal state rather than spinning forever.
  const pending = state?.proof.state === "pending" ? state.proof : null;
  useEffect(() => {
    if (!pending) return;
    const tick = async () => {
      setNow(Date.now());
      try {
        setState(await pollSession(o.orderId, pending.sessionId));
      } catch {
        /* the next tick retries */
      }
    };
    timer.current = setInterval(tick, 4000);
    return () => {
      if (timer.current) clearInterval(timer.current);
    };
  }, [o.orderId, pending]);

  const begin = async () => {
    setError(null);
    setDetails(null);
    try {
      setStep("Connecting to your wallet…");
      const api = await getApi();
      if (!api) throw new Error("Wallet unavailable. Reconnect it and try again.");
      if (!o.encryptedPaymentAddr)
        throw new Error("This order never received the shop's address, so there's no payment to prove.");
      setStep("Confirm in your wallet that it's you…");
      const keys = eciesKeys() ?? (await ensureEciesKeys(api, address));
      if (!keys) throw new Error("This browser can't open the shop's address. Use the browser you took the order in.");
      const { verificationUrl } = await startProof(api, address, o, bank, keys.secretKeyHex);
      // Open it in a new tab; the poller picks up the result.
      window.open(verificationUrl, "_blank", "noopener");
      setWaitingSince(Date.now());
      await refresh();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setStep(null);
    }
  };

  const showDetails = async () => {
    setError(null);
    try {
      setStep("Confirm in your wallet to view the evidence…");
      const api = await getApi();
      if (!api) throw new Error("Wallet unavailable.");
      const auth = await signRequest(api, address, "evidence", o.orderId);
      setDetails((await readEvidence(o.orderId, auth)).record);
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setStep(null);
    }
  };

  if (!state) return <li className="card-flat text-xs text-[color:var(--text-muted)]">Loading dispute…</li>;
  const proof = state.proof;
  const canProve = state.banks.length > 0;
  const deadline = state.resolveDeadline > 0 && (
    <p className="text-xs text-[color:var(--text-muted)] mt-3">
      Resolvers ({state.threshold} of {state.resolvers.length}) have until{" "}
      <span className="text-[color:var(--text)]">{when(state.resolveDeadline)}</span>. If none rules by
      then, the buyer can take a refund.
    </p>
  );

  // The proof reads an Indian bank's UPI alert. Offering it on an order
  // paid in baht or pesos would ask the merchant for an email that cannot
  // exist, so those go to the resolvers on receipts alone.
  if (o.fiatCurrency !== "INR")
    return (
      <li className="card-flat">
        <div className="eyebrow mb-1">Show the resolvers you paid</div>
        <p className="text-sm text-[color:var(--text-muted)]">
          The buyer disputed this order. Bank-alert proofs read Indian UPI alerts today, so the
          resolvers will rule on this one without one. Send them your payment receipt through
          support.
        </p>
        {deadline}
      </li>
    );

  const bankPicker = (
    <div className="flex flex-wrap items-center gap-2 mt-3">
      <label className="text-xs text-[color:var(--text-muted)]" htmlFor={`bank-${o.orderId}`}>
        You paid from
      </label>
      <select
        id={`bank-${o.orderId}`}
        value={bank}
        onChange={(e) => setBank(e.target.value)}
        disabled={busy}
        className="text-sm bg-[color:var(--surface)] border border-[color:var(--border)] rounded-md px-2 py-1"
      >
        {state.banks.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name}
          </option>
        ))}
        <option value="other">Another bank</option>
      </select>
      <button
        onClick={begin}
        disabled={busy || !canProve || bank === "other" || !bank}
        className="btn btn-primary text-sm px-3 py-1.5 disabled:opacity-50"
      >
        {proof.state === "none" ? "Prove the payment" : "Try again"}
      </button>
    </div>
  );

  return (
    <li className="card-flat">
      <div className="eyebrow mb-1">Prove you paid the shop</div>

      {proof.state === "none" && (
        <p className="text-sm text-[color:var(--text-muted)]">
          The buyer disputed this order. Show the resolvers your bank&apos;s UPI alert for this
          payment. It&apos;s read from your Gmail through Reclaim, and only the amount, the shop,
          the date and the UPI reference are revealed.
        </p>
      )}

      {proof.state === "pending" && (
        <div role="status" aria-live="polite" className="text-sm">
          <p>
            Finish in the Reclaim tab: sign in to Gmail and open the alert for this payment.
          </p>
          <div className="flex flex-wrap gap-3 mt-2 text-xs">
            <a
              href={proof.verificationUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="underline"
            >
              Reopen the Reclaim tab
            </a>
            {waitingSince && now - waitingSince > 30_000 && (
              <span className="text-[color:var(--text-muted)]">
                Still waiting for Reclaim. If you closed the tab, reopen it, or wait for it to
                expire and try again.
              </span>
            )}
          </div>
        </div>
      )}

      {proof.state === "verified" && (
        <div role="status" className="text-sm">
          {proof.matches ? (
            <p className="text-[color:var(--success)]">
              ✓ Proof recorded. Your payment matches this order.
            </p>
          ) : (
            <p className="text-[color:var(--warning)]">
              ⚠ Proof recorded, but it doesn&apos;t match this order.
            </p>
          )}
          <p className="text-xs text-[color:var(--text-muted)] mt-1">
            {proof.matches && proof.strength === "decisive"
              ? "Your bank shows the shop's full UPI ID, so this proof settles the question on its own."
              : "The resolvers review it and decide."}
          </p>
          <button onClick={showDetails} disabled={busy} className="text-xs underline mt-2">
            View what was recorded
          </button>
        </div>
      )}

      {proof.state === "failed" && (
        <p role="alert" className="text-sm text-[color:var(--warning)]">
          {OUTCOME[proof.reason] ?? `The proof didn't complete: ${proof.reason}`}
        </p>
      )}

      {proof.state !== "pending" && !(proof.state === "verified" && proof.matches) && bankPicker}

      {bank === "other" && (
        <p className="text-xs text-[color:var(--text-muted)] mt-2">
          We can&apos;t read that bank&apos;s alerts yet. The resolvers will rule without a bank
          proof, so send them your payment screenshot through support.
        </p>
      )}
      {!canProve && (
        <p className="text-xs text-[color:var(--text-muted)] mt-2">
          Payment proofs aren&apos;t available on this server yet.
        </p>
      )}

      {details && <EvidenceDetails record={details} />}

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
      {deadline}
    </li>
  );
}

/** What a proof recorded, and every way it did or didn't match. */
export function EvidenceDetails({ record }: { record: EvidenceRecord }) {
  const a = record.alert;
  return (
    <div className="mt-3 text-xs border-t border-[color:var(--border-soft)] pt-3 space-y-1">
      {a.ok ? (
        <>
          <Row k="Bank" v={a.bank.toUpperCase()} />
          <Row k="Paid" v={`Rs ${a.amount}`} />
          <Row
            k="To"
            v={`${a.payee}${a.payeeKind === "masked-vpa" ? " (the bank hid most of the UPI ID)" : ""}`}
          />
          <Row
            k="On"
            v={
              a.precision === "day"
                ? new Date(a.paidAt).toLocaleDateString(undefined, { dateStyle: "medium", timeZone: "UTC" })
                : new Date(a.paidAt).toLocaleString()
            }
          />
          <Row k="UPI ref" v={a.reference} />
        </>
      ) : (
        <Row k="Alert" v={a.reason} />
      )}
      <Row k="Order's shop" v={record.expectation.payeeVpa} />
      <Row k="Order's amount" v={`Rs ${(Number(record.expectation.fiatAmount) / 100).toFixed(2)}`} />
      {record.match.ok ? (
        <p className="text-[color:var(--success)] pt-1">Everything matches.</p>
      ) : (
        <ul className="text-[color:var(--warning)] pt-1 list-disc pl-4">
          {record.match.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex gap-3">
      <span className="w-24 shrink-0 text-[color:var(--text-muted)]">{k}</span>
      <span className="font-mono break-all">{v}</span>
    </div>
  );
}
