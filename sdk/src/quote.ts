/**
 * What the user pays, and why.
 *
 * The quote was a constant: `1 / 97.65 * 1.02` tADA per rupee, hardcoded in
 * the pay screen. Two problems. It is one corridor — ten currencies cannot
 * share a number — and it was wrong: the live USD/INR rate at the time of
 * writing was 94.26, so the "fair" leg of the quote was off by about 3.5%
 * against a merchant spread of 2%. A stale rate does not fail loudly, it
 * just quietly overcharges one side.
 *
 * So the rate is an input, fetched and timestamped, and the arithmetic
 * lives here where it can be tested.
 */

/** Basis points, i.e. hundredths of a percent. 200 = 2%. */
export type Bps = number;

export interface QuoteInput {
  /** Fiat amount in the currency's smallest unit — paise, centavos, dong. */
  fiatMinor: bigint;
  /** Smallest units per major unit: 100 for rupees, 1 for dong. */
  minorPerMajor: number;
  /** Units of local currency per USD, as the rate source reports it. */
  localPerUsd: number;
  /** The merchant's spread, their margin for fronting the fiat. */
  merchantSpreadBps: Bps;
  /** anyqr's fee on settled volume. */
  protocolFeeBps: Bps;
}

export interface Quote {
  /** Stablecoin to lock, in 6-decimal units, as the datum stores it. */
  usdcUnits: bigint;
  /** The portion covering the shop's bill, 6dp units. */
  principalUnits: bigint;
  /** The merchant's margin, 6dp units. */
  merchantFeeUnits: bigint;
  /** anyqr's fee, 6dp units. */
  protocolFeeUnits: bigint;
  /** The rate this quote was struck at, for the record. */
  localPerUsd: number;
}

/** The stablecoin's decimal places. USDC, USDM and tUSDM are all 6. */
export const USDC_DECIMALS = 6;
const USDC_SCALE = 1_000_000;

/**
 * Price a payment.
 *
 * Rounding is UP, at each component and on the total. The escrow has to
 * cover the shop's bill and both fees exactly; rounding down leaves the
 * merchant a fraction short, and a merchant who is systematically short by
 * a rounding unit on every order has a reason to stop taking them. The user
 * pays at most a few millionths of a dollar more.
 */
export function quote(input: QuoteInput): Quote {
  const {
    fiatMinor,
    minorPerMajor,
    localPerUsd,
    merchantSpreadBps,
    protocolFeeBps,
  } = input;

  if (fiatMinor <= 0n) throw new Error("fiatMinor must be positive");
  if (!Number.isInteger(minorPerMajor) || minorPerMajor < 1)
    throw new Error(`minorPerMajor must be a positive integer, got ${minorPerMajor}`);
  if (!Number.isFinite(localPerUsd) || localPerUsd <= 0)
    throw new Error(`localPerUsd must be a positive rate, got ${localPerUsd}`);
  for (const [name, bps] of [
    ["merchantSpreadBps", merchantSpreadBps],
    ["protocolFeeBps", protocolFeeBps],
  ] as const) {
    if (!Number.isInteger(bps) || bps < 0 || bps > 10_000)
      throw new Error(`${name} must be an integer 0–10000, got ${bps}`);
  }

  // Principal: the shop's bill, converted at the fair rate.
  //   usdcUnits = fiatMinor / minorPerMajor / localPerUsd * 1e6
  // Done in bigint with a single rounding step, so the scale factor and
  // the rate cannot each contribute their own float error.
  const numerator = fiatMinor * BigInt(USDC_SCALE);
  const denominator = BigInt(minorPerMajor) * BigInt(Math.round(localPerUsd * 1e8));
  const principalUnits = ceilDiv(numerator * 100_000_000n, denominator * 1n);

  // The merchant's spread is a percentage OF THE BILL, which is what a
  // merchant quoting "2%" means.
  const merchantFeeUnits = ceilDiv(
    principalUnits * BigInt(merchantSpreadBps),
    10_000n,
  );

  // What the merchant must end up holding: the shop's bill plus their
  // spread, untouched by anyqr's cut.
  const merchantReceives = principalUnits + merchantFeeUnits;

  // THE PROTOCOL FEE IS GROSSED UP, and it has to be.
  //
  // The validator takes its cut from the TOTAL escrowed — `fee_of(order)`
  // is `usdc_amount * fee_bps / 10_000`, and `usdc_amount` is everything
  // the buyer locked. Charging the buyer a percentage of the PRINCIPAL
  // instead would leave the merchant short by the difference on every
  // order, because the chain would deduct slightly more than the quote
  // collected. Small — about 0.0056% of the bill at 200/25 bps, a quarter
  // of a cent on $50 — but systematic and always in the same direction,
  // and this file already says why that matters: a merchant short by a
  // rounding unit on every order has a reason to stop taking them.
  //
  // Solving `total - total * f = merchantReceives` gives the total the
  // buyer must lock for the merchant to receive exactly what was quoted.
  if (protocolFeeBps >= 10_000)
    throw new Error("protocolFeeBps must be below 10000; 100% leaves nothing to settle");
  const usdcUnits = ceilDiv(
    merchantReceives * 10_000n,
    10_000n - BigInt(protocolFeeBps),
  );
  const protocolFeeUnits = usdcUnits - merchantReceives;

  return {
    usdcUnits,
    principalUnits,
    merchantFeeUnits,
    protocolFeeUnits,
    localPerUsd,
  };
}

/** Integer division rounding away from zero. */
function ceilDiv(a: bigint, b: bigint): bigint {
  if (b <= 0n) throw new Error("divide by non-positive");
  return a % b === 0n ? a / b : a / b + 1n;
}

/** 6dp units as a human decimal string, e.g. 1234567n -> "1.234567". */
export function formatUsdc(units: bigint, decimals = USDC_DECIMALS): string {
  const neg = units < 0n;
  const abs = neg ? -units : units;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const frac = (abs % scale).toString().padStart(decimals, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

/**
 * Smallest units per major unit for the currencies anyqr settles.
 *
 * Not every currency is two decimals — VND and IDR are quoted whole, and
 * treating them as hundredths would misprice an order by a factor of 100.
 */
export const MINOR_PER_MAJOR: Record<string, number> = {
  ARS: 100,
  BRL: 100,
  COP: 100,
  INR: 100,
  PEN: 100,
  PHP: 100,
  THB: 100,
  USD: 100,
  IDR: 1,
  VND: 1,
};

export const minorPerMajor = (currency: string): number => {
  const n = MINOR_PER_MAJOR[currency.toUpperCase()];
  if (!n)
    throw new Error(
      `no minor-unit scale known for ${currency} — add it before quoting that corridor`,
    );
  return n;
};
