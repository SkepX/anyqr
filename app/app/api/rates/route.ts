import { NextResponse } from "next/server";
import { CORRIDORS } from "@qrpay/sdk";

export const dynamic = "force-dynamic";

/**
 * Live FX for the corridors anyqr settles.
 *
 * The pay screen used a constant — `97.65` rupees per USD — which was both
 * single-corridor and, by the time anyone checked, about 3.5% away from the
 * market against a 2% merchant spread. A stale rate does not fail loudly;
 * it quietly overcharges one side of every trade.
 *
 * SERVED STALE, NEVER GUESSED. The upstream is cached briefly, and a cached
 * answer is served while it is fresh enough to price with. Past
 * MAX_SERVE_AGE_MS the route returns 503 rather than a rate it cannot
 * stand behind — the UI then refuses to quote, which is the right failure
 * for money.
 *
 * The source is overridable so this is not welded to one free endpoint.
 */
const SOURCE_URL =
  process.env.FX_RATES_URL ?? "https://open.er-api.com/v6/latest/USD";

/** Serve a cached rate for this long without re-fetching. */
const FRESH_MS = 5 * 60_000;
/** Beyond this, refuse rather than price off it. */
const MAX_SERVE_AGE_MS = 60 * 60_000;

const WANTED = [...new Set(CORRIDORS.map((c) => c.currency))];

interface Cached {
  rates: Record<string, number>;
  source: string;
  upstreamAt: string | null;
  fetchedAt: number;
}
let cache: Cached | null = null;

async function fetchRates(): Promise<Cached> {
  const r = await fetch(SOURCE_URL, { cache: "no-store" });
  if (!r.ok) throw new Error(`rate source returned ${r.status}`);
  const body = (await r.json()) as {
    result?: string;
    rates?: Record<string, number>;
    provider?: string;
    time_last_update_utc?: string;
  };
  if (body.result && body.result !== "success")
    throw new Error(`rate source reported ${body.result}`);

  const all = body.rates ?? {};
  const rates: Record<string, number> = {};
  for (const ccy of WANTED) {
    const v = all[ccy];
    // A missing or absurd rate is a broken answer, not a usable one.
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0)
      throw new Error(`rate source gave no usable rate for ${ccy}`);
    rates[ccy] = v;
  }
  return {
    rates,
    source: body.provider ?? SOURCE_URL,
    upstreamAt: body.time_last_update_utc ?? null,
    fetchedAt: Date.now(),
  };
}

export async function GET() {
  const age = cache ? Date.now() - cache.fetchedAt : Infinity;
  if (cache && age < FRESH_MS)
    return NextResponse.json({ ...cache, base: "USD", stale: false });

  try {
    cache = await fetchRates();
    return NextResponse.json({ ...cache, base: "USD", stale: false });
  } catch (e) {
    const msg = String(e instanceof Error ? e.message : e);
    if (cache && Date.now() - cache.fetchedAt < MAX_SERVE_AGE_MS) {
      // Usable but worth saying so — the client shows the age.
      return NextResponse.json({ ...cache, base: "USD", stale: true, warning: msg });
    }
    console.error("[rates]", msg);
    return NextResponse.json(
      { error: "no usable exchange rate right now", detail: msg },
      { status: 503 },
    );
  }
}
