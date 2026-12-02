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
| **HDFC** | 2 | VPA (`swiggyupi@axb`), often masked (`******4321@axl`) | v1 **verified** in a real inbox; v2 corroborated | **Yes** when the VPA is shown in full; masked → resolvers confirm |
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
with a same-named account could prove a payment to themselves.

**And HDFC often masks it.** Across 50 real HDFC debit alerts, 22 showed the
VPA in full and 28 showed `******4321@axl` — one star per hidden character,
last four visible. That narrows the payee to a few in ten thousand on that
handle, not to one shop. So:

- **HDFC with the VPA in full** can settle a dispute on its own
- **HDFC masked, and every other bank** are strong evidence, but two of the
  three resolvers confirm before funds move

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

### The Reclaim provider

**HDFC is live:** provider `a3b4fa2c-7025-49f8-af66-b5b0b74c5085`, version
0.1.1, private to our Reclaim org. Its matchers are copied verbatim into
`sdk/src/identity/alert-providers.ts`, and `alertFromProof` turns a proof into
the same `ParsedAlert` a pasted alert gives.

It reads Gmail's **print view of one message**. The provider proves only raw
text: the sender address, the alert sentence and the UPI reference. The
templates in this file do the reading, so a reworded alert is a template
change, not a new provider.

The merchant's flow: Gmail opens on a search for HDFC debit alerts, they tap
the one for this payment, and the provider's script switches to its print view.

Each matcher blocks a forgery, and `alert-providers.test.ts` attacks all of
them using the attestor's own matching rules:

| Matcher | Blocks |
|---|---|
| response starts `HTTP/1.1 2xx` | old-protocol clients, where hidden bytes are deleted rather than starred — `alerts@hdfcbank.bank.in.evil.com` with `.evil.com` hidden would read as HDFC |
| `1 message` + Gmail's `class="message"` header | an alert and a sender taken from two different emails; email bodies can't produce that class |
| sender read from `&lt;address&gt;`, not the bold display name | a display name set to `alerts@hdfcbank.bank.in` — Reclaim's generated draft read the display name |

The proof says who sent the message. It does not check that this is HDFC:
`alertFromProof` refuses any sender other than an exact HDFC address. HDFC's
domains publish DMARC `p=reject`, so Gmail rejects mail forging them.

**Known limits:**
- Gmail in English only, because the matcher reads "1 message".
- Desktop Gmail only.
- It hasn't yet been run through a live Reclaim verification. That comes with
  the dispute wiring.

**Adding another bank:** capture its alert's print view the same way and
anchor on the same Gmail header. Keep the sender as an extracted value that
`parseAlert` checks.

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
