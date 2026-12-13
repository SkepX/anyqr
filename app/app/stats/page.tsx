"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { scanTxUrl, fetchConfig } from "../lib/client-sdk";

/**
 * The public adoption dashboard.
 *
 * Every number here is derived from the declared footprint and links back
 * to the chain, because the point is not to report the figures but to let
 * someone else check them. Activity we paid for is excluded and the count
 * of what was excluded is shown, rather than quietly dropped.
 */

interface Totals {
  txs: number;
  feesLovelace: string;
  distinctWallets: number;
}
interface EpochRow {
  epoch: number;
  stablecoinTxs: number;
  stablecoinFees: string;
  identityTxs: number;
  identityFees: string;
}
interface Assessment {
  epochs: Array<{
    epoch: number;
    stablecoinAda: number;
    identityAda: number;
    requiredStablecoinAda: number;
    requiredIdentityAda: number;
    stablecoinMet: boolean;
    identityMet: boolean;
    state: "done" | "running" | "upcoming";
  }>;
  misses: number;
  withinAllowance: boolean;
}
interface Footprint {
  network: string;
  escrow: { scriptHash: string; address: string };
  messageTag: string;
  ownWallets: string[];
  metadataLabels: Array<{ label: number; purpose: string }>;
}
interface Indexed {
  network: string;
  footprint: Footprint;
  generatedAt: number;
  /** Counting starts here (ms). */
  measuringFrom: number;
  /** Tagged transactions before it: never counted. */
  beforeMeasuring: number;
  totals: { stablecoins: Totals; identity: Totals };
  epochs: EpochRow[];
  excludedOwnWalletTxs: number;
  assessment: Assessment;
  transactions: Array<{
    txHash: string;
    epoch: number;
    step: string | null;
    orderId: string | null;
    integration: string;
    feeLovelace: string;
    ownWallet: boolean;
  }>;
  warning?: string;
  cached?: boolean;
}

/** Declared targets, from the funded proposal. */
const TARGETS = {
  stablecoins: { txs: 3100, ada: 960, wallets: 31 },
  identity: { txs: 1000, ada: 310, wallets: 9 },
};

const ada = (lovelace: string) => (Number(lovelace) / 1_000_000).toFixed(2);

/** "15 December 2026, 21:44 UTC". */
const utc = (ms: number) =>
  `${new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  }).format(ms)} UTC`;

export default function StatsPage() {
  const [data, setData] = useState<Indexed | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void fetchConfig().catch(() => {});
    const load = () =>
      fetch("/api/indexer")
        .then(async (r) => {
          const j = await r.json();
          if (!r.ok) throw new Error(j.error ?? "indexer unavailable");
          return j as Indexed;
        })
        .then(setData)
        .catch((e) => setError(String(e instanceof Error ? e.message : e)));
    void load();
    const iv = setInterval(load, 60_000);
    return () => clearInterval(iv);
  }, []);

  return (
    <main className="flex-1 flex flex-col items-center px-5 py-8">
      <div className="max-w-3xl w-full">
        <div className="flex items-center justify-between mb-8">
          <Link
            href="/"
            className="text-sm text-[color:var(--text-muted)] hover:text-[color:var(--text)]"
          >
            ← anyqr
          </Link>
          {data && (
            <span className="text-xs text-[color:var(--text-muted)] font-mono">
              {data.network} · {new Date(data.generatedAt).toISOString().slice(0, 19)}Z
            </span>
          )}
        </div>

        <div className="eyebrow mb-3">Adoption</div>
        <h1 className="display text-3xl leading-tight mb-2">
          Counted on chain
        </h1>
        <p className="text-sm text-[color:var(--text-muted)] mb-8 max-w-prose">
          Derived from the declared footprint below. A transaction counts when
          it runs the escrow script, carries our message tag, and was paid for
          by a wallet we do not control.
        </p>

        {error && (
          <div className="card mb-6 text-sm text-[color:var(--warning)]">
            {error}
          </div>
        )}
        {data?.warning && (
          <div className="card mb-6 text-sm text-[color:var(--text-muted)]">
            {data.warning}
          </div>
        )}
        {!data && !error && (
          <div className="text-sm text-[color:var(--text-muted)]">
            Reading the chain…
          </div>
        )}

        {data && (
          <>
            <div className="callout mb-8 text-sm leading-relaxed">
              {data.generatedAt < data.measuringFrom ? (
                <>
                  <span className="font-medium">
                    Counting starts {utc(data.measuringFrom)}
                  </span>
                  , the start of the measurement window. Until then every number
                  here stays at zero.
                </>
              ) : (
                <>
                  <span className="font-medium">Counting since {utc(data.measuringFrom)}</span>
                  , the start of the measurement window.
                </>
              )}
              {data.beforeMeasuring > 0 &&
                ` The ${data.beforeMeasuring} tagged transaction${
                  data.beforeMeasuring === 1 ? "" : "s"
                } before it, our own testing and launch, ${
                  data.beforeMeasuring === 1 ? "is" : "are"
                } not counted.`}
            </div>

            <div className="grid sm:grid-cols-2 gap-3 mb-8">
              {(["stablecoins", "identity"] as const).map((k) => {
                const t = data.totals[k];
                const target = TARGETS[k];
                return (
                  <div key={k} className="card">
                    <div className="eyebrow mb-2">{k}</div>
                    <div className="text-sm font-mono leading-relaxed">
                      <div>
                        {t.txs} / {target.txs} txs
                      </div>
                      <div>
                        ₳{ada(t.feesLovelace)} / ₳{target.ada} fees
                      </div>
                      <div
                        className={
                          t.distinctWallets >= target.wallets
                            ? "text-[color:var(--success)]"
                            : undefined
                        }
                      >
                        {t.distinctWallets} / {target.wallets} wallets
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            <h2 className="display text-xl mb-1">Per epoch, against the floors</h2>
            <p className="text-sm text-[color:var(--text-muted)] mb-3">
              {data.assessment.epochs.every((e) => e.state === "upcoming")
                ? `Starts at epoch ${data.assessment.epochs[0]?.epoch ?? "?"}.`
                : `${data.assessment.misses} miss${data.assessment.misses === 1 ? "" : "es"} so far · ${
                    data.assessment.withinAllowance ? "within the allowance of 2" : "past the allowance of 2"
                  }`}
            </p>
            <div className="card mb-8 overflow-x-auto">
              <table className="w-full text-sm" style={{ minWidth: 460 }}>
                <thead>
                  <tr className="text-left">
                    <th className="pb-2 pr-3 font-medium">Epoch</th>
                    <th className="pb-2 pr-3 font-medium">Stablecoins</th>
                    <th className="pb-2 pr-3 font-medium">Identity</th>
                    <th className="pb-2 font-medium">Floors met</th>
                  </tr>
                </thead>
                <tbody className="font-mono">
                  {data.assessment.epochs.map((e) => (
                    <tr
                      key={e.epoch}
                      className="border-t border-[color:var(--border-soft)]"
                    >
                      <td className="py-1.5 pr-3">{e.epoch}</td>
                      <td className="py-1.5 pr-3">
                        ₳{e.stablecoinAda.toFixed(2)}{" "}
                        <span className="text-[color:var(--text-faint)]">
                          / {e.requiredStablecoinAda}
                        </span>
                      </td>
                      <td className="py-1.5 pr-3">
                        ₳{e.identityAda.toFixed(2)}{" "}
                        <span className="text-[color:var(--text-faint)]">
                          / {e.requiredIdentityAda}
                        </span>
                      </td>
                      <td className="py-1.5">
                        {e.state === "upcoming" ? (
                          <span className="text-[color:var(--text-faint)]">not started</span>
                        ) : e.stablecoinMet && e.identityMet ? (
                          <span className="text-[color:var(--success)]">both</span>
                        ) : e.stablecoinMet || e.identityMet ? (
                          <span className="text-[color:var(--text-muted)]">one</span>
                        ) : e.state === "running" ? (
                          <span className="text-[color:var(--text-muted)]">in progress</span>
                        ) : (
                          <span className="text-[color:var(--text-faint)]">none</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <h2 className="display text-xl mb-3">The declared footprint</h2>
            <div className="card mb-8 text-sm">
              <dl className="flex flex-col gap-2">
                <Row label="network" value={data.footprint.network} />
                <Row label="script hash" value={data.footprint.escrow.scriptHash} />
                <Row label="escrow address" value={data.footprint.escrow.address} />
                <Row label="message tag" value={data.footprint.messageTag} />
                <Row
                  label="metadata labels"
                  value={data.footprint.metadataLabels
                    .map((l) => l.label)
                    .join(", ")}
                />
                <Row
                  label="own wallets"
                  value={`${data.footprint.ownWallets.length} declared · ${data.excludedOwnWalletTxs} txs excluded`}
                />
              </dl>
            </div>

            <h2 className="display text-xl mb-3">
              Transactions{" "}
              <span className="text-sm text-[color:var(--text-muted)] font-sans">
                most recent first
              </span>
            </h2>
            {data.transactions.length === 0 && (
              <div className="card text-sm text-[color:var(--text-muted)]">
                {data.generatedAt < data.measuringFrom
                  ? "Nothing counted yet: the window has not opened."
                  : "Nothing tagged at the escrow address yet."}
              </div>
            )}
            <div className="flex flex-col gap-1.5">
              {data.transactions.map((t) => (
                <div
                  key={t.txHash}
                  className="card-flat flex items-baseline justify-between gap-3 flex-wrap text-sm"
                >
                  <span className="font-mono text-xs">
                    <a
                      href={scanTxUrl(t.txHash) ?? undefined}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline"
                    >
                      {t.txHash.slice(0, 16)}…
                    </a>
                  </span>
                  <span className="text-[color:var(--text-muted)]">
                    {t.step ?? "other"} · {t.integration} · epoch {t.epoch} · ₳
                    {ada(t.feeLovelace)}
                    {t.ownWallet && (
                      <span className="text-[color:var(--warning)]">
                        {" "}
                        · own wallet, not counted
                      </span>
                    )}
                  </span>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </main>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col sm:flex-row sm:gap-3">
      <dt className="text-[color:var(--text-muted)] sm:w-40 shrink-0">{label}</dt>
      <dd className="font-mono text-xs break-all">{value}</dd>
    </div>
  );
}
