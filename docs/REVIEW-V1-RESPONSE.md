# Response to the review-v1 findings

Two independent reviews of tag `review-v1` (commit `e6ade950`; the reports cite it as `3415b4e5`, its hash before the history was rewritten on 16 December 2026), both dated 9 December 2026:

- **Part 1**: "AnyQR escrow contracts", the Medium findings M-1 to M-3. Its Critical and High findings were reported separately.
- **Security Review Report**: findings F-01 to F-14.

This round fixes the **Critical (F-01) and High (F-02)** findings only. The Medium, Low and informational findings are recorded below and left for a later round.

> **Deployed on 12 December 2026**, on Preprod first and then on mainnet (see "Deployed" at the end). The escrow at `29c70ce0…` held no orders when the site moved off it.

## What was checked first

- **The tagged source is the live code.** Built with Aiken v1.1.23 (the version `aiken.toml` pins), the compiled code is byte-for-byte the committed `escrow/plutus.json`. With the published parameters, `scripts/verify-escrow-hash.mjs` gives the live hash `29c70ce09dfad9ac82641a3c0a0736c2408eeaa52b0b38be1aa18c38`. The report's PoCs ran on v1.1.21. Rerun on the v1.1.23 build, the twelve rerun here are all accepted by the validator.
- **Exposure on 12 December 2026.** The live escrow address holds no UTxOs, so nothing is at risk at this moment. Any order placed on it can be taken:
  - anyone may accept a Placed order, then F-01 lets them mark it paid with a window that has already closed and complete it in the same block;
  - a buyer can claw back an order after the merchant has paid.

  The previous escrow (`1cae83c1…`) holds one Disputed order. Its only exits are a ruling by that escrow's resolvers or the timeout refund to its buyer.

## F-01 (Critical): time is read from the bound the signer cannot move

The ledger guarantees only `lower <= now < upper`, and the builder chooses both bounds. Every check now reads the bound that the signer cannot move in their own favour.

| Check | Before | Now |
|---|---|---|
| Lock: accept deadline still ahead | `accept_deadline > lower` | `accept_deadline > upper` |
| Accept before the deadline | `lower < accept_deadline` | `upper < accept_deadline` |
| MarkPaid's dispute window | `lower + 15m <= d <= lower + 30m` | `upper + 15m <= d <= lower + 30m` |
| Dispute inside its window | `lower <= deadline` | `upper <= deadline` |
| Dispute's resolve clock | `lower + 48h <= r <= lower + 49h` | `upper + 48h <= r <= lower + 49h` |
| Complete, Refund, TimeoutRefund ("has passed") | `lower > deadline` | unchanged, already sound |

Each branch that reads `upper` needs it to be finite, so an open-ended range is refused.

There is no separate cap on the range's width. The two-sided anchors already make a range wider than 15 minutes unusable for MarkPaid, and one wider than an hour unusable for RaiseDispute.

The comment in `opens_honestly` that M-1 called misleading now says what the code does. Neither deadline is capped, and a buyer may cancel a Placed order at any time.

## F-02 (High): one escrow input per transaction

`sole_script_input` counts the transaction's inputs whose payment credential is this script, whatever their stake part, and requires exactly one. It runs before any branch logic, on every branch. This closes both versions of the attack:

- one payout serving two terminal spends;
- one continuing output serving two continuing spends.

No anyqr transaction spends two orders.

Order ids remain buyer-chosen, so two orders can still share an id. Each can now only be spent alone, under its own checks. Deriving ids from a spent output reference would close the class entirely, but it changes the mint redeemer and the id format, and is left for a later round.

## The other findings: not changed in this round

| ID | Severity | Verdict | Note |
|---|---|---|---|
| F-03 | Medium | Confirmed | MarkPaid has no time limit after the complete deadline. |
| M-2 | Medium | Confirmed | MarkPaid does not require a payment address. |
| F-04 | Medium | Confirmed | `fee_bps` has a floor but no ceiling. The app always writes the deployed rate. |
| F-06 / M-3 | Medium | Confirmed | The identity thread is unauthenticated. Nothing in anyqr treats it as authority; identity is verified through CIP-0170 (`AUTH_BEGIN` plus the witnessed key event log). |
| F-05 | Low | Confirmed | Payouts are matched by payment key only. |
| F-07 | Low | Confirmed | The gap between the lock deadlines is unbounded. |
| F-08 | Low | Design | A late ruling may still land before the timeout refund. |
| F-09 | Low | Confirmed | Lock needs no buyer signature. |
| F-10 | Low | Confirmed | Accept identity fields are self-declared. |
| F-11 to F-14 | Info | Agreed | Inert `admin` field, property tests, hash-check tooling, fee truncation. |

The identity contract is unchanged: its hash `12f27fa8…` and address stay as deployed.

## What changes for the people using it

- **Buyers and merchants:** no visible change. The fix changes which bound of a transaction's validity range each check reads. Every flow the app offers works as before.
- **Fees:** unchanged. The same rate (25 bps), fee address and fee rules.
- **The SDK:** the transactions it builds now satisfy the stricter reading, and the live escrow as well.
  - A lock or accept now ends its range before the accept deadline.
  - A mark-paid window is measured from the range's end, 15 to 22 minutes.
  - A dispute's range ends no later than its window, and its 48 hours count from the range's end.
- **Fees per transaction:** the script is 144 bytes larger, about 0.006 ADA more per escrow transaction while the script is attached inline.

## Verification

- **`aiken check`: 180 tests pass (135 before).**
  - **New F-01 and F-02 scenario tests: 45.** Each attack sits beside the honest transaction it imitates, including the boundary cases: ranges ending exactly at a deadline, windows a millisecond short, and open-ended ranges.
  - **Run against the live code:** it accepts 26 of the attacks, and all 12 honest scenarios pass on both builds.
- **19 must-fail tests repaired.** They existed on terminal branches but never reached their check, because the fixture did not burn the order token. Each now burns it and is refused by the rule it is named for (checked from the traces). These include the "has passed" checks F-01 relies on.
- **Emulator,** `ESCROW_BLUEPRINT=<blueprint> npx vitest run escrow-emulator` in `sdk/`. Real transactions on an emulated ledger: built by the SDK or by an attacker with their own keys, evaluated against the compiled script.

  | Build | Result |
  |---|---|
  | Fixed | **21 of 21 pass.** 12 honest paths work, 9 attacks are refused. |
  | Live | The 12 honest paths pass, so the updated SDK works with the deployed escrow. **All 9 attacks land**: the exploits, confirmed on a ledger. |

  - **Honest paths:**
    - confirm from Accepted and from Paid;
    - mark paid, then claim after the window;
    - cancel;
    - refund after the complete deadline;
    - disputes ruled 2-of-3 each way;
    - the 48-hour timeout pushed by a stranger;
    - the SDK's default windows;
    - accepting 40 seconds before the deadline;
    - disputing with a minute of the window left;
    - two same-id orders settling one at a time.
  - **Attacks:**
    - a backdated lock and a backdated accept;
    - a backdated MarkPaid, finite and open-ended;
    - a backdated dispute from Paid and from Accepted;
    - shared payouts by the buyer and by a stranger;
    - continuing merges by the buyer and by the merchant.
- **SDK:** 665 unit tests pass.
- **Preprod:** see "Real chain" below.

## Real chain

The fixed escrow was built with Preprod's own parameters, after checking that those parameters rebuild Preprod's live escrow exactly. It was then exercised at its own address through the updated SDK, without touching either site.

The paths:

1. confirm and release;
2. cancel;
3. refund after the complete deadline;
4. a dispute ruled by two of the three Preprod resolvers;
5. mark paid, then claim after the window;
6. a backdated MarkPaid built the way an attacker would.

Fixed escrow on Preprod: `addr_test1wr4aep6yxqw3yh39ee9a40ls3jlu5cxg60mwxze8r5gyzjqanvmhn` (12 December 2026). **All seven paths passed.**

| Path | Result | Transactions |
|---|---|---|
| Confirm and release | Passed. The merchant received 99,750 and the fee address 250 (0.1 tUSDM order at 25 bps). | confirm `97f15412…` |
| Cancel before acceptance | Passed. | cancel `58d354af…` |
| Refund after the complete deadline | Passed. An early refund was refused first. | refund `64ded04a…` |
| Dispute, 2-of-3 ruling for the merchant | Passed. The resolve clock was set 48.07 h out. | dispute `ba1772d2…`, resolve `55ba456c…` |
| Mark paid, claim after the window | Passed. The window closed 19.7 min after marking; a claim inside it was refused. | mark-paid `a78f41cb…`, complete `d2eb7880…` |
| Backdated MarkPaid, built by hand | Refused by the script ("failed script execution"). The order was then released normally. | — |
| Clean-up of an order a harness retry left behind | Passed. | cancel `b931f893…` |

The first run of the refund path failed in the test harness, not the contract: it tried to accept before the indexer showed the order. It passed once the harness retried.

## The fixed escrow on mainnet

With the mainnet parameters unchanged (fee key `78c9b42e…` at 25 bps, USDM and USDCx, resolvers `7c3bbe0b…`, `5d1babce…`, `55df308b…`, threshold 2):

| | |
|---|---|
| Script hash | `43bcfa82718af47cec3f871d4cb0aecdbaa204780290b759faee5123` |
| Address | `addr1w9pme75zwx90gl8v87r36n9s4mxm4gsy0qpfpd6elth9zgczmnakp` |

## Deployed

On 12 December 2026, after the Preprod soak test of the previous escrow had finished:

1. **Preprod** (anyqr-preprod.vercel.app) moved to escrow `ebdc8744…` (`addr_test1wr4aep6y…`). The site's declared contract is the one its settings build.
   - Two test rounds through the site: completed orders, cancels, 2-of-3 rulings through the propose and co-sign steps, merchant no-show refunds and buyer-silent claims. Every path landed. The second round was stopped by the test machine running out of memory after its last ruling; its transactions are on chain.
   - The contract paths above, against the deployed escrow: 7 of 7 passed. That includes the backdated MarkPaid, refused by the script.
   - All ten countries' pages: 22 of 22 checks.
2. **Mainnet** (anyqr.cash) moved to escrow `43bcfa82…` (`addr1w9pme75…`).
   - Its parameters rebuild the previous escrow `29c70ce0…` exactly with the previous build, and give `43bcfa82…` with this one.
   - `29c70ce0…` held no UTxOs at the switch.
   - Every page and API answered, and all ten countries' pages passed 22 of 22 checks. No mainnet order has run on it yet.

The same deploy priced INR from the sell side of Binance P2P USDT/INR (about ₹103 per USD on 12 December).
