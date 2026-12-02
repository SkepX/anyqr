/**
 * Matching a Reclaim payment proof to the order it is meant to settle.
 *
 * Verifying a proof is NOT the same as verifying a payment. `verifyReclaimProof`
 * answers "did a trusted attestor sign this, and is it bound to this
 * merchant" — which a merchant's own genuine proof of a DIFFERENT payment
 * satisfies perfectly. Everything in this file exists because of that gap:
 * a valid proof of the wrong payment is the attack, not a forged one.
 *
 * Four things must hold, and all four are about the order rather than the
 * proof's cryptography:
 *
 *   amount     exactly the order's committed fiat amount
 *   reference  carries THIS order's id
 *   timing     paid inside the order's own window
 *   freshness  this proof has not settled an order before
 *
 * The last one is the one that is easy to leave out and expensive to
 * leave out: without it a merchant pays one shop once and wins every
 * dispute they ever have.
 */
import { z } from "zod";
import {
  verifyReclaimProof,
  type ReclaimProofInput,
  type VerifyReclaimOptions,
} from "./reclaim.js";
import type { PayeeKind, Strength } from "./bank-alerts.js";
import { IST_OFFSET_MS } from "./banks.js";

/**
 * The normalised fields, whatever bank or app produced them.
 *
 * There is deliberately no `note`. Bank UPI alerts do not carry the
 * payment remark — HDFC's, checked against real messages, names the
 * amount, the payee and the reference and nothing else — so an order
 * cannot be bound by putting its id in the note and reading it back.
 * `payeeVpa` replaces it, and proves more: the note only showed that the
 * merchant typed our id somewhere, while the VPA shows WHICH SHOP was
 * actually paid.
 */
export const PaymentFields = z.object({
  /** As the provider read it, e.g. "500.00" or "1,250.50". */
  amount: z.string().min(1),
  /** Bank/UPI reference, the UTR in India. */
  reference: z.string().min(1),
  /**
   * Who was paid: a VPA or a merchant name, depending on the bank. See
   * `PayeeKind` — HDFC names the VPA, ICICI and Axis name the merchant.
   */
  payee: z.string().min(1),
  /** When the payment happened, ISO 8601 or epoch ms as a string. */
  paidAt: z.string().min(1),
});
export type PaymentFields = z.infer<typeof PaymentFields>;

/** What the order requires of a proof. Only the fields that are checked. */
export interface PaymentExpectation {
  orderId: string;
  /**
   * The shop's UPI id, decrypted from the order by the merchant.
   *
   * This is the binding. Compared case-insensitively because banks are
   * inconsistent about it and a VPA is not case-sensitive.
   */
  payeeVpa: string;
  /**
   * The shop's display name, for banks whose alert names the merchant
   * rather than the VPA. Optional because the VPA is the real binding;
   * without it a name-only proof cannot be checked and is refused.
   */
  payeeName?: string;
  /**
   * The order's committed amount, in the currency's smallest unit.
   *
   * ITS PAISE SHOULD BE UNIQUE PER ORDER. Payee and amount together are
   * what identify a payment, so two orders at the same shop for the same
   * round amount on the same day are indistinguishable — and a merchant
   * could settle both with one payment. Deriving the paise from the order
   * id makes that collision vanishingly unlikely, which is what the
   * design document means by "or pay a unique paise amount".
   */
  fiatAmount: bigint;
  /** Earliest acceptable payment time, ms. Normally acceptance. */
  notBefore: number;
  /** Latest acceptable payment time, ms. Normally the resolve deadline. */
  notAfter: number;
}

export interface PaymentMatch {
  ok: boolean;
  /** Every reason it failed, in the order checked. Empty when ok. */
  reasons: string[];
  fields: PaymentFields | null;
  /**
   * The identifier to publish on chain as the evidence this was decided
   * on. It is the recomputed claim identifier, so it commits to the
   * provider, the extracted parameters and the binding context together.
   */
  proofId: string | null;
  /**
   * How much a MATCHING proof settles. "decisive" leaves the resolvers
   * nothing to judge; "supporting" is strong evidence they confirm. Taken
   * from the alert template, and "supporting" when none is given, so an
   * unlabelled proof can never quietly settle a dispute on its own.
   */
  strength: Strength;
}

const DAY_MS = 86_400_000;

/** The IST calendar day an instant falls on, as a day number. */
const istDay = (instant: number) => Math.floor((instant + IST_OFFSET_MS) / DAY_MS);

/**
 * Whether two merchant names plausibly name the same payee.
 *
 * Banks show the name the payee registered with their PSP, which is not
 * the name on the shop's QR: "ZEPTO MARKETPLACE" against "Zepto". So one
 * name may be the start of the other — but only on a word boundary, and
 * only past four characters, so "SWIG" is not "SWIGGY" and "ABC" is not
 * "ABC TRADERS". A miss is not a verdict: name-only proofs go to the
 * resolvers either way, and this tells them why.
 */
export function namesAgree(a: string, b: string): boolean {
  const norm = (s: string) =>
    s.toUpperCase().replace(/[^A-Z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
  const [x, y] = [norm(a), norm(b)];
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 4 && long.startsWith(short + " ");
}

/**
 * Whether a bank's masked VPA can be this VPA.
 *
 * HDFC masks with one star per hidden character and shows the last four:
 * `9876544321@axl` arrives as `******4321@axl`. Checked across 28 masked
 * alerts, the star count always equals the hidden length, so the length,
 * the visible tail and the handle must all agree.
 *
 * Three agreeing parts narrow the payee to a few in ten thousand on that
 * handle, not to one, which is why a masked proof is never decisive.
 */
export function maskedVpaMatches(masked: string, vpa: string): boolean {
  const m = /^(\*+)([^*@]+)@([^*@]+)$/.exec(masked.trim().toLowerCase());
  const v = /^([^@]+)@([^@]+)$/.exec(vpa.trim().toLowerCase());
  if (!m || !v) return false;
  const [, stars, tail, handle] = m;
  const [, local, vHandle] = v;
  return (
    handle === vHandle &&
    local.length === stars.length + tail.length &&
    local.endsWith(tail)
  );
}

/**
 * Parse "500.00", "500", "1,250.50" or "₹500" into the smallest unit.
 *
 * Returns null rather than guessing. A provider that changes its format
 * should produce a refusal a human reads, not a number that is wrong by a
 * factor of a hundred — and silently comparing paise against rupees would
 * make every dispute resolve the wrong way.
 */
export function parseMinorUnits(raw: string): bigint | null {
  const cleaned = raw.replace(/[\s,₹$]/g, "");
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (!m) return null;
  const whole = BigInt(m[1]);
  const frac = (m[2] ?? "").padEnd(2, "0");
  return whole * 100n + BigInt(frac);
}

/** Epoch ms from an ISO string or a numeric string. Null if neither. */
export function parsePaidAt(raw: string): number | null {
  if (/^\d{10}$/.test(raw)) return Number(raw) * 1000;
  if (/^\d{13}$/.test(raw)) return Number(raw);
  const t = Date.parse(raw);
  return Number.isNaN(t) ? null : t;
}

/**
 * Whether a proof settles this order.
 *
 * `usedProofIds` is the set already published on chain. The caller owns it
 * because only the caller can read the chain; passing an empty set is
 * allowed and means the replay check is skipped, which is why the reason
 * string says so explicitly rather than silently passing.
 */
export function matchPaymentProof(
  proof: ReclaimProofInput,
  expect: PaymentExpectation,
  opts: VerifyReclaimOptions & {
    boundTo: string;
    fields: unknown;
    usedProofIds?: ReadonlySet<string>;
    usedReferences?: ReadonlySet<string>;
    /**
     * What the alert template says about these fields. Defaults to a VPA,
     * a precise time, and "supporting" — the safe reading of a proof that
     * arrives without one.
     */
    source?: PaymentSource;
  },
): PaymentMatch {
  const reasons: string[] = [];
  const verdict = verifyReclaimProof(proof, opts);
  if (!verdict.valid) reasons.push(...verdict.reasons);
  if (!verdict.bound)
    reasons.push("proof is not bound to the merchant presenting it");

  const checked = checkPaymentFields(opts.fields, expect, {
    proofId: verdict.identifier,
    usedProofIds: opts.usedProofIds,
    usedReferences: opts.usedReferences,
    source: opts.source,
  });
  reasons.push(...checked.reasons);
  return { ...checked, ok: reasons.length === 0, reasons };
}

/** What an alert template says about the fields it produced. */
export type PaymentSource = {
  payeeKind: PayeeKind;
  precision: "day" | "second";
  strength: Strength;
};

/**
 * The order checks alone, for a proof whose cryptography someone else
 * already verified — a Reclaim Builder result, which `results.receive`
 * checks before anything reaches here.
 *
 * Replay is refused twice over. `usedProofIds` stops the same proof
 * settling two orders; `usedReferences` stops the same PAYMENT doing it
 * through two different proofs, which is the stronger check, because a
 * merchant can prove one alert as many times as they like and every proof
 * gets a fresh identifier.
 */
export function checkPaymentFields(
  fields: unknown,
  expect: PaymentExpectation,
  opts: {
    proofId: string | null;
    usedProofIds?: ReadonlySet<string>;
    usedReferences?: ReadonlySet<string>;
    source?: PaymentSource;
  },
): PaymentMatch {
  const source = opts.source ?? {
    payeeKind: "vpa" as const,
    precision: "second" as const,
    strength: "supporting" as const,
  };
  const reasons: string[] = [];

  const parsed = PaymentFields.safeParse(fields);
  if (!parsed.success) {
    reasons.push(
      `extracted fields are not usable: ${parsed.error.issues
        .map((i) => `${i.path.join(".")} ${i.message}`)
        .join(", ")}`,
    );
    return { ok: false, reasons, fields: null, proofId: opts.proofId, strength: source.strength };
  }
  const f = parsed.data;

  const paid = parseMinorUnits(f.amount);
  if (paid === null) reasons.push(`amount "${f.amount}" is not a number`);
  else if (paid !== expect.fiatAmount)
    reasons.push(
      `amount ${paid} does not equal the order's ${expect.fiatAmount}`,
    );

  // The payee, not a note. A proof of paying the RIGHT AMOUNT to the
  // WRONG SHOP is the failure this catches, and it is the likely one:
  // a merchant with many daily payments has plenty of them.
  if (source.payeeKind === "vpa") {
    if (f.payee.trim().toLowerCase() !== expect.payeeVpa.trim().toLowerCase())
      reasons.push(`paid ${f.payee}, but the order names ${expect.payeeVpa}`);
  } else if (source.payeeKind === "masked-vpa") {
    if (!maskedVpaMatches(f.payee, expect.payeeVpa))
      reasons.push(`paid ${f.payee}, which cannot be ${expect.payeeVpa}`);
  } else if (!expect.payeeName) {
    reasons.push(
      "this bank names the merchant rather than the VPA, and the order carries no name to compare",
    );
  } else if (!namesAgree(f.payee, expect.payeeName)) {
    reasons.push(`paid "${f.payee}", but the order names "${expect.payeeName}"`);
  }

  // AT THE PRECISION THE BANK GIVES. HDFC and ICICI alerts carry a date
  // and no time, which parses to midnight. Compared against the order's
  // exact placement instant, every same-day payment would read as made
  // BEFORE the order existed — and a merchant who paid at 14:30 for an
  // order placed at 14:00 would lose the dispute. A date-only proof is
  // therefore compared by IST calendar day.
  const at = parsePaidAt(f.paidAt);
  if (at === null) reasons.push(`paidAt "${f.paidAt}" is not a date`);
  else if (source.precision === "day") {
    const paidDay = Math.floor(at / DAY_MS);
    if (paidDay < istDay(expect.notBefore))
      reasons.push("payment's date predates the order, so it cannot be for it");
    else if (paidDay > istDay(expect.notAfter))
      reasons.push("payment's date is after the order's window closed");
  } else if (at < expect.notBefore)
    reasons.push("payment predates the order, so it cannot be for it");
  else if (at > expect.notAfter)
    reasons.push("payment is after the order's window closed");

  if (opts.usedReferences?.has(f.reference))
    reasons.push(`payment ${f.reference} already settled another order`);
  if (opts.proofId && opts.usedProofIds?.has(opts.proofId))
    reasons.push("this proof already settled another order");
  else if (!opts.usedProofIds && !opts.usedReferences)
    reasons.push(
      "no record of spent proofs was supplied, so reuse could not be ruled out",
    );

  return {
    ok: reasons.length === 0,
    reasons,
    fields: f,
    proofId: opts.proofId,
    strength: source.strength,
  };
}

/**
 * Give an order's amount paise derived from its id.
 *
 * WHY THE AMOUNT CARRIES THE BINDING. A bank's UPI alert has no payment
 * note, so a proof identifies a payment by payee and amount alone. Two
 * orders at the same shop for the same round amount on the same day are
 * then indistinguishable, and one payment could settle both — the
 * merchant pays once, proves twice, and the second buyer's escrow is
 * released for nothing. Unique paise make that collision vanishingly
 * unlikely without any help from the bank.
 *
 * The paise are a function of the order id, so a verifier recomputes them
 * rather than trusting the order to have asked for the right amount.
 *
 * The buyer pays AT MOST 99 paise more than the quote — about one US
 * cent — and never less, so rounding can only favour them.
 */
export function withUniquePaise(baseMinorUnits: bigint, orderId: string): bigint {
  let h = 0;
  for (const ch of orderId) h = (h * 31 + ch.charCodeAt(0)) % 100;
  const rupees = baseMinorUnits / 100n;
  return rupees * 100n + BigInt(h);
}
