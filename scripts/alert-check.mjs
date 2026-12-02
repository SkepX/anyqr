// Check a real bank alert against anyqr's templates.
//
// For whoever is collecting alerts, not for developers. Save one UPI debit
// alert as a text file — first line `From: <sender address>`, then the
// message body as copied from Gmail — and run:
//
//   pnpm alert:check .alerts/my-hdfc-alert.txt
//
// It says, in plain words, whether anyqr can read it and what to do next.
//
// KEEP ALERTS IN .alerts/ — it is gitignored. A real alert carries a real
// account number and a real transaction reference, and committing one
// publishes both permanently.
import { readFileSync } from "node:fs";
import { bankById, parseAlert, templatesFor } from "@qrpay/sdk";

const file = process.argv[2];
if (!file) {
  console.log(`
  Usage:  pnpm alert:check <file>

  The file's first line is the sender, e.g.
    From: HDFC Bank InstaAlerts <alerts@hdfcbank.bank.in>
  and everything after it is the email body, pasted as-is.

  Save alert files inside .alerts/ so they are never committed.
`);
  process.exit(2);
}

let raw;
try {
  raw = readFileSync(file, "utf8");
} catch {
  console.log(`\n  ✗ Could not open ${file}\n`);
  process.exit(2);
}

const lines = raw.split(/\r?\n/);
const fromLine = lines.find((l) => /^\s*from\s*:/i.test(l));
if (!fromLine) {
  console.log(`
  ✗ No "From:" line found.

  What to do: add the sender as the first line of the file, e.g.
    From: alerts@hdfcbank.bank.in
`);
  process.exit(1);
}
const from = fromLine.replace(/^\s*from\s*:\s*/i, "");
const body = lines.filter((l) => l !== fromLine).join("\n");

const r = parseAlert({ from, body });
const rupees = (s) => `Rs ${s}`;
const day = (ms, precision) => {
  const d = new Date(precision === "day" ? ms : ms + 5.5 * 3_600_000);
  const date = d.toLocaleDateString("en-IN", {
    day: "numeric", month: "short", year: "numeric", timeZone: "UTC",
  });
  if (precision === "day") return `${date}  (date only, no time)`;
  const time = d.toISOString().slice(11, 19);
  return `${date}, ${time} IST`;
};

if (r.ok) {
  const bank = bankById(r.bank);
  const settles =
    r.strength === "decisive"
      ? "decisive — this proof can settle a dispute on its own"
      : "supporting — strong evidence, but the resolvers confirm it";
  const why =
    r.payeeKind === "name"
      ? "this bank names the merchant, not the VPA, and names are shared and truncated"
      : r.payeeKind === "masked-vpa"
        ? "the bank hid all but the last characters of the VPA"
        : r.provenance === "single-source"
        ? "this wording is from one source only, so it is not yet trusted alone"
        : null;

  console.log(`
  ✓ Recognised

    Bank        ${bank?.name ?? r.bank}
    Template    ${r.template}  (${r.provenance})
    Amount      ${rupees(r.amount)}
    Paid to     ${r.payee}  (${{ vpa: "a VPA", "masked-vpa": "a masked VPA", name: "a merchant name" }[r.payeeKind]})
    When        ${day(r.paidAt, r.precision)}
    Reference   ${r.reference}
    Strength    ${settles}${why ? `\n                because ${why}` : ""}
`);
  if (r.provenance !== "verified")
    console.log(
      `  What to do: tell a developer this ${r.template} matched a REAL alert.\n` +
        `  That upgrades it from "${r.provenance}" to "verified".\n`,
    );
  else console.log("  What to do: nothing. This bank and wording are supported.\n");
  process.exit(0);
}

const known = r.bank ? templatesFor(r.bank).length : 0;
console.log(`
  ✗ Not recognised

    Why   ${r.reason}
`);
if (!r.bank)
  console.log(
    "  What to do: check the From line is the bank's own alert address.\n" +
      "  If it is, send this file to a developer so the address can be added.\n",
  );
else if (known === 0)
  console.log(
    "  What to do: send this file to a developer. It is exactly what they\n" +
      "  need to add this bank — one real alert is enough.\n",
  );
else
  console.log(
    "  What to do: send this file to a developer. The bank is known, but\n" +
      "  this wording is new, and it is exactly what they need to support it.\n",
  );
process.exit(1);
