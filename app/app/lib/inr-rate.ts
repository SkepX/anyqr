/**
 * The rupee price of a digital dollar, read from Binance P2P USDT/INR.
 *
 * WHY NOT THE INTERNATIONAL FX RATE. An INR order is settled by a merchant
 * in India who pays the shop in rupees and is paid in a dollar stablecoin,
 * which they turn back into rupees. In India that happens peer to peer, and
 * USDT/INR there trades at a premium to the interbank USD/INR rate (several
 * percent, and it moves). Pricing INR orders off interbank FX hands the
 * merchant that premium as a hidden second spread and overcharges the buyer
 * by the same amount. The price that matters is the one a merchant can
 * actually trade at.
 *
 * THE SELL SIDE IS THE PRICE. What an INR order has to cover is what the
 * merchant gets back: they are paid in USDM and turn it into rupees by
 * SELLING a dollar stablecoin peer to peer. So the rate is the "sell USDT"
 * side of the market, the rupees per dollar a merchant actually receives,
 * not a midpoint with the "buy USDT" side, which is what someone pays to
 * come in and is not a trade the merchant makes. The buy side is still read
 * and reported, so the gap between the two stays visible, but it never sets
 * the price and its failure never stops one.
 *
 * Each ad is a standing offer from one advertiser with its own minimum,
 * maximum and conditions, and the very top of the sell side is often
 * carried there by large minimums or advertisers who rarely complete. So
 * only ads a normal anyqr order could use count, and the price is the
 * median of the best ten. Fewer than five usable ads is not a price.
 *
 * Self-contained on purpose (no imports), so the arithmetic can be tested
 * on its own and the route stays the only place that touches the network.
 */

export const P2P_URL = "https://p2p.binance.com/bapi/c2c/v2/friendly/c2c/adv/search";

/**
 * The side of the market, as the PERSON VISITING Binance sees it. Binance's
 * request field is named for the visitor, and each ad it returns is named
 * for the advertiser, which is the opposite: asking for "BUY" (I want to
 * buy USDT) returns ads whose `tradeType` is "SELL". Checked against the
 * live response (12 Dec 2026), and checked again on every parse.
 */
export type P2PSide = "BUY" | "SELL";

/**
 * Ads per page. Binance's site asks for 10 or 20, and answers 50. Usable
 * "sell USDT" ads are sparse (5 in the first 40 on 12 Dec 2026), so two
 * pages of 50 leave room above MIN_ADS.
 */
export const P2P_ROWS = 50;

/** The request body for one page of one side. */
export function p2pRequest(side: P2PSide, page: number) {
  return { asset: "USDT", fiat: "INR", tradeType: side, page, rows: P2P_ROWS, payTypes: [], publisherType: null };
}

/** One ad, reduced to what the price depends on. */
export interface P2PAd {
  /** Rupees per USDT. */
  price: number;
  /** Smallest and largest single trade, in rupees. */
  minInr: number;
  maxInr: number;
  /** USDT still available on the ad. */
  tradableUsdt: number;
  /** Binance marks professional advertisers `userType: "merchant"`. */
  merchant: boolean;
  /** Share of last month's orders the advertiser completed, 0..1; null if not given. */
  finishRate: number | null;
}

/** A trade this large must fit the ad: a generous anyqr order. */
export const ORDER_INR = 5_000;
/** Only the best this many usable ads set the side's price. */
export const TOP_ADS = 10;
/** Fewer usable ads than this on a side is not a market. */
export const MIN_ADS = 5;
/** An advertiser who completes less than this is not a price anyone can count on. */
export const MIN_FINISH_RATE = 0.9;
/** Rupees per dollar outside this band is a bug or a bad feed, never a price. */
export const SANE_INR: readonly [number, number] = [70, 130];

const num = (v: unknown): number => (typeof v === "string" || typeof v === "number" ? Number(v) : NaN);

/**
 * One page of ads, in Binance's order (best price first for the visitor).
 *
 * Throws on anything that is not a successful USDT/INR answer for the side
 * asked, so a changed API reads as an error rather than as a price.
 */
export function parseP2P(body: unknown, side: P2PSide): P2PAd[] {
  const b = body as { code?: unknown; success?: unknown; message?: unknown; msg?: unknown; data?: unknown };
  if (b?.code !== "000000" || b?.success !== true)
    throw new Error(`Binance P2P ${side}: ${String(b?.message ?? b?.msg ?? b?.code ?? "unexpected response")}`);
  if (!Array.isArray(b.data)) throw new Error(`Binance P2P ${side}: no ads list`);
  const advertiserSide = side === "BUY" ? "SELL" : "BUY";
  return b.data.map((row: { adv?: Record<string, unknown>; advertiser?: Record<string, unknown> }) => {
    const a = row?.adv ?? {};
    const u = row?.advertiser ?? {};
    if (a.asset !== "USDT" || a.fiatUnit !== "INR")
      throw new Error(`Binance P2P ${side}: an ad for ${String(a.asset)}/${String(a.fiatUnit)}, not USDT/INR`);
    if (a.tradeType !== advertiserSide)
      throw new Error(`Binance P2P ${side}: an ad whose tradeType is ${String(a.tradeType)}, expected ${advertiserSide}`);
    const finish = num(u.monthFinishRate);
    return {
      price: num(a.price),
      minInr: num(a.minSingleTransAmount),
      maxInr: num(a.maxSingleTransAmount),
      tradableUsdt: num(a.tradableQuantity),
      merchant: u.userType === "merchant",
      finishRate: Number.isFinite(finish) ? finish : null,
    };
  });
}

export interface SidePrice {
  /** Median of the best usable ads, rupees per USDT; null when the side is not a market. */
  median: number | null;
  /** Ads that passed the filters, before taking the best ten. */
  usable: number;
  /** The prices the median was taken over, best first. */
  prices: number[];
  /** Whether only Binance-marked merchants were used. */
  merchantsOnly: boolean;
  error?: string;
}

/** Can a normal anyqr order use this ad, and is the advertiser reliable? */
function usable(ad: P2PAd): boolean {
  return (
    Number.isFinite(ad.price) &&
    ad.price >= SANE_INR[0] &&
    ad.price <= SANE_INR[1] &&
    ad.minInr <= ORDER_INR &&
    ad.tradableUsdt * ad.price >= ORDER_INR &&
    (ad.finishRate === null || ad.finishRate >= MIN_FINISH_RATE)
  );
}

function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length / 2;
  return s.length % 2 ? s[Math.floor(m)] : (s[m - 1] + s[m]) / 2;
}

/**
 * One side's price: the median of the best TOP_ADS usable ads.
 *
 * `ads` must be in Binance's order, best first. Binance-marked merchants
 * are preferred when there are at least MIN_ADS of them, since they trade
 * at scale and carry fewer one-off conditions; otherwise every usable ad
 * counts. The median, not the mean, so one odd ad near the top cannot move
 * the price.
 */
export function sidePrice(ads: readonly P2PAd[]): SidePrice {
  const all = ads.filter(usable);
  const merchants = all.filter((a) => a.merchant);
  const merchantsOnly = merchants.length >= MIN_ADS;
  const pool = merchantsOnly ? merchants : all;
  const prices = pool.slice(0, TOP_ADS).map((a) => a.price);
  if (prices.length < MIN_ADS)
    return { median: null, usable: all.length, prices, merchantsOnly, error: `${prices.length} usable ad(s), ${MIN_ADS} needed` };
  return { median: median(prices), usable: all.length, prices, merchantsOnly };
}

export interface P2PReference {
  /** Rupees per USD (USDT taken at par): the sell side's median, or null. */
  price: number | null;
  /** What a merchant gets for USDT: the price. */
  sell: SidePrice;
  /** What a visitor pays for USDT: information only. */
  buy: SidePrice;
  /** sell median minus buy median, when both exist; information only. */
  gap: number | null;
  error?: string;
}

/**
 * The INR price: the sell side's median, bounded.
 *
 * The buy side rides along for the record. A buy side that failed or had
 * too few ads leaves `gap` null and nothing else changes.
 */
export function p2pReference(sell: SidePrice, buy: SidePrice): P2PReference {
  const gap = sell.median !== null && buy.median !== null ? sell.median - buy.median : null;
  if (sell.median === null)
    return { price: null, sell, buy, gap, error: `sell side: ${sell.error ?? "no price"}` };
  if (sell.median < SANE_INR[0] || sell.median > SANE_INR[1])
    return { price: null, sell, buy, gap, error: `sell median ${sell.median.toFixed(2)} outside ${SANE_INR[0]}-${SANE_INR[1]}` };
  return { price: sell.median, sell, buy, gap };
}

/** The last good INR price, and when it was read. */
export interface InrHeld {
  price: number;
  reference: P2PReference;
  fetchedAt: number;
}

/** Past this, a held price is refused rather than served. */
export const INR_MAX_SERVE_AGE_MS = 60 * 60_000;

export type InrServed = { held: InrHeld; stale: boolean; warning?: string } | { error: string };

/**
 * What to serve after a read: SERVED STALE, NEVER GUESSED.
 *
 * A read with a sell-side price replaces what is held. A read without one
 * (the sell side failed, had too few ads, or fell outside the bounds; or
 * the read itself threw) serves the last good price, marked stale, while
 * it is under an hour old, and nothing after that. Never the international
 * rate: that is a different price.
 */
export function afterRead(
  held: InrHeld | null,
  got: P2PReference | Error,
  now: number,
): { held: InrHeld | null; served: InrServed } {
  if (!(got instanceof Error) && got.price !== null) {
    const fresh = { price: got.price, reference: got, fetchedAt: now };
    return { held: fresh, served: { held: fresh, stale: false } };
  }
  const why = got instanceof Error ? got.message : (got.error ?? "no price");
  if (held && now - held.fetchedAt < INR_MAX_SERVE_AGE_MS)
    return { held, served: { held, stale: true, warning: why } };
  return { held, served: { error: why } };
}
