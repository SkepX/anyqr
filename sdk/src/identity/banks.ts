/**
 * Indian banks, and the exact addresses their UPI alerts come from.
 *
 * Bank-level facts only. The alert TEMPLATES — the regexes — live in
 * bank-alerts.ts, because one bank sends several and they change on their
 * own schedule: HDFC alone sends at least two different UPI debit wordings.
 *
 * Every sender here was seen in a real inbox or in an open-source parser
 * written by someone who holds that account. Where neither exists the
 * list is empty rather than guessed.
 */

export interface BankProfile {
  /** Stable id, used in records and never shown to a user. */
  id: string;
  name: string;
  /**
   * Exact From: addresses, current and legacy, lowercase.
   *
   * Indian banks are moving alerts to the .bank.in domain — HDFC already
   * sends from alerts@hdfcbank.bank.in, and Axis and ICICI appear on
   * axis.bank.in and icici.bank.in in parsers built against current mail —
   * so both domains are listed while the migration runs.
   *
   * MATCHED EXACTLY, NEVER AS A SUBSTRING. One parser we studied matched
   * senders with `includes()`, which accepts alerts@hdfcbank.net.evil.com
   * as HDFC. Two others carry exactly that address as a test fixture.
   */
  senders: readonly string[];
  /**
   * The Reclaim provider for this bank's alerts.
   *
   * Null until one exists. A bank without a provider cannot be used to
   * prove a payment, which `banksReady` reports at onboarding rather than
   * a merchant discovering it during a dispute.
   */
  providerId: string | null;
  notes?: string;
}

export const BANKS: readonly BankProfile[] = [
  {
    id: "hdfc",
    name: "HDFC Bank",
    senders: ["alerts@hdfcbank.bank.in", "alerts@hdfcbank.net"],
    // Gmail print view of one alert; see alert-providers.ts.
    providerId: "a3b4fa2c-7025-49f8-af66-b5b0b74c5085",
    notes:
      "alerts@hdfcbank.bank.in verified in a real inbox. alerts@hdfcbank.net " +
      "is the legacy address, present in several independent parsers. Both " +
      "domains publish DMARC p=reject.",
  },
  {
    id: "icici",
    name: "ICICI Bank",
    senders: [
      "customernotification@icici.bank.in",
      "alert@icici.bank.in",
      "customernotification@icicibank.com",
      "alerts@icicibank.com",
    ],
    providerId: null,
    notes: "Not verified in a real inbox. Addresses from three parsers.",
  },
  {
    id: "axis",
    name: "Axis Bank",
    senders: ["alerts@axis.bank.in", "alerts@axisbank.com"],
    providerId: null,
    notes: "Not verified in a real inbox. Addresses from four parsers.",
  },
  {
    id: "sbi",
    name: "State Bank of India",
    senders: ["alerts@sbi.co.in", "sbiinb@sbi.co.in"],
    providerId: null,
    notes:
      "Single source. SBI mostly alerts UPI by SMS, and may not email every " +
      "UPI debit at all — confirm a merchant actually receives one.",
  },
  {
    id: "kotak",
    name: "Kotak Mahindra Bank",
    senders: [],
    providerId: null,
    notes:
      "No sender and no template found. None of six open-source parsers " +
      "handle Kotak, and its alert policy changed in 2023 and again in 2025. " +
      "Needs one real alert before anything can be written.",
  },
];

export const bankById = (id: string): BankProfile | undefined =>
  BANKS.find((b) => b.id === id);

/**
 * The bare address from a From: header, lowercase, or null.
 *
 * Accepts `HDFC Bank InstaAlerts <alerts@hdfcbank.bank.in>` and a bare
 * address. Anything else — two addresses, no address — is null, so a
 * header crafted to look like two senders cannot match either.
 */
export function senderAddress(from: string): string | null {
  const angled = from.match(/<([^<>\s@]+@[^<>\s@]+)>/g);
  if (angled) {
    if (angled.length !== 1) return null;
    return angled[0].slice(1, -1).toLowerCase();
  }
  const bare = /^\s*([^<>\s@]+@[^<>\s@]+)\s*$/.exec(from);
  return bare ? bare[1].toLowerCase() : null;
}

/** The bank an alert came from, by exact sender address, or null. */
export function bankForSender(from: string): BankProfile | null {
  const addr = senderAddress(from);
  if (!addr) return null;
  return BANKS.find((b) => b.senders.includes(addr)) ?? null;
}

/** How a bank writes dates, since none of them agree. */
export type BankDateFormat = "DD-MM-YY" | "DD-Mon-YY" | "DD-MM-YYYY";

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

/**
 * A bank's date as epoch ms at UTC midnight of that CALENDAR date.
 *
 * The value names a day, not an instant — banks write the date in IST, and
 * a date alone says nothing about the hour. Callers compare it at day
 * precision; see `matchPaymentProof`.
 *
 * Two-digit years are 2000+NN: wrong for 1999, right for every date a UPI
 * payment can carry, and a sliding window would silently reinterpret old
 * proofs as it moved.
 *
 * Returns null rather than a guess. "Paid inside the order's window" is one
 * of the four checks, and a misread date passes it for the wrong reason.
 */
export function parseBankDate(
  raw: string,
  format: BankDateFormat,
): number | null {
  const s = raw.trim();
  let day: number, month: number, year: number;

  if (format === "DD-Mon-YY") {
    const m = /^(\d{2})-([A-Za-z]{3})-(\d{2})$/.exec(s);
    if (!m) return null;
    const mon = MONTHS[m[2].toLowerCase()];
    if (!mon) return null;
    [day, month, year] = [Number(m[1]), mon, 2000 + Number(m[3])];
  } else {
    const m =
      format === "DD-MM-YY"
        ? /^(\d{2})-(\d{2})-(\d{2})$/.exec(s)
        : /^(\d{2})-(\d{2})-(\d{4})$/.exec(s);
    if (!m) return null;
    const y = Number(m[3]);
    [day, month, year] = [Number(m[1]), Number(m[2]), m[3].length === 2 ? 2000 + y : y];
  }

  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const t = Date.UTC(year, month - 1, day);
  // Date.UTC rolls 31 February into March rather than failing.
  const d = new Date(t);
  if (d.getUTCDate() !== day || d.getUTCMonth() !== month - 1) return null;
  return t;
}

/** India Standard Time is UTC+05:30, with no daylight saving. */
export const IST_OFFSET_MS = 5.5 * 3_600_000;

/**
 * An IST wall-clock time on a calendar date, as a true epoch instant.
 *
 * `dayUtcMidnight` is what `parseBankDate` returns. Null for an impossible
 * time rather than a rolled-over one.
 */
export function istInstant(dayUtcMidnight: number, hhmmss: string): number | null {
  const m = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(hhmmss.trim());
  if (!m) return null;
  const [h, min, sec] = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
  if (h > 23 || min > 59 || sec > 59) return null;
  return dayUtcMidnight + ((h * 60 + min) * 60 + sec) * 1000 - IST_OFFSET_MS;
}
