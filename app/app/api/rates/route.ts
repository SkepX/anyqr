import { NextResponse } from "next/server";
import { CORRIDORS } from "@qrpay/sdk";
import {
  P2P_URL,
  afterRead,
  p2pReference,
  p2pRequest,
  parseP2P,
  sidePrice,
  type InrHeld,
  type P2PAd,
  type P2PReference,
  type P2PSide,
} from "../../lib/inr-rate";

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
 * INR IS PRICED SEPARATELY, from the sell side of Binance P2P USDT/INR
 * (see lib/inr-rate): the rupees an Indian merchant gets when they turn
 * the USDM they were paid back into rupees. Every other currency comes
 * from the FX source below. The two are
 * cached and fail independently: an INR outage leaves the other corridors
 * quoting, and lists INR under `unavailable` with the reason. INR never
 * falls back to the FX source's rupee rate, which is a different price.
 *
 * The source is overridable so this is not welded to one free endpoint.
 */
const SOURCE_URL =
  process.env.FX_RATES_URL ?? "https://open.er-api.com/v6/latest/USD";

/** Serve a cached rate for this long without re-fetching. */
const FRESH_MS = 5 * 60_000;
/** Beyond this, refuse rather than price off it. */
const MAX_SERVE_AGE_MS = 60 * 60_000;
/**
 * INR is re-read every minute. The FX source updates daily, so five
 * minutes costs nothing there; P2P ads move all day.
 */
const INR_FRESH_MS = 60_000;
/** A slow answer from Binance must not hold up the quote. */
const INR_SOURCE_TIMEOUT_MS = 4_000;
/** Pages read per side: two of P2P_ROWS ads (see lib/inr-rate). */
const P2P_PAGES = 2;

const WANTED = [...new Set(CORRIDORS.map((c) => c.currency))];
const FX_WANTED = WANTED.filter((c) => c !== "INR");

interface Cached {
  rates: Record<string, number>;
  source: string;
  upstreamAt: string | null;
  fetchedAt: number;
}
let cache: Cached | null = null;

let inrCache: InrHeld | null = null;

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
  for (const ccy of FX_WANTED) {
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

/**
 * One page of one side of Binance P2P.
 *
 * Binance refuses requests from locations it does not serve, which can
 * include the region a serverless function runs in. That arrives as a
 * non-200 (451 or 403, often an HTML page from its edge) or as a JSON body
 * whose `code` is not "000000"; both are reported as what they are, so a
 * block reads as a block in `unavailable.INR` rather than as "no price".
 */
async function p2pPage(side: P2PSide, page: number): Promise<P2PAd[]> {
  const r = await fetch(P2P_URL, {
    method: "POST",
    cache: "no-store",
    signal: AbortSignal.timeout(INR_SOURCE_TIMEOUT_MS),
    headers: {
      "content-type": "application/json",
      // Binance's public P2P search answers browsers; a bare client is refused.
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
    },
    body: JSON.stringify(p2pRequest(side, page)),
  });
  const text = await r.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!r.ok || body === null) {
    const said =
      body && typeof body === "object"
        ? String((body as { msg?: unknown; message?: unknown }).msg ?? (body as { message?: unknown }).message ?? "")
        : text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const blocked = r.status === 451 || r.status === 403 || /restricted location|not available in your/i.test(said);
    throw new Error(
      `Binance P2P ${side} page ${page}: HTTP ${r.status}${blocked ? " (refused from this server's location)" : ""}${said ? `: ${said.slice(0, 160)}` : ""}`,
    );
  }
  return parseP2P(body, side);
}

/**
 * Both sides, every page in parallel; the price, or why there is none.
 *
 * Only the sell side can stop a price. The buy side is read for the record
 * and its failure is reported in `inr.buy.error`, nothing more.
 */
async function fetchInr(): Promise<P2PReference> {
  const pages = (side: P2PSide) =>
    Promise.all(Array.from({ length: P2P_PAGES }, (_, i) => p2pPage(side, i + 1))).then((ps) => ps.flat());
  const [buy, sell] = await Promise.allSettled([pages("BUY"), pages("SELL")]);
  const side = (r: PromiseSettledResult<P2PAd[]>) =>
    r.status === "fulfilled"
      ? sidePrice(r.value)
      : {
          median: null,
          usable: 0,
          prices: [],
          merchantsOnly: false,
          error: String(r.reason instanceof Error ? r.reason.message : r.reason),
        };
  return p2pReference(side(sell), side(buy));
}

type Served<T> = { value: T; stale: boolean; warning?: string } | { error: string };

async function fx(): Promise<Served<Cached>> {
  const age = cache ? Date.now() - cache.fetchedAt : Infinity;
  if (cache && age < FRESH_MS) return { value: cache, stale: false };
  try {
    cache = await fetchRates();
    return { value: cache, stale: false };
  } catch (e) {
    const msg = String(e instanceof Error ? e.message : e);
    if (cache && Date.now() - cache.fetchedAt < MAX_SERVE_AGE_MS)
      return { value: cache, stale: true, warning: msg };
    console.error("[rates]", msg);
    return { error: msg };
  }
}

async function inr(): Promise<Served<InrHeld>> {
  const age = inrCache ? Date.now() - inrCache.fetchedAt : Infinity;
  if (inrCache && age < INR_FRESH_MS) return { value: inrCache, stale: false };
  let got: P2PReference | Error;
  try {
    got = await fetchInr();
  } catch (e) {
    got = e instanceof Error ? e : new Error(String(e));
  }
  const { held, served } = afterRead(inrCache, got, Date.now());
  inrCache = held;
  if ("error" in served) {
    console.error("[rates] INR", served.error);
    return { error: served.error };
  }
  return { value: served.held, stale: served.stale, warning: served.warning };
}

export async function GET() {
  const [f, i] = await Promise.all([fx(), inr()]);
  const rates: Record<string, number> = {};
  const unavailable: Record<string, string> = {};
  const warnings: string[] = [];
  let stale = false;

  if ("value" in f) {
    Object.assign(rates, f.value.rates);
    stale ||= f.stale;
    if (f.warning) warnings.push(f.warning);
  } else for (const c of FX_WANTED) unavailable[c] = `no usable exchange rate right now: ${f.error}`;

  if ("value" in i) {
    rates.INR = i.value.price;
    stale ||= i.stale;
    if (i.warning) warnings.push(`INR: ${i.warning}`);
  } else unavailable.INR = `no usable USDT/INR price from Binance P2P right now: ${i.error}`;

  // Nothing at all to price with: the old all-or-nothing answer.
  if (Object.keys(rates).length === 0)
    return NextResponse.json(
      { error: "no usable exchange rate right now", detail: Object.values(unavailable).join(" | ") },
      { status: 503 },
    );

  return NextResponse.json({
    rates,
    source: "value" in f ? f.value.source : SOURCE_URL,
    upstreamAt: "value" in f ? f.value.upstreamAt : null,
    fetchedAt: "value" in f ? f.value.fetchedAt : Date.now(),
    base: "USD",
    stale,
    ...(warnings.length ? { warning: warnings.join(" | ") } : {}),
    ...(Object.keys(unavailable).length ? { unavailable } : {}),
    inr:
      "value" in i
        ? {
            method:
              "Binance P2P USDT/INR, SELL side (what a merchant gets for USDT): median of the best 10 usable ads (min trade <= Rs 5,000, Rs 5,000 available, advertiser completes >= 90%, Binance merchants only when 5 qualify). BUY side shown for information.",
            price: i.value.price,
            fetchedAt: i.value.fetchedAt,
            stale: i.stale,
            // "sell": what a merchant gets for USDT, the price.
            // "buy": what a visitor pays for USDT, information only.
            sell: i.value.reference.sell,
            buy: i.value.reference.buy,
            gap: i.value.reference.gap,
          }
        : { method: "Binance P2P USDT/INR", error: i.error },
  });
}
