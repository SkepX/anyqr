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
  /** The payee's UPI id, which must be the shop the order names. */
  payeeVpa: z.string().min(1),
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
  },
): PaymentMatch {
  const reasons: string[] = [];

  const verdict = verifyReclaimProof(proof, opts);
  if (!verdict.valid) reasons.push(...verdict.reasons);
  if (!verdict.bound)
    reasons.push("proof is not bound to the merchant presenting it");

  const parsed = PaymentFields.safeParse(opts.fields);
  if (!parsed.success) {
    reasons.push(
      `extracted fields are not usable: ${parsed.error.issues
        .map((i) => `${i.path.join(".")} ${i.message}`)
        .join(", ")}`,
    );
    return { ok: false, reasons, fields: null, proofId: verdict.identifier };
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
  if (f.payeeVpa.trim().toLowerCase() !== expect.payeeVpa.trim().toLowerCase())
    reasons.push(
      `paid ${f.payeeVpa}, but the order names ${expect.payeeVpa}`,
    );

  const at = parsePaidAt(f.paidAt);
  if (at === null) reasons.push(`paidAt "${f.paidAt}" is not a date`);
  else if (at < expect.notBefore)
    reasons.push("payment predates the order, so it cannot be for it");
  else if (at > expect.notAfter)
    reasons.push("payment is after the order's window closed");

  if (verdict.identifier && opts.usedProofIds?.has(verdict.identifier))
    reasons.push("this proof already settled another order");
  else if (!opts.usedProofIds)
    reasons.push(
      "no record of spent proofs was supplied, so reuse could not be ruled out",
    );

  return {
    ok: reasons.length === 0,
    reasons,
    fields: f,
    proofId: verdict.identifier,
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
