import Link from "next/link";
import type { ReactNode } from "react";
import { FilmPlayer } from "./components/FilmPlayer";
import { NetworkName, StableList } from "./components/Symbols";
import { COUNTRIES, LIVE_COUNTRIES } from "./lib/countries";

/** Entrance stagger — 80ms steps, matching the 4px rhythm of the layout. */
const stagger = (step: number) => ({ animationDelay: `${step * 80}ms` });

/** How each scheme writes its own name, where the rail id differs. */
const RAIL_NAMES: Record<string, string> = { PIX: "Pix", QRPh: "QR Ph" };

const STEPS = [
  {
    title: "Scan the shop's QR",
    body: "Point at the code the shop already shows: UPI, Pix, QRIS and seven more. anyqr reads it and prices it in your stablecoin.",
  },
  {
    title: "Lock it in escrow",
    body: "Your coins go into an Aiken contract on Cardano. Not to anyqr, not to the merchant. You can cancel until someone accepts.",
  },
  {
    title: "A merchant pays the shop",
    body: "A local merchant pays the shop from their bank. You confirm, and the same transaction releases the coins to them.",
  },
];

const SAFEGUARDS = [
  {
    title: "Non-custodial",
    body: "The escrow is an Aiken contract with no upgrade key. The app holds no key that can move your funds.",
  },
  {
    title: "Refund by default",
    body: "If nobody accepts, cancel any time. If a dispute goes unruled for 48 hours, the buyer takes the order back in full.",
  },
  {
    title: "Proof, not promises",
    body: "A merchant proves the shop was paid with a Reclaim proof of their bank's alert. Two of three resolvers rule on it.",
  },
  {
    title: "Identity on chain",
    body: "Every buyer and merchant gets a KERI identity anchored on Cardano under CIP-0170, readable by anyone.",
  },
];

export default function Landing() {
  return (
    <main className="flex-1 flex flex-col">
      <header className="sticky top-0 z-40 border-b border-[color:var(--border)] bg-[color:var(--bg)]/90 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-5 py-3.5 sm:px-8">
          <Link href="/" className="flex items-baseline gap-2.5">
            <span className="text-lg font-semibold tracking-tight">anyqr</span>
            <span className="hidden text-xs text-[color:var(--text-muted)] sm:inline">
              by SyncAI.network
            </span>
          </Link>
          <nav className="hidden items-center gap-7 text-sm text-[color:var(--text-muted)] md:flex">
            <a href="#how" className="hover:text-[color:var(--text)]">How it works</a>
            <a href="#countries" className="hover:text-[color:var(--text)]">Countries</a>
            <a href="#safety" className="hover:text-[color:var(--text)]">Safety</a>
            <Link href="/stats" className="hover:text-[color:var(--text)]">Stats</Link>
          </nav>
          <div className="flex items-center gap-3">
            <span className="pill hidden sm:inline-flex">
              <span className="dot-live" aria-hidden />
              Live on <NetworkName />
            </span>
            <Link href="/start" className="btn btn-primary !px-4 !py-2">
              Open app
            </Link>
          </div>
        </div>
      </header>

      {/* Hero: the promise, then the film at full width. */}
      <section className="hero-grid">
        <div className="mx-auto max-w-6xl px-5 pt-14 text-center sm:px-8 sm:pt-20">
          <div
            className="callout fade-up mx-auto mb-8 inline-block text-left text-sm text-[color:var(--text-muted)]"
            style={stagger(0)}
          >
            <span className="text-[color:var(--text)]">
              Orders fill on the Cardano-native book today.
            </span>{" "}
            Global liquidity via{" "}
            <span className="font-medium text-[color:var(--text)]">p2p.foundation</span> coming
            soon.
          </div>

          <h1
            className="serif fade-up mx-auto mb-6 max-w-4xl text-[52px] leading-[1] tracking-[-0.03em] sm:text-[80px] lg:text-[104px]"
            style={stagger(1)}
          >
            Pay any local QR
            <br />
            with <span className="mark">stablecoins</span>
          </h1>

          <p
            className="fade-up mx-auto mb-9 max-w-2xl text-lg leading-relaxed text-[color:var(--text-muted)] sm:text-xl"
            style={stagger(2)}
          >
            Spend Cardano stablecoins at shops in {LIVE_COUNTRIES.length} countries. An escrow
            contract holds your coins while a local merchant pays the shop in local currency.
            About a minute, end to end.
          </p>

          <div
            className="fade-up mb-12 flex flex-wrap items-center justify-center gap-3 sm:mb-14"
            style={stagger(3)}
          >
            <Link href="/start" className="btn btn-primary !px-6 !py-3 text-[15px]">
              Start paying <span aria-hidden>→</span>
            </Link>
            <Link href="/merchant" className="btn btn-ghost bg-[color:var(--surface)] !px-6 !py-3 text-[15px]">
              Open merchant desk
            </Link>
          </div>
        </div>

        <div className="fade-up mx-auto max-w-6xl px-5 pb-14 sm:px-8 sm:pb-20" style={stagger(4)}>
          <FilmPlayer />
        </div>
      </section>

      {/* Facts, hairline-divided. */}
      <section className="mx-auto w-full max-w-6xl px-5 sm:px-8">
        <div className="strip grid-cols-1 sm:grid-cols-4">
          <Fact value="~60 sec" label="from scan to settled" />
          <Fact value={String(LIVE_COUNTRIES.length)} label="local QR networks" />
          <Fact value="0.25%" label="anyqr fee, on completed orders" />
          <Fact value={<StableList />} label="accepted on Cardano" />
        </div>
      </section>

      <section id="how" className="mx-auto w-full max-w-6xl scroll-mt-20 px-5 py-20 sm:px-8 sm:py-28">
        <SectionHead eyebrow="How it works" title="Three steps, one contract" />
        <ol className="grid gap-4 md:grid-cols-3">
          {STEPS.map((s, i) => (
            <li key={s.title} className="card flex flex-col gap-3 !p-6">
              <span className="font-mono text-sm text-[color:var(--text-muted)]">
                0{i + 1}
              </span>
              <h3 className="text-xl font-medium tracking-tight">{s.title}</h3>
              <p className="text-sm leading-relaxed text-[color:var(--text-muted)]">{s.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section
        id="countries"
        className="scroll-mt-20 border-y border-[color:var(--border-soft)] bg-[color:var(--surface-alt)]"
      >
        <div className="mx-auto max-w-6xl px-5 py-20 sm:px-8 sm:py-28">
          <SectionHead
            eyebrow="Countries"
            title={
              <>
                Ten local QR <span className="mark">networks</span>
              </>
            }
            body="anyqr reads each country's own QR standard. Merchants are joining country by country, starting with India."
          />
          <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            {COUNTRIES.map((c) => (
              <li key={c.code} className="card flex flex-col gap-1 !p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2 font-medium">
                    <span aria-hidden className="text-lg">
                      {c.flag}
                    </span>
                    {c.name}
                  </span>
                  {/* Every corridor is live; on a phone the tag would crowd the name. */}
                  {c.live && (
                    <span className="hidden sm:inline">
                      <span className="pill pill-live !px-2 !py-0">live</span>
                    </span>
                  )}
                </div>
                <span className="font-mono text-xs text-[color:var(--text-muted)]">
                  {RAIL_NAMES[c.rail] ?? c.rail} · {c.symbol}
                </span>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="mx-auto w-full max-w-6xl px-5 py-20 sm:px-8 sm:py-28">
        <SectionHead eyebrow="Two ways in" title="Pay at a shop, or earn as a merchant" />
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <RoleCard
            href="/start"
            badge="For anyone with a wallet"
            title="I want to pay"
            body="Scan the shop's own QR code and pay from your Cardano stablecoins. You see one total price before you sign."
            cta="Start paying"
            primary
          />
          <RoleCard
            href="/merchant"
            badge="For local liquidity providers"
            title="I want to earn"
            body="Pay shops from your bank and receive stablecoins plus the spread you set, straight from the escrow."
            cta="Open merchant desk"
          />
        </div>
      </section>

      <section id="safety" className="scroll-mt-20 border-t border-[color:var(--border-soft)]">
        <div className="mx-auto max-w-6xl px-5 py-20 sm:px-8 sm:py-28">
          <SectionHead
            eyebrow="Safety"
            title={
              <>
                Nobody holds <span className="mark">your money</span>
              </>
            }
            body="The contract decides where coins can go: back to the buyer, or to the merchant who accepted, less anyqr's 0.25% fee on a completed order."
          />
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {SAFEGUARDS.map((s) => (
              <div key={s.title} className="card flex flex-col gap-2 !p-6">
                <h3 className="text-lg font-medium tracking-tight">{s.title}</h3>
                <p className="text-sm leading-relaxed text-[color:var(--text-muted)]">{s.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="bg-[color:var(--text)] text-[color:var(--bg)]">
        <div className="mx-auto flex max-w-6xl flex-col items-start gap-8 px-5 py-20 sm:px-8 md:flex-row md:items-end md:justify-between">
          <h2 className="serif max-w-2xl text-[44px] leading-[1] tracking-[-0.02em] sm:text-[64px]">
            Your next coffee, paid in <span className="mark">stablecoins</span>
          </h2>
          <div className="flex flex-wrap gap-3">
            <Link href="/start" className="btn btn-primary !px-6 !py-3 text-[15px]">
              Start paying <span aria-hidden>→</span>
            </Link>
            <Link
              href="/merchant"
              className="btn !border-[color:var(--bg)] !px-6 !py-3 text-[15px] text-[color:var(--bg)] hover:bg-white/10"
            >
              Become a merchant
            </Link>
          </div>
        </div>
      </section>

      <footer className="border-t border-[color:var(--border)]">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-5 py-6 text-sm text-[color:var(--text-muted)] sm:px-8">
          <span>
            <span className="font-semibold text-[color:var(--text)]">anyqr</span> by
            SyncAI.network · Cardano <NetworkName />
          </span>
          <nav className="flex flex-wrap items-center gap-5">
            <Link href="/stats" className="hover:text-[color:var(--text)]">
              Stats
            </Link>
            <a
              href="https://github.com/SkepX/anyqr"
              target="_blank"
              rel="noopener noreferrer"
              className="hover:text-[color:var(--text)]"
            >
              GitHub
            </a>
            <span>MIT licensed</span>
          </nav>
        </div>
      </footer>
    </main>
  );
}

function SectionHead(props: { eyebrow: string; title: ReactNode; body?: string }) {
  return (
    <div className="mb-10 max-w-2xl sm:mb-12">
      <div className="eyebrow mb-3">{props.eyebrow}</div>
      <h2 className="serif text-[40px] leading-[1] tracking-[-0.02em] sm:text-[56px]">
        {props.title}
      </h2>
      {props.body && (
        <p className="mt-4 text-base leading-relaxed text-[color:var(--text-muted)] sm:text-lg">
          {props.body}
        </p>
      )}
    </div>
  );
}

function Fact({ value, label }: { value: ReactNode; label: string }) {
  return (
    <div className="px-5 py-5 sm:px-6">
      <div className="display text-2xl sm:text-3xl">{value}</div>
      <div className="mt-1 text-sm text-[color:var(--text-muted)]">{label}</div>
    </div>
  );
}

function RoleCard(props: {
  href: string;
  badge: string;
  title: string;
  body: string;
  cta: string;
  primary?: boolean;
}) {
  const { href, badge, title, body, cta, primary } = props;
  return (
    <Link
      href={href}
      style={{
        background: primary ? "var(--accent)" : "var(--surface)",
        borderColor: "var(--border)",
      }}
      className="group flex h-full flex-col p-7 rounded-lg border relative z-10
                 transition-[box-shadow,transform] duration-150 ease-out
                 hover:shadow-[4px_4px_0_0_var(--border)] hover:-translate-y-0.5
                 focus-visible:shadow-[4px_4px_0_0_var(--border)]"
    >
      <div className={`eyebrow mb-3 ${primary ? "opacity-70" : ""}`}>{badge}</div>
      <div className="display text-3xl sm:text-[34px] mb-3 leading-tight">{title}</div>
      <p
        className={`text-[15px] leading-relaxed mb-6 ${
          primary ? "text-[color:var(--accent-ink)]/80" : "text-[color:var(--text-muted)]"
        }`}
      >
        {body}
      </p>
      <span className="mt-auto inline-flex items-center gap-1.5 text-sm font-medium">
        {cta}
        <span className="transition-transform duration-150 ease-out group-hover:translate-x-1">
          →
        </span>
      </span>
    </Link>
  );
}
