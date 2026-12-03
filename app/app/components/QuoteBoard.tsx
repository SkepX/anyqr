"use client";
import { useEffect, useState } from "react";
import { type PublishedQuote } from "@qrpay/sdk";
import { merchantProfile, onMerchantProfile } from "../lib/identity";

/**
 * What a merchant is quoting, and what everyone else is.
 *
 * Merchants compete on rate, so the board shows the whole corridor rather
 * than only this desk's own number — a spread means nothing without the
 * ones it is competing against.
 *
 * READ ONLY. Publishing lives in QuoteDesk, which owns the form, the
 * seal-capability gate and the live reference rate. This card used to
 * carry a second form of its own, permanently disabled, sitting directly
 * below the working one and telling the merchant they needed an
 * agent-issued identity they could not get from here.
 */
export function QuoteBoard() {
  const [corridor, setCorridor] = useState<string | null>(null);
  const [quotes, setQuotes] = useState<PublishedQuote[] | null>(null);

  useEffect(() => {
    const read = () => setCorridor(merchantProfile().corridors[0] ?? null);
    read();
    return onMerchantProfile(read);
  }, []);

  useEffect(() => {
    if (!corridor) return;
    let live = true;
    const load = () =>
      fetch(`/api/quotes?corridor=${encodeURIComponent(corridor)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (live) setQuotes(d?.quotes ?? []);
        })
        .catch(() => {
          if (live) setQuotes([]);
        });
    load();
    const iv = setInterval(load, 120_000);
    return () => {
      live = false;
      clearInterval(iv);
    };
  }, [corridor]);

  const profile = typeof window === "undefined" ? null : merchantProfile();
  if (!profile?.corridors.length) return null;

  return (
    <div className="card mb-6">
      {/* NO PUBLISHING FORM HERE. QuoteDesk owns publishing; this card
          owns the board. Both rendered a "Your rate" form on the same
          page, and this one was permanently disabled — it told a
          merchant they needed an agent-issued identity while the working
          form sat directly above it. Two forms for one action, one of
          them dead, is worse than either alone. */}
      <div className="text-sm mb-2">
        {corridor} · live quotes{" "}
        <span className="text-[color:var(--text-muted)]">cheapest first</span>
      </div>
      {quotes === null && (
        <div className="text-sm text-[color:var(--text-muted)]">Reading the chain…</div>
      )}
      {quotes?.length === 0 && (
        <div className="text-sm text-[color:var(--text-muted)]">
          Nobody has quoted this corridor yet. Buyers pay the default 2%
          until someone does.
        </div>
      )}
      {!!quotes?.length && (
        <ul className="flex flex-col gap-1">
          {quotes.map((q) => (
            <li
              key={q.txHash}
              className="flex items-baseline justify-between gap-3 text-sm font-mono"
            >
              <span>{(q.spreadBps / 100).toFixed(2)}%</span>
              <span className="text-[color:var(--text-muted)] text-xs">
                up to {(Number(q.maxOrderUsdc) / 1_000_000).toFixed(2)} ·{" "}
                {q.pkh.slice(0, 10)}…
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
