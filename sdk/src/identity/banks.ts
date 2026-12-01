/**
 * Bank profiles: the only per-bank knowledge in the system.
 *
 * Every Indian bank phrases its UPI alert differently, but all of them
 * carry the same four facts, so the difference is confined to the regexes
 * here. Everything downstream — matching a payment to an order, replay
 * prevention, publishing the decision — works on the normalised shape and
 * never learns which bank a proof came from.
 *
 * ADDING A BANK is one entry plus one Reclaim provider built from the
 * same patterns. No code changes anywhere else, and no existing bank can
 * be affected by a new one.
 *
 * WHY NOT ONE PROVIDER THAT GRABS THE WHOLE EMAIL BODY. It would be
 * simpler — all parsing would move here, where we can fix it without
 * touching a dashboard. It also throws away the reason for using Reclaim:
 * the attestor would sign the merchant's entire message rather than four
 * fields, and a dispute would disclose everything in that email to
 * whoever reads the resolution. Selective disclosure is the feature.
 */
import { z } from "zod";

/** How a bank writes dates, since none of them agree. */
export type BankDateFormat = "DD-MM-YY" | "DD-MM-YYYY" | "DD/MM/YYYY";

/**
 * How strongly a bank's alert identifies WHO was paid.
 *
 * Not a detail. HDFC names the payee's VPA, which is the shop's own
 * identifier and the thing an order commits to. Reported samples of
 * ICICI's alert name a MERCHANT INSTEAD ("ZOMATO credited"), and a
 * merchant name is far weaker: many shops share one, and it cannot be
 * compared to the address the buyer encrypted into the order.
 *
 * A bank that proves only the name cannot settle a dispute on its own.
 * Saying so here means a merchant is told at onboarding, rather than a
 * verifier quietly accepting a weaker match than it believes it has.
 */
export type PayeeBinding =
  /** The payee's UPI id. Comparable to the order's own shop address. */
  | "vpa"
  /** Only a display name. Not sufficient alone; needs a second signal. */
  | "name"
  /** Not yet known, because no real alert has been seen. */
  | "unknown";

export interface BankProfile {
  /** Stable id, used in records and never shown to a user. */
  id: string;
  name: string;
  /** The address the alert comes from. Narrows the provider's search. */
  sender: string;
  /**
   * The Reclaim provider built from the patterns below.
   *
   * Null until one exists. A null provider means this bank cannot be used
   * for disputes yet, which `banksReady` reports rather than discovering
   * at the moment a merchant needs to prove something.
   */
  providerId: string | null;
  /**
   * The four extraction patterns, exactly as entered in the Reclaim
   * dashboard. Kept here as the single source of truth so the dashboard
   * and this code cannot drift apart silently: a provider built from a
   * different pattern than the one we document is a provider whose
   * failures nobody can reproduce.
   */
  patterns: {
    amount: string;
    payeeVpa: string;
    paidOn: string;
    reference: string;
  };
  dateFormat: BankDateFormat;
  /** What this bank's alert proves about the payee. See PayeeBinding. */
  payeeBinding: PayeeBinding;
  /** Anything about this bank a reader should know. */
  notes?: string;
}

/**
 * HDFC. Verified against real alerts, not guessed.
 *
 *   Rs.250.00 is debited from your account ending 1234 towards VPA
 *   swiggyupi@axb (Swiggy Ltd) on 15-10-26.
 *
 *   UPI transaction reference no.: 123456789012.
 *
 * NOTE THE ABSENCE. There is no payment note or remark anywhere in the
 * message. The order id cannot travel there, which is why an order is
 * bound by payee VPA and an exact amount instead — see matchPaymentProof.
 */
const HDFC: BankProfile = {
  id: "hdfc",
  name: "HDFC Bank",
  sender: "alerts@hdfcbank.bank.in",
  providerId: null,
  patterns: {
    amount: String.raw`Rs\.([0-9,]+\.[0-9]{2})\s+is debited`,
    payeeVpa: String.raw`towards VPA\s+([A-Za-z0-9.\-_]+@[A-Za-z0-9.\-_]+)`,
    paidOn: String.raw`on\s+(\d{2}-\d{2}-\d{2})\.`,
    reference: String.raw`UPI transaction reference no\.:\s*(\d{12})`,
  },
  dateFormat: "DD-MM-YY",
  payeeBinding: "vpa",
  notes:
    "Verified against real alerts. Carries no payment note, so binding is " +
    "payee VPA plus an exact amount. The body's date has no time; the " +
    "message header does.",
};

/**
 * Banks we have not seen an alert from yet.
 *
 * Listed deliberately rather than left out. A merchant on one of these
 * can be told "your bank is not supported yet" at onboarding, which is a
 * far better moment to find out than during a dispute. Filling one in
 * needs a single real alert to write the patterns against — guessing
 * them produces a provider that fails only when it matters.
 */
const PENDING: readonly BankProfile[] = (
  [
    ["icici", "ICICI Bank", "credit_cards@icicibank.com"],
    ["sbi", "State Bank of India", "donotreply.sbi@alerts.sbi.co.in"],
    ["axis", "Axis Bank", "alerts@axisbank.com"],
    ["kotak", "Kotak Mahindra Bank", "creditcardstatements@kotak.com"],
  ] as const
).map(([id, name, sender]) => ({
  id,
  name,
  sender,
  providerId: null,
  patterns: { amount: "", payeeVpa: "", paidOn: "", reference: "" },
  dateFormat: "DD-MM-YY" as const,
  payeeBinding: "unknown" as const,
  notes:
    "No real alert seen. Published samples for these banks are synthetic, " +
    "inconsistent, and mostly SMS rather than email -- one reported ICICI " +
    "format names a MERCHANT rather than a VPA, which would not bind an " +
    "order at all. Patterns written from those would fail during a dispute " +
    "or, worse, match the wrong field. One real alert settles it.",
}));

export const BANKS: readonly BankProfile[] = [HDFC, ...PENDING];

export const bankById = (id: string): BankProfile | undefined =>
  BANKS.find((b) => b.id === id);

/**
 * Banks a merchant can actually settle a dispute with today.
 *
 * Requires a provider, real patterns, AND a payee binding strong enough
 * to tie a payment to an order. A bank that proves only a merchant name
 * is excluded: accepting it would mean resolving disputes on evidence
 * that a shop with the same name could have produced.
 */
export const banksReady = (): readonly BankProfile[] =>
  BANKS.filter(
    (b) =>
      b.providerId !== null &&
      b.patterns.amount !== "" &&
      b.payeeBinding === "vpa",
  );

/** What a bank's provider hands back, before normalisation. */
export const RawBankFields = z.object({
  amount: z.string().min(1),
  payeeVpa: z.string().min(1),
  paidOn: z.string().min(1),
  reference: z.string().min(1),
});
export type RawBankFields = z.infer<typeof RawBankFields>;

/**
 * A bank's date into epoch ms, UTC midnight.
 *
 * Two-digit years are read as 2000+NN. That is wrong for 1999 and right
 * for every date a UPI payment can have, and the alternative — a sliding
 * window — would silently reinterpret old proofs as the window moved.
 *
 * Returns null rather than a guess. A date this cannot read must stop the
 * proof, because "paid inside the order's window" is one of the four
 * checks and a wrong date passes it for the wrong reason.
 */
export function parseBankDate(
  raw: string,
  format: BankDateFormat,
): number | null {
  const m = /^(\d{2})[-/](\d{2})[-/](\d{2}|\d{4})$/.exec(raw.trim());
  if (!m) return null;
  const [, dd, mm, yy] = m;
  const year = yy.length === 2 ? 2000 + Number(yy) : Number(yy);
  const month = Number(mm);
  const day = Number(dd);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const t = Date.UTC(year, month - 1, day);
  // Date.UTC rolls 31 February into March rather than failing, so check
  // the parts survived the round trip.
  const d = new Date(t);
  if (d.getUTCDate() !== day || d.getUTCMonth() !== month - 1) return null;
  if (format === "DD-MM-YY" && yy.length !== 2) return null;
  return t;
}
