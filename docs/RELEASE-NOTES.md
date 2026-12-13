# Release notes

Mainnet, December 2026. Written against what is in the repository and what
is deployed, because M1 acceptance checks these notes against what actually
shipped.

| | Mainnet | Preprod |
| --- | --- | --- |
| site | https://anyqr.cash | https://anyqr-preprod.vercel.app |
| escrow script hash (also the order-token policy) | `29c70ce09dfad9ac82641a3c0a0736c2408eeaa52b0b38be1aa18c38` | `20d2168be76df49083f728a18e2954a651e7a24ef996947f508bfdc5` |
| escrow address | `addr1wy5uwr8qnhadntyzvsdrczs8xmpyprh2554skw97r2sccwqajpw7v` | `addr_test1wqsdy95tuaklfyyr7u52rr3f2jn9reazfmued9rl2z9lm3gwl9a0j` |
| identity script hash | `12f27fa8961630caddf6b22914d4cfadb62889e4366e946797199ba0` | the same |
| stablecoins | USDM, USDCx | tUSDM, USDCx |
| anyqr's fee | 0.25% | 0.25% |
| resolvers | three, two must sign | three, two must sign |

`/api/footprint` on each site publishes the full declaration, and
`/api/config` the live parameters.

The mainnet escrow was redeployed on 6 December 2026 with three new
resolver keys; nothing else changed. The first one, `1cae83c1…` at
`addr1wyw2aq7pycv79ed80g6fq63rpcq35xvm33kpt0j5td9t9tg3df5p9`, is retired:
the site no longer reads it, and the one order left in it is a timed-out
dispute whose refund anyone may push.

## What changed, and why

### A trade is three transactions, and nothing holds a key for it

`ConfirmAndRelease` pays the merchant inside the buyer's own confirmation.
There is no separate claim step, no dispute window on the happy path, and
no relayer.

That last part is the point. The previous flow needed a fourth transaction
that only a third party could push, so something had to hold ada and submit
it, and that something was our server, falling back to the arbitration key
when no relayer seed was provisioned. Both are gone, and the app loads no
key that can move funds.

`MarkPaid` and `Complete` remain as the merchant's route for a buyer who
goes quiet. `Complete` authorises nobody, so anyone can submit it; in
practice the merchant does, from their own wallet.

### The escrow carries identity, a ceiling and a fee

The datum carries the merchant's AID and their declared per-order ceiling,
both set on `Accept` and immutable after, and the protocol fee rate and
address, fixed when the buyer places the order (the one moment they see
them) and immutable after.

A release pays the merchant their share and the fee address the fee, and
both legs are checked together, because either alone is satisfiable by a
transaction that shorts the other. A ruling takes no fee and pays the
winner in full.

### Disputes: two of three resolvers, or the buyer's money back

The accepted stablecoins and the resolver set are validator parameters,
fixed at deployment, so no order can name its own resolvers or lock a
worthless token. A ruling needs two of the three resolvers' signatures,
and one alone is refused on chain. Every ruling records what it rested on:
the hash of the merchant's verified bank proof, or `no-evidence`. If nobody
rules within 48 hours, the buyer takes the order back in full with no
signature from anyone (`TimeoutRefund`).

A ruling or a timed-out refund pays the winner the order's ADA as well,
less the network fee, out of the order itself: whoever builds it pays
nothing and keeps nothing. Until 6 December 2026 the builder kept that ADA
as change, and a mainnet ruling was proposed that would have paid the
buyer 1.17 ADA and the resolver 1.88 ADA of the order's deposits.

### All ten corridors are live

Each scheme's codes are read by that scheme's own rule (UPI, Pix, QRIS,
VietQR, PromptPay, QR Ph, Yape and Plin, Colombia's Bre-B codes, DeUna and
Argentina's interoperable codes), each checked against published payloads
whose checksums verify. Except on UPI, the shop's whole code travels to
the merchant encrypted, and their desk shows it for their own bank app to
scan, so our reading decides the corridor and what is shown, never where
the money goes. What each reading rests on, and what it does not cover, is
in `docs/CORRIDORS.md`.

Pricing comes from a live FX endpoint, and the quote arithmetic is bigint
and rounds up so the escrow is never short. Merchants publish their own
spreads on chain, and a buyer's price is the cheapest live quote that
covers their order.

### The shop's code is encrypted

ECIES over secp256k1, with a fresh ephemeral key per message, so the same
code encrypts differently each time and orders to one shop cannot be linked
by comparing datums. Only the merchant holding the order can read it, and a
tampered ciphertext fails to decrypt rather than resolving to something they
might pay. A merchant in a new browser gets their key back with one wallet
signature.

### The order book is the chain

Orders, their history, and both parties' payout addresses are derived from
the escrow's UTxO set and the CIP-20 tagged transaction history. The
off-chain store holds two fields, neither a source of truth: the merchant's
"I have paid" signal, which precedes any transaction, and the shop's name.

### Every identity attestation is verifiable from public data

Each buyer and merchant has a KERI identifier whose passcode is derived in
their own browser from a wallet signature. It is created with three
witnesses, so its key event log is public. Every attestation (the identity
record, each rate quote, each reputation stamp) has its digest sealed in
that log before the Cardano transaction quoting the seal is submitted.

Before an identity's first attestation, the app asks anyqr's issuer for an
`AnyqrIdentity` credential about it, and the wallet publishes it in an
`AUTH_BEGIN`, once. So all four CIP-0170 verification steps hold for what
the app writes, and `scripts/verify-identity.mjs` checks them for any
attestation from public data alone. The footprint declares the schema
(`EF9DgPg1uIXFg2IxzGAueJ6vrhmxr3cdJcmN7sLrPS7y`) and the issuer
(`EFc0ZP4iul_JQT2P2hxIvmlf-8msPrpbrUiZgkD741p4`).

### Adoption is measurable

Every transaction carries a CIP-20 message tag whose step is derived from
the redeemer being spent, so a transaction cannot be untagged or claim to
be something it is not. `/api/footprint` publishes the declared
identifiers; `/api/indexer` and `/stats` count against them, excluding the
wallets we declare as our own and showing how many were excluded.

## Scope: what is NOT in this release

Stated plainly, because a release note that only lists wins is not a
release note.

**Disputes are ruled by people, not by the contract.** The response to the
decision panel described the validator verifying a Reclaim payment proof,
so that no person decides. What shipped is two of three resolvers deciding,
with the proof as evidence recorded by its hash. The only bank-alert
provider (HDFC) has not yet completed a live verification. The 48-hour
refund to the buyer is in place either way.

**All three mainnet resolver keys are held by the team.** The threshold
protects against a lost or stolen key, not against the team, until at least
one resolver sits outside it.

**Merchant admission is not enforced.** A desk without a verified proof is
warned on its settings card and can still see and accept orders, on both
networks.

**No corridor needs three live merchants to open.** The response to the
decision panel set that rule; the app does not apply it.

**Identity credentials are issued, not granted.** anyqr's issuer writes the
credential and the AUTH_BEGIN publishes it; the holder does not admit its
own copy over IPEX. The verification steps do not depend on it.

**The merchant's order ceiling is self-declared.** It stops a merchant
accepting more than they intended. It is not a reputation-derived limit,
which needs the validator reading the identity record as a reference input.

**Label 1170 is not registered in CIP-10.** The registration is drafted in
`docs/filings/CIP-10-label-1170.md` and not filed.

**The app does not use a reference script.** Its transactions carry the
escrow inline; only the scripts read `ESCROW_REF_TX`.

## Known limitations in what IS shipped

- A quote is advertising, not a commitment: nothing on chain forces a
  merchant to accept at their published spread, and the price a trade
  settles at is fixed in the datum when the buyer signs.
- Reputation attestations are deduplicated per order per rater, but nothing
  yet verifies the rater was actually the counterparty on that order.
- The off-chain registry's two signals can be lost. The flow still completes
  on chain; only a few seconds of early feedback go.
- Peru's codes change under a new national standard in 2027 and 2028, and
  Ecuador has none yet. See `docs/CORRIDORS.md`.

## Verification

`pnpm test`: 135 validator tests, 660 SDK tests (25 files), and the app
typechecked and built against a freshly built SDK.

The `e2e:*` suites run against live Preprod (`docs/TESTING.md`). Three
checks drive the app itself in a browser, with Preprod's demo wallets:

- `video/recorder/e2e-corridor.mjs ID|PH|CO`: a whole order from a QRIS,
  QR Ph and Colombian code, checking that the QR on the merchant's desk
  decodes to exactly the code the buyer scanned.
- `video/recorder/smoke-corridors.mjs`: a published sample code from each
  country reaches the pay screen naming the right payee, on either site.
- `video/recorder/e2e-authority.mjs`: an identity's first setup publishes
  its AUTH_BEGIN and then its record, and a desk with authority publishes a
  quote, each passing all four CIP-0170 steps in
  `scripts/verify-identity.mjs`.

No mainnet transaction is part of these checks.
