/**
 * UPI debit alert templates for Indian banks, as one modular registry.
 *
 * WHAT A TEMPLATE IS. One bank wording, as one regex with named groups:
 * `amount`, `payee`, `date`, `reference`, and `time` where the bank gives
 * one. A bank may have several — HDFC sends at least two different UPI
 * debit wordings — and they change on their own schedule, so each is
 * versioned and carries the sample it was written against.
 *
 * ADDING ONE needs a real alert. Paste it into `sample`, write `expect`,
 * and the test suite checks the pattern extracts exactly that. Nothing
 * outside this file changes.
 *
 * WHERE THESE CAME FROM. Each template records its provenance honestly:
 *
 *   verified       seen in a real inbox
 *   corroborated   the same wording in two or more independent parsers,
 *                  each written by someone holding that account
 *   single-source  one parser only; may be a reconstruction
 *
 * Samples use synthetic account numbers and references. The structure is
 * real; the values are not anyone's.
 *
 * THE FINDING THAT SHAPES EVERYTHING ELSE. Banks do not all name the payee
 * the same way. HDFC names the payee's VPA — the shop's own identifier,
 * which an order already commits to. ICICI's common template and Axis's
 * name a MERCHANT instead ("BLINKIT credited", "UPI/P2M/…/ZEPTO
 * MARKETPLACE"), and a name is weaker: shops share names, banks truncate
 * them, and a merchant who controls a same-named account could prove a
 * payment to themselves. See `strengthOf`.
 */
import {
  BANKS,
  bankForSender,
  istInstant,
  parseBankDate,
  senderAddress,
  type BankDateFormat,
} from "./banks.js";

export type Provenance = "verified" | "corroborated" | "single-source";
/** How a template names the payee. */
export type TemplatePayee = "vpa" | "name";
/**
 * How one parsed alert names the payee. A "vpa" template reads as
 * "masked-vpa" when the bank hid the VPA: HDFC shows all of a merchant's
 * VPA but masks many others to `******4321@axl` — 28 of 50 debit alerts
 * in the inbox this was checked against. See `maskedVpaMatches`.
 */
export type PayeeKind = TemplatePayee | "masked-vpa";

/**
 * Whether a proof can settle a dispute on its own.
 *
 *   decisive    the payee is a VPA shown in full and the template is not
 *               single-source: a matching proof leaves the resolvers
 *               nothing to judge
 *   supporting  strong evidence, but the resolvers confirm it — the payee
 *               is a name or a masked VPA, or the wording rests on one
 *               source
 */
export type Strength = "decisive" | "supporting";

export interface AlertTemplate {
  /** `<bank>.<kind>.v<n>`, stable once published. */
  id: string;
  bank: string;
  /**
   * The wording, as a regex over NORMALISED text — see
   * `normaliseAlertText`. Named groups: amount, payee, date, reference,
   * and optionally time. `account` may be captured but is never used.
   */
  pattern: RegExp;
  payee: TemplatePayee;
  dateFormat: BankDateFormat;
  /** Whether the alert carries a time, or only a calendar date. */
  precision: "day" | "second";
  provenance: Provenance;
  /** Where the wording was seen. */
  sources: readonly string[];
  /** A real wording with synthetic values. Must match; tested. */
  sample: string;
  /** What `sample` must extract. Tested. */
  expect: {
    amount: string;
    payee: string;
    date: string;
    reference: string;
    time?: string;
  };
}

/**
 * A VPA: handle@psp. Used inside templates, never on its own.
 *
 * Leading stars are allowed, and only leading ones: a masked VPA keeps its
 * last characters. A star anywhere else is not a bank's mask — in a
 * Reclaim proof it is a byte the prover chose to hide — and must not read
 * as a VPA at all.
 */
const VPA = String.raw`\**[A-Za-z0-9._-]+@[A-Za-z0-9._-]+`;

export const ALERT_TEMPLATES: readonly AlertTemplate[] = [
  {
    id: "hdfc.upi-debit.v1",
    bank: "hdfc",
    pattern: new RegExp(
      String.raw`Rs\.?\s?(?<amount>[\d,]+\.\d{2}) is debited from your account ending (?<account>\d{4}) towards VPA (?<payee>${VPA}) \((?<payeeName>[^)]*)\) on (?<date>\d{2}-\d{2}-\d{2})\.\s*UPI transaction reference no\.:\s*(?<reference>\d{12})`,
    ),
    payee: "vpa",
    dateFormat: "DD-MM-YY",
    precision: "day",
    provenance: "verified",
    sources: [
      "a real HDFC inbox, alerts@hdfcbank.bank.in, December 2026",
      "connect2ricky/moneybot-share",
      "medhruv7/Expense-Manager",
    ],
    sample:
      "Dear Customer, Greetings from HDFC Bank! Rs.250.00 is debited from your " +
      "account ending 1234 towards VPA swiggyupi@axb (Swiggy Ltd) on 15-10-26. " +
      "UPI transaction reference no.: 123456789012. If you did not authorize " +
      "this transaction, please report it immediately",
    expect: {
      amount: "250.00",
      payee: "swiggyupi@axb",
      date: "15-10-26",
      reference: "123456789012",
    },
  },
  {
    id: "hdfc.upi-debit.v2",
    bank: "hdfc",
    pattern: new RegExp(
      String.raw`Rs\.?\s?(?<amount>[\d,]+\.\d{2}) has been debited from account \*\*(?<account>\d{4}) to VPA (?<payee>${VPA})\s+(?<payeeName>.+?) on (?<date>\d{2}-\d{2}-\d{2})\.\s*Your UPI transaction reference number is (?<reference>\d{12})`,
    ),
    payee: "vpa",
    dateFormat: "DD-MM-YY",
    precision: "day",
    provenance: "corroborated",
    sources: ["imvikv/expense-tracker", "medhruv7/Expense-Manager (HTML fixture)"],
    sample:
      "Dear Customer, Rs.340.00 has been debited from account **1234 to VPA " +
      "zomato.payu@hdfcbank ZOMATO LIMITED on 20-11-26. Your UPI transaction " +
      "reference number is 123456789012.",
    expect: {
      amount: "340.00",
      payee: "zomato.payu@hdfcbank",
      date: "20-11-26",
      reference: "123456789012",
    },
  },
  {
    id: "icici.upi-debit.v1",
    bank: "icici",
    pattern: new RegExp(
      String.raw`ICICI Bank Acct (?<account>XX\d{3,4}) debited for Rs\.?\s?(?<amount>[\d,]+\.\d{2}) on (?<date>\d{2}-[A-Za-z]{3}-\d{2}); (?<payee>.+?) credited\. UPI:(?<reference>\d{12})`,
    ),
    payee: "name",
    dateFormat: "DD-Mon-YY",
    precision: "day",
    provenance: "corroborated",
    sources: [
      "imvikv/expense-tracker",
      "medhruv7/Expense-Manager",
      "L-Edgar issue #91 (the same wording as an SMS)",
    ],
    sample:
      "Dear Customer, ICICI Bank Acct XX123 debited for Rs 1,180.00 on " +
      "19-Nov-26; BLINKIT credited. UPI:123456789012. Call 18002662 for dispute.",
    expect: {
      amount: "1,180.00",
      payee: "BLINKIT",
      date: "19-Nov-26",
      reference: "123456789012",
    },
  },
  {
    id: "icici.upi-debit.v2",
    bank: "icici",
    pattern: new RegExp(
      String.raw`ICICI Bank Acct (?<account>XX\d{3,4}) is debited with Rs\.?\s?(?<amount>[\d,]+\.\d{2}) on (?<date>\d{2}-[A-Za-z]{3}-\d{2}) and credited to (?<payee>${VPA}) \(UPI Ref no\.? (?<reference>\d{12})\)`,
    ),
    payee: "vpa",
    dateFormat: "DD-Mon-YY",
    precision: "day",
    provenance: "single-source",
    sources: ["garrysnake47/MoneyTracker"],
    sample:
      "Dear Customer, ICICI Bank Acct XX123 is debited with Rs 250.00 on " +
      "28-Aug-26 and credited to zepto.payu@icici (UPI Ref no 123456789012).",
    expect: {
      amount: "250.00",
      payee: "zepto.payu@icici",
      date: "28-Aug-26",
      reference: "123456789012",
    },
  },
  {
    id: "axis.upi-debit.v1",
    bank: "axis",
    // Axis lays this out as a two-column table, so each value sits on the
    // line AFTER its label once the HTML is flattened. Normalisation
    // collapses the newlines, which is why this needs no [\r\n]*.
    pattern: new RegExp(
      String.raw`Amount Debited:\s*INR\s?(?<amount>[\d,]+(?:\.\d{2})?)\s+Account Number:\s*(?<account>XX\d{4})\s+Date & Time:\s*(?<date>\d{2}-\d{2}-\d{2}),\s*(?<time>\d{2}:\d{2}:\d{2})\s*IST\s+Transaction Info:\s*UPI\/P2[MA]\/(?<reference>\d{12})\/(?<payee>[^/]+?)(?=\/|\s+If\b|\s*$)`,
    ),
    payee: "name",
    dateFormat: "DD-MM-YY",
    precision: "second",
    provenance: "corroborated",
    sources: [
      "Rounakchadha/budget-tracker",
      "connect2ricky/moneybot-share",
      "imvikv/expense-tracker",
    ],
    sample:
      "Dear Customer,\n\nAmount Debited:\nINR 299.00\nAccount Number:\nXX1234\n" +
      "Date &amp; Time:\n20-11-26, 13:05:47 IST\nTransaction Info:\n" +
      "UPI/P2M/123456789012/ZEPTO MARKETPLACE\n\nIf this transaction was not " +
      "initiated by you, please call us.",
    expect: {
      amount: "299.00",
      payee: "ZEPTO MARKETPLACE",
      date: "20-11-26",
      time: "13:05:47",
      reference: "123456789012",
    },
  },
  {
    id: "sbi.upi-debit.v1",
    bank: "sbi",
    pattern: new RegExp(
      String.raw`Rs\.?\s?(?<amount>[\d,]+\.\d{2}) debited from A\/c (?<account>XX\d{4}) on (?<date>\d{2}-\d{2}-\d{2}) to (?:M\/s\s+)?(?<payee>.+?) via UPI Ref\.? (?<reference>\d{12})`,
    ),
    payee: "name",
    dateFormat: "DD-MM-YY",
    precision: "day",
    provenance: "single-source",
    sources: ["garrysnake47/MoneyTracker"],
    sample:
      "Rs.850.00 debited from A/c XX1234 on 28-08-26 to M/s DMART via UPI Ref " +
      "123456789012.",
    expect: {
      amount: "850.00",
      payee: "DMART",
      date: "28-08-26",
      reference: "123456789012",
    },
  },
];

export const templatesFor = (bank: string): readonly AlertTemplate[] =>
  ALERT_TEMPLATES.filter((t) => t.bank === bank);

export const strengthOf = (t: AlertTemplate): Strength =>
  t.payee === "vpa" && t.provenance !== "single-source" ? "decisive" : "supporting";

/** The best a bank's alerts can do, across all its known templates. */
export function bankReadiness(bank: string): Strength | "unsupported" {
  const ts = templatesFor(bank);
  if (ts.length === 0) return "unsupported";
  return ts.some((t) => strengthOf(t) === "decisive") ? "decisive" : "supporting";
}

/**
 * Banks a merchant can prove a payment with today: a provider exists and
 * at least one template is known.
 */
export const banksReady = () =>
  BANKS.filter((b) => b.providerId !== null && bankReadiness(b.id) !== "unsupported");

/**
 * Flatten an alert to one line of plain text.
 *
 * Alerts arrive as HTML, often as tables, so a label and its value can sit
 * on different lines or in different cells. Every template is written
 * against this form, which is what lets one regex survive both the HTML
 * and the plain-text part of the same message.
 *
 * `&amp;` is decoded LAST, so `&amp;lt;` becomes the text `&lt;` rather
 * than being decoded twice into `<`.
 */
export function normaliseAlertText(raw: string): string {
  return raw
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;| /gi, " ")
    .replace(/&#8377;|&#x20b9;/gi, "₹")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

export type ParsedAlert =
  | {
      ok: true;
      bank: string;
      template: string;
      amount: string;
      payee: string;
      payeeKind: PayeeKind;
      reference: string;
      /**
       * Epoch ms. A true instant when `precision` is "second"; UTC
       * midnight of the IST calendar date when it is "day".
       */
      paidAt: number;
      precision: "day" | "second";
      provenance: Provenance;
      strength: Strength;
    }
  | { ok: false; bank: string | null; reason: string };

/**
 * Read one alert: which bank, which template, which fields.
 *
 * The bank comes from the SENDER, never from the body. A body-keyword test
 * — one parser we studied used /hdfc/i — treats any email that merely
 * mentions a bank as that bank's alert.
 *
 * Every failure says why, in words a non-developer can act on, because
 * the person reading it is usually checking a new bank's wording.
 */
export function parseAlert(input: { from: string; body: string }): ParsedAlert {
  const addr = senderAddress(input.from);
  if (!addr)
    return { ok: false, bank: null, reason: "could not read a sender address from the From line" };

  const bank = bankForSender(input.from);
  if (!bank)
    return {
      ok: false,
      bank: null,
      reason: `${addr} is not a known bank alert sender (senders are matched exactly)`,
    };

  const templates = templatesFor(bank.id);
  if (templates.length === 0)
    return { ok: false, bank: bank.id, reason: `no ${bank.name} template exists yet` };

  const text = normaliseAlertText(input.body);
  for (const t of templates) {
    const g = t.pattern.exec(text)?.groups;
    if (!g) continue;

    const day = parseBankDate(g.date, t.dateFormat);
    if (day === null)
      return { ok: false, bank: bank.id, reason: `${t.id} matched, but its date "${g.date}" is unreadable` };

    let paidAt = day;
    if (t.precision === "second") {
      const at = g.time ? istInstant(day, g.time) : null;
      if (at === null)
        return { ok: false, bank: bank.id, reason: `${t.id} matched, but its time "${g.time}" is unreadable` };
      paidAt = at;
    }

    const payee = g.payee.trim();
    const masked = t.payee === "vpa" && payee.startsWith("*");
    return {
      ok: true,
      bank: bank.id,
      template: t.id,
      amount: g.amount,
      payee,
      payeeKind: masked ? "masked-vpa" : t.payee,
      reference: g.reference,
      paidAt,
      precision: t.precision,
      provenance: t.provenance,
      // A masked VPA narrows the payee to a few in ten thousand, not one.
      strength: masked ? "supporting" : strengthOf(t),
    };
  }

  return {
    ok: false,
    bank: bank.id,
    reason:
      `this is from ${bank.name}, but none of its ${templates.length} known ` +
      `templates match — the wording may be new. Send it to a developer.`,
  };
}

