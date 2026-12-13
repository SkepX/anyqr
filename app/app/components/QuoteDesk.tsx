"use client";
import { useCallback, useEffect, useState } from "react";
import type { RateQuote } from "@qrpay/sdk";
import { scanTxUrl, plainTxError } from "../lib/client-sdk";
import { keriConfig } from "../lib/keri";
import { maxOrderUsdc, merchantProfile, onMerchantProfile } from "../lib/identity";
import { publishMyQuote } from "../lib/quote-publish";
import { useWalletConnect } from "../lib/wallet";

/** A quote under this is not a price, it is a mistake. The SDK caps at 1000. */
const MAX_SPREAD_BPS = 1_000;
const DEFAULT_SPREAD_BPS = 200;
/** A day, matching the "merchants quote daily" shape of the adoption model. */
const VALID_FOR_MIN = 60 * 24;

interface Rates {
  rates: Record<string, number>;
  stale?: boolean;
  fetchedAt?: number;
  /** Currencies with no usable rate right now, and why. */
  unavailable?: Record<string, string>;
}

/**
 * The merchant's side of the rate book.
 *
 * Quotes were publishable by the SDK and provable on Preprod long before
 * anything in the app could emit one — only the e2e script did, which
 * meant no recruited merchant would ever have published a single quote.
 * This is that affordance.
 *
 * The reference rate is never typed in and never hardcoded: it comes from
 * /api/rates, which serves a cached live rate and returns 503 rather than
 * guess. If there is no rate, this refuses to quote. A stale rate does not
 * fail loudly — it quietly misprices one side of every trade — so the
 * failure has to be the visible one.
 */
export function QuoteDesk() {
  const { conn, getApi } = useWalletConnect();
  const [corridors, setCorridors] = useState<string[]>([]);
  const [corridor, setCorridor] = useState("");
  const [spread, setSpread] = useState(DEFAULT_SPREAD_BPS);
  const [rates, setRates] = useState<Rates | null>(null);
  const [ratesError, setRatesError] = useState<string | null>(null);
  const [mine, setMine] = useState<RateQuote | null>(null);
  const [busy, setBusy] = useState(false);
  const [txHash, setTxHash] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const read = () => {
      const cs = merchantProfile().corridors;
      setCorridors(cs);
      setCorridor((c) => (cs.includes(c) ? c : cs[0] || ""));
    };
    read();
    return onMerchantProfile(read);
  }, []);

  useEffect(() => {
    let live = true;
    fetch("/api/rates")
      .then(async (r) => {
        if (!r.ok) throw new Error((await r.json()).error ?? `rates ${r.status}`);
        return r.json();
      })
      .then((d) => live && setRates(d))
      .catch((e) => live && setRatesError(String(e instanceof Error ? e.message : e)));
    return () => {
      live = false;
    };
  }, []);

  /** This merchant's own live quote for the selected corridor, from chain. */
  const loadMine = useCallback(async () => {
    if (!corridor || !conn) return;
    try {
      const r = await fetch(`/api/quotes?corridor=${encodeURIComponent(corridor)}`);
      if (!r.ok) return;
      const d = (await r.json()) as { quotes?: RateQuote[] };
      const { paymentCredentialOf } = await import("@lucid-evolution/lucid");
      const pkh = paymentCredentialOf(conn.address).hash;
      setMine(d.quotes?.find((q) => q.pkh === pkh) ?? null);
    } catch {
      /* the book is informational here; publishing does not depend on it */
    }
  }, [corridor, conn]);

  useEffect(() => {
    void loadMine();
    // Poll, because this read-back is the only thing telling a merchant
    // whether buyers can see them. It used to run exactly once: on a
    // fresh load the quote is often not indexed yet, so the desk said
    // "you have no live quote" permanently — directly above a board
    // listing that very quote. Matched the board's own interval.
    const iv = setInterval(() => void loadMine(), 120_000);
    return () => clearInterval(iv);
  }, [loadMine]);

  if (keriConfig() === null || !conn || corridors.length === 0) return null;

  const ccy = corridor.split(":")[1] ?? "";
  const reference = rates?.rates?.[ccy];
  const offered = reference ? reference * (1 - spread / 10_000) : null;

  const publish = async () => {
    if (!reference) return;
    setBusy(true);
    setError(null);
    setTxHash(null);
    try {
      const result = await publishMyQuote(getApi, conn.address, {
        corridor,
        spreadBps: spread,
        referenceRate: reference,
        validForMin: VALID_FOR_MIN,
        maxOrderUsdc: maxOrderUsdc(),
      });
      setTxHash(result.txHash);
      void loadMine();
    } catch (e) {
      setError(plainTxError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card mb-6">
      <div className="eyebrow mb-2">Your rate</div>

      {mine ? (
        <div className="text-sm text-[color:var(--text-muted)] mb-3">
          Live at {(mine.referenceRateMicro / 1e6).toFixed(2)} less{" "}
          {mine.spreadBps} bps, until{" "}
          {new Date(mine.validUntil).toLocaleString()}
        </div>
      ) : (
        <div className="text-sm text-[color:var(--text-muted)] mb-3 max-w-prose">
          You have no live quote on this corridor, so buyers comparing rates
          will not see you. Quotes stand for a day.
        </div>
      )}

      {ratesError ? (
        <div className="text-sm text-[color:var(--warning)]">
          No usable exchange rate right now, so there is nothing honest to
          quote against. ({ratesError})
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-end gap-3">
            {corridors.length > 1 && (
              <label className="text-xs text-[color:var(--text-muted)]">
                Corridor
                <select
                  value={corridor}
                  onChange={(e) => setCorridor(e.target.value)}
                  className="block mt-1 px-3 py-2 rounded border border-[color:var(--border-soft)] bg-[color:var(--surface)] text-sm"
                >
                  {corridors.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="text-xs text-[color:var(--text-muted)]">
              Your spread (bps)
              <input
                type="number"
                min={0}
                max={MAX_SPREAD_BPS}
                value={spread}
                onChange={(e) =>
                  setSpread(
                    Math.max(
                      0,
                      Math.min(MAX_SPREAD_BPS, Number(e.target.value) || 0),
                    ),
                  )
                }
                className="block mt-1 w-28 px-3 py-2 rounded border border-[color:var(--border-soft)] bg-[color:var(--surface)] text-sm font-mono"
              />
            </label>
            <button
              type="button"
              onClick={publish}
              disabled={busy || !reference}
              className="btn btn-primary text-sm px-4 py-2 disabled:opacity-50"
            >
              {busy ? "Publishing…" : mine ? "Update quote" : "Publish quote"}
            </button>
          </div>

          <div className="mt-3 text-sm font-mono text-[color:var(--text-muted)]">
            {reference ? (
              <>
                reference {reference.toFixed(4)} {ccy}/USD → you offer{" "}
                <span className="text-[color:var(--text)]">
                  {offered?.toFixed(4)}
                </span>
                {rates?.stale && (
                  <span className="text-[color:var(--warning)] ml-2">
                    (rate is stale)
                  </span>
                )}
              </>
            ) : (
              <>
                no reference rate for {ccy || "this corridor"}
                {ccy && rates?.unavailable?.[ccy] ? `: ${rates.unavailable[ccy]}` : ""}
              </>
            )}
          </div>
        </>
      )}

      {txHash && (
        <a
          href={scanTxUrl(txHash) ?? undefined}
          target="_blank"
          rel="noopener noreferrer"
          className="block mt-3 text-sm underline text-[color:var(--success)]"
        >
          Quote published ✓
        </a>
      )}
      {error && (
        <div className="text-xs text-[color:var(--warning)] mt-2 break-words">
          {error}
        </div>
      )}
    </div>
  );
}
