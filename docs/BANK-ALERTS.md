# Bank alerts — what we know, and how to help

When a merchant pays a shop and the buyer disputes it, the merchant proves the
payment with their bank's UPI alert email. anyqr reads that email with a
**template**: one pattern per bank wording. This page is what we know about each
bank, and how to collect the real alerts that make the templates trustworthy.

Templates live in `sdk/src/identity/bank-alerts.ts`. You do not need to edit it.

---

## What we know today

| Bank | Templates | Names the payee as | How sure | Can settle a dispute alone? |
|---|---|---|---|---|
| **HDFC** | 2 | VPA (`swiggyupi@axb`) | v1 **verified** in a real inbox; v2 corroborated | **Yes** |
| **ICICI** | 2 | merchant name (`BLINKIT`), or VPA in a rarer wording | corroborated / single-source | No — resolvers confirm |
| **Axis** | 1 | merchant name (`ZEPTO MARKETPLACE`) | corroborated | No — resolvers confirm |
| **SBI** | 1 | merchant name (`DMART`) | single-source | No — resolvers confirm |
| **Kotak** | 0 | — | nothing found anywhere | Not supported |

**How sure** means:

- **verified** — seen in a real inbox
- **corroborated** — the same wording in two or more independent open-source
  parsers, each written by someone who holds that account
- **single-source** — one parser only; it may be a reconstruction

### The finding that matters most

**Only HDFC names the shop's VPA.** ICICI and Axis name the *merchant*, and a
name is weaker evidence: shops share names, banks truncate them, and someone
with a same-named account could prove a payment to themselves. So:

- **HDFC** proofs can settle a dispute on their own
- **everyone else's** proofs are strong evidence, but two of the three resolvers
  confirm before funds move

This is decided per template, not per bank, so it upgrades automatically when a
better wording turns up.

### Other things the research found

- **Banks are moving to `.bank.in` addresses.** HDFC already sends from
  `alerts@hdfcbank.bank.in`. We accept both old and new addresses for now.
- **One bank, several wordings.** HDFC sends at least two different UPI debit
  emails. A pattern written from one inbox would have silently missed the other.
- **Senders are matched exactly.** One parser we studied accepted
  `alerts@hdfcbank.net.evil.com` as HDFC, because it contains the real address.
- **SMS is not email.** Most published "bank formats" online are SMS. They are
  worded differently, and we only read email.
- **SBI may not email every UPI debit.** It alerts mostly by SMS. Check that a
  merchant on SBI actually receives emails before relying on it.

---

## Rohith: what we need from you

**One real UPI debit alert from each bank.** That is all it takes to move a bank
from "single-source" to "verified", or to add a bank we have nothing for.

The best people to ask are **our merchants** — every one of them makes UPI
payments, and we need to check at onboarding that their bank can produce a
proof anyway. The team works too.

**Priority order:** ICICI, Axis, SBI, Kotak. HDFC is already verified.

### Step 1 — save the alert

1. In Gmail, open a **UPI debit** alert — a payment *out*, not money received.
2. Note the sender address shown next to the bank's name.
3. Create a file in the `.alerts/` folder, e.g. `.alerts/icici-1.txt`.
4. First line: `From: ` followed by the sender, e.g.
   ```
   From: ICICI Bank Alerts <customernotification@icici.bank.in>
   ```
5. Below it, paste the email body exactly as copied. Do not tidy it up.

**Only ever save alerts inside `.alerts/`.** That folder is never uploaded to
GitHub. A real alert contains a real account number and transaction reference.

### Step 2 — check it

```
pnpm alert:check .alerts/icici-1.txt
```

### Step 3 — act on the result

| You see | What it means | What to do |
|---|---|---|
| ✓ Recognised … **verified** | Already fully supported | Nothing |
| ✓ Recognised … corroborated / single-source | It works, and your alert proves it | Tell a developer — it upgrades to **verified** |
| ✗ … not a known bank alert sender | We don't know this address | Check it's the bank's own address, then send the file to a developer |
| ✗ … none of its templates match | The bank is known, the wording is new | Send the file to a developer |
| ✗ … no template exists yet | A bank we have nothing for | Send the file to a developer — exactly what's needed |

Send files privately — never in a public channel.

---

## For developers

**Adding a template:** add an entry to `ALERT_TEMPLATES` with the real wording
in `sample` (replace the account and reference with synthetic values) and the
fields it must produce in `expect`. The test suite checks every template against
its own sample, and checks that no template matches another's wording.

**Upgrading provenance:** when a real alert matches a template, change
`provenance` to `"verified"` and add the date to `sources`. Do not commit the
alert itself.

**Building the Reclaim provider is a separate step.** These patterns run on
clean text after `normaliseAlertText`. A Reclaim provider runs on the raw
response Gmail serves, which is HTML and JSON with its own escaping. Use the
patterns as the specification of what the provider must extract, and build the
provider itself with Reclaim's capture tooling against a real message — then
run its output through `parseAlert` to confirm it agrees.

### Where the research came from

Open-source parsers built against their authors' own inboxes:
[moneybot-share](https://github.com/connect2ricky/moneybot-share) ·
[Expense-Manager](https://github.com/medhruv7/Expense-Manager) ·
[expense-tracker](https://github.com/imvikv/expense-tracker) ·
[budget-tracker](https://github.com/Rounakchadha/budget-tracker) ·
[MoneyTracker](https://github.com/garrysnake47/MoneyTracker) ·
[UPILerify](https://github.com/harshavarma02/UPILerify) ·
[L-Edgar #91](https://github.com/issaczerubbabela/L-Edgar/issues/91) ·
[bank-sms-parser #3](https://github.com/akhilnarang/bank-sms-parser/pull/3)

No bank publishes its alert templates.
