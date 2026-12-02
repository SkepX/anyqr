"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { buildClient, signAndSubmitPrepared, withTxLock } from "../lib/client-sdk";
import { disputeState, type DisputeState } from "../lib/dispute-client";
import {
  isDeadChannelError,
  withWalletKeepAlive,
  type Cip30Api,
} from "../lib/wallet";

const when = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/**
 * The buyer's view of their dispute: what the merchant proved, where the
 * ruling stands, and — once the resolvers' time is up with no ruling —
 * the button that takes the escrow back.
 *
 * That button is the buyer's guarantee. The validator lets an unresolved
 * dispute refund the buyer after `resolve_deadline` with no signature from
 * anyone, so a dispute that nobody rules on costs the buyer time, never
 * the money.
 */
export function DisputeStatus({
  o,
  address,
  getApi,
  onSettled,
}: {
  o: { orderId: string; resolveDeadline?: number | null };
  address: string | null;
  getApi: (opts?: { fresh?: boolean }) => Promise<Cip30Api | null>;
  onSettled: () => void;
}) {
  const [state, setState] = useState<DisputeState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const refresh = useCallback(async () => {
    setNow(Date.now());
    try {
      setState(await disputeState(o.orderId));
    } catch {
      /* the next tick retries */
    }
  }, [o.orderId]);

  useEffect(() => {
    void refresh();
    const iv = setInterval(refresh, 20_000);
    return () => clearInterval(iv);
  }, [refresh]);

  // A ruling ends the dispute as surely as a timeout refund does. Only the
  // refund used to say so, and a buyer who reloaded after the resolvers
  // ruled was left on "the escrow is frozen" for good.
  const reported = useRef(false);
  useEffect(() => {
    if (state?.proposal?.submittedTxHash && !reported.current) {
      reported.current = true;
      onSettled();
    }
  }, [state, onSettled]);

  const deadline = o.resolveDeadline ?? 0;
  const timedOut = deadline > 0 && now > deadline;

  const takeRefund = async () => {
    if (!address) return;
    setBusy(true);
    setError(null);
    try {
      const runOnce = async (api: Cip30Api) => {
        const { timeoutRefund } = await import("@qrpay/sdk");
        const client = await buildClient(api, 8);
        const prepared = await timeoutRefund(client).prepare({ orderId: o.orderId, targetAddress: address });
        if (prepared.isErr()) {
          if (isDeadChannelError(prepared.error)) throw prepared.error;
          throw new Error(String(prepared.error.message).slice(0, 400));
        }
        return signAndSubmitPrepared(client, prepared.value, getApi);
      };
      await withTxLock(async () => {
        const api = await getApi();
        if (!api) throw new Error("Wallet unavailable");
        try {
          return await withWalletKeepAlive(api, () => runOnce(api));
        } catch (e) {
          if (!isDeadChannelError(e)) throw e;
          const fresh = await getApi({ fresh: true });
          if (!fresh) throw e;
          return await withWalletKeepAlive(fresh, () => runOnce(fresh));
        }
      });
      onSettled();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  const proof = state?.proof;
  const proposal = state?.proposal;
  return (
    <div className="text-xs text-[color:var(--text-muted)] mt-1.5 space-y-1">
      <div role="status">
        {!proof || proof.state === "none"
          ? "The merchant hasn't proven a payment yet."
          : proof.state === "pending"
            ? "The merchant is proving their payment now."
            : proof.state === "failed"
              ? "The merchant's last proof attempt failed."
              : proof.matches
                ? "The merchant proved a payment that matches this order."
                : "The merchant proved a payment, but it doesn't match this order."}{" "}
        {proposal?.submittedTxHash
          ? "The resolvers have ruled."
          : proposal
            ? `A ruling is being signed (${proposal.toMerchant ? "for the merchant" : "for you"}).`
            : ""}
      </div>
      {!timedOut && deadline > 0 && (
        <div>If nobody rules by {when(deadline)}, you can take your money back.</div>
      )}
      {timedOut && !proposal?.submittedTxHash && (
        <button
          onClick={takeRefund}
          disabled={busy || !address}
          className="btn btn-primary text-sm px-3 py-1.5 disabled:opacity-50"
        >
          {busy ? "Refunding…" : "Nobody ruled in time — take my money back"}
        </button>
      )}
      {error && (
        <p role="alert" className="text-[color:var(--warning)] break-words">
          {error}
        </p>
      )}
    </div>
  );
}
