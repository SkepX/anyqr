# Merchant admission

Who anyqr admits as a merchant, what we check, and — the part most such
documents leave out — what the check does **not** guarantee.

## This is a policy, not a protocol guarantee

anyqr's order book is the escrow validator's open UTxO set. Merchants read
it directly and self-select; there is no backend deciding who sees what.
That is a deliberate design choice and it is what makes the system
non-custodial and permissionless.

It also means this is true: **a merchant who ignores the anyqr app and
builds an `Accept` transaction themselves can take an order without any
proof at all.** The validator checks the order's state, deadlines and the
ceiling the merchant declares. It does not check who they are.

So everything below describes who anyqr **admits and routes orders to**,
meant to be enforced in the app (see "Where it stands": it is not yet).
It is not a claim about who is physically capable of spending a UTxO. Any wording that implies otherwise — "only merchants with
a verified bank account can take orders" — overstates it, and we do not
use that phrasing.

Enforcing admission on-chain would mean the validator reading each
merchant's identity record as a reference input on every accept. Nothing
in the funded proposal or the decision-panel response commits to that, and
it would cost execution budget on every order to close a gap that the open
order book exists to leave open.

## What we require

A desk may be routed orders when it has:

1. **An anchored CIP-0170 identity** — a KERI AID the desk controls, with
   its corridors and ECIES key published on chain.
2. **At least one verified claim** against that identity, from the list
   below.
3. **A declared per-order ceiling** at or below what its history supports.

(3) is advisory on chain: `max_order_usdc` is the merchant's own
declaration, and the validator only checks that it admits the order being
accepted. The datum says so in as many words. What the ceiling does is cap
a desk's exposure to its own mistake, not to its reputation.

## What each proof actually establishes

A proof is only worth what it proves. Stating that precisely matters more
than the count of proofs a desk holds.

| Claim | Establishes | Does **not** establish |
|---|---|---|
| `payment_account` | the desk controls an account that can move money | nothing about volume or conduct |
| `venue_kyc` | a regulated venue verified who they are | that they have ever traded, or hold a bank account |
| `email` | they control an address | anything about identity or funds |

## The gap, stated plainly

**We do not currently have a working way to prove a bank account.**

The only `payment_account` provider in the catalogue is HDFC Last
Transaction, and it is broken: it matches server-rendered variables from
HDFC's old frames-based netbanking, which the redesigned app never emits.
Confirmed by testing — Reclaim polled to timeout twice with "Interval
ended without receiving proofs". It is community-built, `isVerified:
false`, and still v1.0.0 while the working providers are v2.x.

So today a desk can satisfy requirement (2) only with `venue_kyc` or
`email`. Neither proves the desk can settle fiat. Until a working provider
exists, admission rests on a venue's identity check, not on a bank
account, and we say that rather than implying more.

**What is needed:** a UPI VPA provider rather than a statement scraper.
What this slot has to establish is "controls the account they settle
from", and a VPA proves that directly while disclosing far less than a
balance and a transaction history.

## Where it stands

**Admission is not enforced, on either network.** The desk works out
whether it would be admitted and shows the result on its settings card,
and nothing acts on it: the order board routes by reputation score, and a
desk with no verified proof sees and can accept orders on Preprod and on
Mainnet alike. That is the current decision, so merchants can start before
a bank-account proof exists. Two consequences worth knowing:

- The settings card says so: a desk without a proof is told why it would
  not be admitted, and that it can still take orders. (Until 6 December
  2026 it told Mainnet desks anyqr would not route them orders, which the
  app never did.)
- Everything in "What we require" is therefore the policy anyqr intends to
  apply, not a check anyone passes today.

## Removal

A desk whose fiat payment is reversed after release has its ceiling set to
zero and the case published against its identity. That is an operational
action by anyqr, on the routing layer — it does not and cannot claw back a
settled order, because after release the funds have left the escrow.
