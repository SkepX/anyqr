# Test evidence

What is tested, how, and what the testing found. Written for the M1
evidence bundle.

## The suites

| command | what it covers | count |
| --- | --- | --- |
| `pnpm test:escrow` | the escrow and identity validators: every redeemer, both sides of every deadline, the value-preserving invariant, the fee split, the resolver threshold | 135 |
| `pnpm test:sdk` | CESR, ECIES, each scheme's QR rule against published payloads for all ten countries, pricing, the message tag, adoption arithmetic, order reconstruction, quotes, reputation, the identity draft type, seal ordering, order routing, Reclaim proof verification | 660 |
| `pnpm test:app` | the app typechecked and built against a freshly built SDK | — |
| `pnpm test` | all three, in order | — |
| `pnpm e2e` | **live Preprod**: the happy path, place → accept → set address → confirm and release | 30 |
| `pnpm e2e:dispute` | **live Preprod**: dispute, the freeze, and arbitration | 10 |
| `pnpm e2e:timeout` | **live Preprod**: the merchant's claim after the dispute window (~17 min) | 9 |
| `pnpm e2e:identity` | **live Preprod**: CIP-0170 anchors written and read back | 33 |
| `pnpm e2e:attestations` | **live Preprod**: rate quotes competing, and reputation scored from on-chain attestations | 28 |
| `pnpm e2e:authority` | **live Preprod + a local KERIA agent + the schema server**: a fully conformant attestation — all four verification steps, and revocation | 24 |
| `pnpm e2e:issuer` | **the app + a KERIA agent**: anyqr's issuer grants a desk a credential, and the chain proves a different controller signed it | 14 |
| `pnpm e2e:claims` | **the app running + live Reclaim API**: the proof request and verification routes, including a swapped identifier, a replayed proof, and that the app secret never reaches the client | 13 |
| `pnpm e2e:routing` | **live Preprod + the app running**: the board applies the reputation routing rule, both halves | 15 |
| `pnpm e2e:keri` | **live Preprod + a local KERIA agent**: an attestation whose seal a verifier can actually check, by hand, through the app's own path, and for a rate quote | 37 |
| `scripts/verify-identity.mjs <tx>` | **any network, public data only**: the four CIP-0170 steps for one attestation, with the key event log read from each witness separately | — |
| `video/recorder/e2e-authority.mjs` | **the app in a browser + live Preprod + the production identity stack**: an identity's first setup publishes its AUTH_BEGIN and then its record; a desk with authority publishes a quote; each passes `verify-identity.mjs` | — |
| `video/recorder/e2e-corridor.mjs ID\|PH\|CO` | **the app in a browser + live Preprod**: a whole order from a QRIS, QR Ph or Colombian code; the QR on the merchant's desk decodes to exactly the code the buyer scanned | 12–13 |
| `video/recorder/smoke-corridors.mjs` | **either site, no wallet**: all ten countries selectable, and a published sample code from each reaches the pay screen naming the right payee | 13 |

The `e2e:*` suites spend real Preprod funds and need
`.wallets/{user,merchant,admin}.seed`, so they are deliberately not part of
`pnpm test`. The `video/recorder` checks sign with the demo wallets built
into the Preprod app, so they never run against Mainnet.

## Two testing choices worth stating

**The reference implementation is the oracle for CESR.** Writing a CESR
encoder from the spec and then testing it against one's own reading of the
spec proves nothing — a self-consistent misreading passes every round-trip.
So the codec is asserted equal to signify-ts's own `Matter` and `Diger`
across byte patterns and derivation codes, and it is checked that signify
*also* rejects the primitives our decoder rejects. signify-ts is a
devDependency; nothing shipped imports it.

That oracle immediately caught two wrong assumptions, including that CESR's
pad bits sit at the end of a primitive. They are at the front — the pad byte
is prepended — so the bits land in the second character. Without the
reference implementation the test would have been written around the wrong
model and passed.

**Drift between the validator and the SDK is tested, not reviewed.** A
constructor's position in the Aiken declaration is its on-chain tag, and
`Data.to` followed by `Data.from` with the same *wrong* schema agrees with
itself perfectly — the mismatch only appears as a script failure on chain.
So the tests parse `types.ak` and assert the encoded index of every
redeemer, and the datum's field order, against the declaration found there.
Verified non-vacuous by reordering two constructors in the Aiken source:
three tests failed.

## Bug log

Defects found and fixed during this work. The live suites found the last
four; no amount of unit testing would have.

| # | found by | defect | fix |
| --- | --- | --- | --- |
| 1 | review | The release could only be pushed by a third party holding ada, so the server did it — falling back to the **arbitration key** when no relayer seed was set. The one key the validator checks could be online. | `ConfirmAndRelease` merges the release into the user's confirmation. Relayer and fallback deleted; the app loads no seed. |
| 2 | review | `MarkPaid` accepted a **60-second** dispute window. Since a present user no longer uses that path, a merchant could falsely claim payment and take the escrow a minute later. | Floor raised to 15 minutes, ceiling 24 hours. Four tests pin the boundaries. |
| 3 | review | The merchant's published ECIES key was **64 random bytes**, so nothing could ever be encrypted to a merchant — which is why the shop's address travelled in clear text instead. | Merchants hold a real persisted secp256k1 keypair. |
| 4 | review | `/api/orders/list`, the board every merchant polls, served every shop's **plaintext payment address**. On UPI or Pix that is enough to send money to the shop. | Removed from the endpoint; the merchant holding the order decrypts it from the datum. |
| 5 | review | Identity anchors used `"X" + hex` for both identifier and digest — a deliberate non-code, so not CIP-0170 attestations at all. | Real CESR qb64: a KERI AID at `i`, Blake3-256 under code `E` at `d`. The SDK now refuses to write a non-conformant anchor. |
| 6 | review | The quoted FX rate was a constant `97.65` INR/USD against a live `94.26` — an error larger than the 2% merchant spread. | `/api/rates` serves live FX, cached, and returns 503 rather than quote a stale rate. |
| 7 | unit test | `Math.round(fiatAmt * 100)` treated every currency as two-decimal. **VND and IDR are quoted whole**, so every Vietnamese and Indonesian order would have been mispriced by 100×. | `minorPerMajor` per currency, and it throws for one it has no scale for. A test asserts both the right answer and the wrong one. |
| 8 | unit test | `order:` plus a 64-character order id is 70 bytes, over CIP-20's 64-byte line limit — so the longest ids the schema permits would have produced an unsubmittable transaction. | The order id is a positional line with no prefix. The tag carries a version so the layout can change. |
| 9 | **live e2e** | The protocol fee was paid to an address rebuilt from the datum's key hash, which produces an **enterprise address**. It validated, and the fee did not appear in the holder's wallet. | The fee is paid to the configured address verbatim. A test asserts the output address matches it exactly. |
| 10 | **live e2e** | The same defect in `resolveDispute`, and worse: an **arbitrated refund** landed at an enterprise address the buyer's wallet does not track. Their own money, invisible to them. | `resolveDispute` requires the winner's full address and checks it against the datum. The order book resolves both parties' addresses from who paid their own transaction. |
| 11 | **live e2e** | `/api/orders/list` served every **settled** order as available work, because "not an expired Placed" was true of all of them. | Settled orders excluded from the open board. |
| 13 | **live e2e** | A quote's reference rate was a float (`94.262076`). **Cardano transaction metadata has no float type**, so the transaction failed at build time with an opaque error — every rate publish would have been impossible. | The rate is a scaled integer (`referenceRateMicro`). A test now walks the built metadata and refuses any non-integer number, for every attestation shape rather than only the one that broke. |
| 12 | **live e2e** | `/api/orders/mine` matched only the datum's key hashes, which are empty once an order settles — so a wallet's entire **completed history disappeared**, the exact failure reading the chain was meant to fix. | Matched on the key hashes resolved from each party's own transaction, which survive the UTxO being spent. |

| 14 | **standing up KERIA** | `keri` declares only `lmdb>=1.4.1`, so pip resolves 3.0.0 — which raises "environment is already open in this process" where keri opens the same LMDB twice. Nothing in keripy runs: not the witness, not the agent, not the demo. | Pinned `lmdb==1.4.1` in `scripts/keria-local.sh`, with the reason recorded. Worth reporting upstream. |
| 17 | unit test | `chunkStream` sliced the credential chain at a 64-byte boundary, which splits a multi-byte character. It decodes to a replacement character of three bytes, so the chunk came out **longer** than the limit it was enforcing and the stream stopped reassembling. | Budget in bytes, cut on character boundaries, iterating code points so surrogate pairs survive too. Tests assert both the limit and that no replacement character appears. |
| 16 | **standing up KERIA** | `kli witness start --config-dir` crashes with `Configer.get() got an unexpected keyword argument 'default'`, and `kli incept` cannot be given both a config dir and a file name — so `Hab.inceptCnfg` returns early and the witness never writes the loc-scheme records a receipting agent needs. Witnessed inception hung for 60s waiting on a receipt nobody requested. | `scripts/keria-local.sh` writes the end-role and loc-scheme records through keripy's own API. The witness's OOBI went from 413 bytes to 1609, and inception now receipts in under four seconds. |
| 15 | **standing up KERIA** | Our agent named witnesses by AID and relied on the operator having seeded their OOBIs into KERIA's own config. KERIA answers `400 unknown witness`, and agent and client are configured by different people at different times. | `witnessOobis` on the agent config; it resolves them itself before inceptioning. |
| 18 | **live e2e** (`e2e:dispute`, 6 Dec 2026) | A transaction the node refused was reported as submitted. Lucid's Blockfrost client throws only on Blockfrost's own error shape; Demeter answers a refusal with HTTP 400 and the node's error as JSON, and `submitTx` returned that object as the hash. Found when a two-of-three ruling carrying one resolver's signature "submitted". On Mainnet, whose primary is Demeter, any refused submission read as sent. | `FallbackProvider.submitTx` accepts only a 64-hex hash; anything else is a refusal and Koios is asked in turn (`provider.test.ts`). |
| 19 | **mainnet test by the team** | A ruling or timed-out refund left the order's leftover ADA (the parties' deposits) to whoever built it: a proposed mainnet ruling paid the buyer 1.17 ADA and the resolver 1.88 ADA. The first fix sent change to the winner, and Preprod showed Lucid returns collateral to the change address too, so a failed ruling would have given the builder's collateral coin away. | `completeFor`: the order alone pays; a first pass measures the fee, the second pays the winner the order's ADA less it in one output, and change and collateral stay with the builder. `e2e:dispute` checks both. |

One more product fix came from reading the schema rather than running it:
`ReputationAttestation.outcome` was `settled | refunded | disputed`, which
cannot express the trust model's central rule. "Merchants who steal a trade
lose their entire reputation" needs to know who LOST an arbitration, and
`disputed` only says a trade was escalated — so a merchant who took the
money carried the same mark as one falsely accused. `resolved_against` was
added, and it is the value that triggers the scoring cliff.

**A head start shorter than the latency it was competing with.** The
reputation routing rule gives better-rated desks a delay-based first look
at a new order, measured from `placedAt` — the place transaction's block
time. The first version used 45 seconds a step.

Measured against a live board, an order is first observable **55 seconds**
after its block time: block production, plus the provider indexing the
address. So a silver desk's 45-second delay had already elapsed before
anyone could see the order at all. Gold and silver were identical, and
only the bottom two tiers were really staged. The rule looked like it
worked, and for half the tiers it did nothing.

The step is now 90 seconds, chosen against that measurement rather than
by feel, and `OBSERVABILITY_FLOOR_MS` records the number so the next
person changing it knows what it has to clear. It is deliberately not
larger: this delay is paid by the BUYER waiting for someone to take their
order.

Both halves are now proven live. The ceiling half is checked
differentially, which is the part worth proving: ONE order of 51 units is
offered to a desk whose reputation carries a 200-unit ceiling and refused
to a key hash with no history at all, whose ceiling is 50 — the same
order, on the same board, in the same request cycle, so nothing but
reputation can account for the difference. The head-start half places a
small order and watches it be withheld from a bronze desk at 134 seconds
old and arrive after the 180-second delay passes.

**The live Preprod position, all suites run on 2026-11-19:**

| suite | assertions |
| --- | --- |
| `e2e` | 30 |
| `e2e:dispute` | 10 |
| `e2e:timeout` | 9 |
| `e2e:identity` | 33 (3 unverifiable offline) |
| `e2e:attestations` | 28 |
| `e2e:keri` | 33 |
| `e2e:authority` | 24 |
| `e2e:issuer` | 14 |
| `e2e:routing` | 16 |
| **total** | **197, 0 failed** |

Plus 422 SDK and 53 validator units.

**TWO OF THOSE SUITES HAD NEVER RUN.** `e2e:keri` and `e2e:authority` —
57 assertions covering the whole seal path and all four CIP-0170 steps —
exit early with a message when `KERIA_BRAN` is absent, and `pnpm e2e:all`
does not include them. So the suites that prove the identity claims were
not part of anybody's test run; they passed the moment they were given a
passcode, but nothing had been asking them to. The same shape as the CORS
bug below: a green signal that was not measuring what it appeared to.

**The routing suite encoded a rule the product had stopped following.**
Making the head start demand-sensitive broke two of its checks, correctly:
it asserted a young order is ALWAYS withheld, and a suite polling alone
creates no contention, so no stagger applies. The fix was not to relax the
assertion but to have the suite create contention deliberately — a rival
desk polling on a heartbeat for the whole wait, since presence expires and
a single poll would lapse and release the order early for the wrong
reason. It now checks both halves: contention puts the stagger in force,
and nothing starves once the delay passes.

That fix then broke a third check, the same way twice: the rival heartbeat
staggers EVERY order on the board, and the straddling order — which tests
the ceiling rule, not the head start — is younger, so it was still inside
its own delay. It now runs after the rival stops. Both mistakes were the
same one: letting a condition created for one assertion leak into another.

**THE BROWSER COULD NEVER REACH KERIA, AND EVERY TEST PASSED ANYWAY.**
KERIA's admin API answers a CORS preflight with 401 and no
`Access-Control-Allow-Origin`, because its auth middleware runs before
anything adds CORS headers. signify-ts signs every request and carries the
signature in custom headers, which is exactly what makes a request
non-simple and forces a preflight. So every signed call from a browser was
blocked before it was sent: the page showed "Failed to fetch" and nothing
reached KERIA's logs.

This means merchant identity anchoring, rate quotes and proofs had never
worked for a real merchant — only from node, where CORS does not apply,
which is where every identity suite runs. `e2e:keri` being 19/19 green
said nothing about the path a merchant actually uses. A suite that
exercises the same functions through a different transport is not testing
the product.

`deploy/keria/Caddyfile` already intercepts OPTIONS and answers it, so the
hosted deployment (C10) was always correct; local development had no proxy
at all, which is why this could never be caught locally.
`scripts/keria-cors-proxy.mjs` (`pnpm keria:cors`) now gives local the same
shape. It grants no authority — CORS decides which ORIGIN may send a
request, never who may act, and KERIA still rejects any signature that
does not verify. An early version of that proxy parsed the socket by hand
and turned KERIA's 401 into a 200; it now uses Node's HTTP client, because
a proxy in front of an auth boundary must never soften a status.

VERIFIED IN A REAL BROWSER, for the first time: the demo wallets install,
the board lists live orders, the desk saves, **identity anchors**
(`EB6PUZfA5yQ7lhML13700ocRefhNb9qTtBEH30jvHaau`), and a **rate quote
publishes** and is read back from chain by `/api/quotes` at 200 bps.

A correction to my own earlier reading: `pnpm keria:check` flags this, and
when it did I dismissed it as a false negative after seeing an ordinary
GET carry the header. The check was right. The GET I tested was a simple
request that never preflights, so it proved nothing about the signed calls
the app makes.

**Two UI faults the browser showed immediately.** The merchant page
rendered `QuoteDesk` and `QuoteBoard` one above the other, each with its
own "Your rate" publishing form — and QuoteBoard's was permanently
disabled, telling the merchant they needed an agent-issued identity while
the working form sat directly above it. QuoteBoard is now the board only.
Separately, the demo wallets had silently stopped installing, because
`app/.env.local` was missing `NEXT_PUBLIC_BLOCKFROST_PROJECT_ID` and
`installDemoWallets` logs and returns when it is unset — the whole tester
on-ramp gone with nothing on screen to say so. Every `NEXT_PUBLIC_*` the
app reads is now generated into that file by `pnpm env:local`.

**Blockfrost rate limits are a live constraint, not a hypothetical.** The
browser's own calls returned 429 under concurrent load while suites were
running, surfacing as "Failed to fetch". With desks polling every few
seconds, the free tier will not carry a pilot; size the plan before the
measurement window.

**Two desks reaching for one order.** An order is a single UTxO, so only
one transaction can ever spend it; that part is physics. What was broken
was what the loser saw. A spent-input rejection matches the stale coin set
the app retries for, so the losing desk waited 30 seconds for a rebuild
that could never succeed, watched the row sit there optimistically marked
as theirs, and was handed a raw node error — indistinguishable from the
software being broken.

Now a desk takes a short claim before the wallet even opens
(`lib/order-lock.ts`, `POST /api/orders/claim`), the board stops offering a
claimed order to anyone else, and a lost race is reported as
`OrderTakenError` — "Taken by another desk", no retry, no error card.
Verified live end to end: the merchant sees an order, a rival claims it,
the merchant's board stops offering it, the merchant's own claim is
refused with 409 immediately, and on release it comes back and is
claimable. A desk cannot release another's claim by naming their key.

It is a courtesy, not a lock: the escrow's UTxO set is public and anyone
reading the chain can still send a competing accept, which is correct — a
server able to stop them would be a server deciding who may trade. Across
several instances two desks could both be granted a claim and one still
lose on chain; that path now ends in the same clean message.

**A merchant can dispute from Accepted, not just Paid.** The validator has
always allowed `RaiseDispute` from Accepted or Paid by either party, but
the only control was a small underlined "Escalate" in the Paid section —
which the empty-state text itself says is reached only when a buyer goes
quiet. A merchant who had sent the cash and could not get a confirmation
had no visible recourse. It is now a labelled control on the pay card too,
reading "Something's wrong", and it asks for a second tap before freezing
a trade.

**Proofs are collapsed.** Three providers asking for bank logins, sitting
open in the middle of desk setup, read as required steps. They are a way
to raise your limits later, so they are behind a disclosure that says so.
A provider marked `broken` now shows "Unavailable" instead of a button:
the merchant desk was still offering HDFC a live Prove button that walks
them through a bank login to a failure no retry can fix.

**The board rides out a failed chain read.** Blockfrost fails a scan now
and then — one attempt in three while these tests were hammering it — and
the board surfaced that as an error, which a merchant polling every few
seconds experiences as orders appearing and vanishing. It now serves the
last good board for up to two minutes and says it is doing so, then
surfaces the error rather than freeze silently.

**`ADMIN_ADDRESS` lives in `.env` now.** It was being supplied by the
shell, so a restart without it had the board answer every poll with
`{"error":"missing env: ADMIN_ADDRESS"}`. That cost a false alarm here: a
probe reading `orders` with a default of `[]` reported a healthy board as
empty, and the missing order looked like a routing regression. Probes
should fail on an `error` field rather than default around it.

**The head start is now demand-sensitive, and that was a correction to a
real cost.** Staggering only buys anything when desks are competing for
the same order; with nobody else watching it delays the BUYER, who is
standing at a shop counter, and buys fairness over an empty room. Measured
on a live run, a bronze desk waited **196 seconds** to see an order no
other desk was contesting. The board now counts desks that have polled
recently (`lib/presence.ts`) and collapses the delay to zero when there
are none: the same scenario then showed the order in **19 seconds**, which
is chain indexing alone. The empty-board message changed with it, since
telling a lone merchant that orders "go to desks with more settled trades
first" is false when nothing is being held back from them.

That presence map is in memory, so it resets on deploy and does not span
instances. Under-counting contention fails toward showing orders sooner,
which is the safe direction — the worst case is the staggering that would
have happened anyway.

Three things about getting there are worth keeping. The first version
placed orders with a 20-minute accept window and then waited out the head
start; the orders expired mid-run, correctly dropped off the board, and
the suite reported a routing failure when the board was right. Windows
are hours now. The second is that the suite also asserts the rule as an
invariant over every unclaimed order on the board — shown iff within the
ceiling and older than the head start — rather than only checking the
orders it staged, so it fails on any disagreement rather than only the
ones it thought to construct.

The third was the actual cause of a confusing failure: the app had been
running under `next dev` since before `HEAD_START_MS` changed from 45 to
90 seconds, and **`pnpm sdk:sync` updates the vendored `dist` on disk but
a running dev server keeps the old module in memory.** Two orders aged 118
and 174 seconds were being offered to a desk with a 180-second delay —
exactly what a 90-second delay, the old 45-second step, produces. The
constant on disk was right, the constant being executed was not. Restart
the dev server after `sdk:sync`; a stale vendored module fails in a way
that looks like a logic bug in whatever you changed last.

**Attestations sealed over records that were never published.** The worst
bug found so far, and the one that says most about how to test this.

Every publisher — `anchorIdentity`, `publishQuote`, `publishReputation` —
took a sequence NUMBER from its caller and then built the record itself,
stamping `Date.now()` and reading the wallet's key hash. The envelope's
`d` is a digest over that record. So the caller had to seal a digest of a
record that did not exist yet, and the record finally written hashed to
something else. Every attestation the app produced was sealed over bytes
nobody published.

Nothing on the happy path showed it. The transaction built, submitted,
parsed and read back correctly; `digestValid` was true, because that
recomputes the digest over the record on chain and the envelope agreed
with it. Only step 3 — does the controller's key event log hold THIS
digest — would have failed, and only against a real KEL.

`e2e:keri` was green throughout, because it built the record by hand and
called `identityMetadata` directly. It was testing a path the app does
not use. **A live test that exercises its own path proves the SDK can be
driven correctly, not that anything drives it correctly.** The suite now
runs the app's own path (`anchorIdentity().prepare`) and asserts that the
digest published is the digest sealed, against the KEL and against the
witness.

The fix makes the ordering unavailable to get wrong: the publishers take
a `Sealer` callback instead of a sequence, so each one builds its record,
digests it, seals THAT digest, and quotes the sequence it came back with.
`seal-ordering.test.ts` drives all three through a stand-in Lucid and
pins the invariant; reintroducing the bug in one publisher was checked to
fail it.

A second gap fell out of the same work: `parseQuoteMetadata` and
`parseReputationMetadata` dropped the envelope's `d` and `s`, so a reader
could check a quote or a rating for integrity but never for authority —
they had the digest and the AID and nothing saying which key event to
look in. Both now carry `digest` and `sequence`, as the identity parser
always did.

**A draft identity type that had stopped checking anything.** The anchor
path took `Omit<Identity, "aid" | "createdAt">`. `Identity` is a
discriminated union of a merchant and a buyer, and `Omit` over a union
collapses it to the keys its members share — so `role` stopped being a
discriminant and every role-specific field became optional. A merchant
draft with no corridors and no ECIES public key typechecked, and the app
would have offered to anchor it: an on-chain identity claiming to be a
merchant that no buyer can pay, and no buyer can encrypt a QR to. Nothing
catches this at runtime, because zod never sees the draft — the anchor
path builds metadata from whatever it was handed.

The first fix did not work either, and compiled silently: a conditional
type distributes only over a *naked type parameter*, so
`Identity extends unknown ? Omit<Identity, K> : never` evaluates straight
back to the collapsed `Omit`. It reads as a fix and changes nothing. Only
the negative test showed the difference. The type now goes through a
generic (`DistributiveOmit`) and lives in the SDK beside the schema it
guards, with five type assertions in `identity.test.ts` — three of them
`@ts-expect-error`, which `pnpm -C sdk typecheck` enforces in both
directions, since an *unused* `@ts-expect-error` is itself an error.

Two further fixes were to the test harness rather than the product, and are
recorded because they are easy to reintroduce: `waitForStatus` cannot
observe a transition that does not change the status (`SetPaymentAddr` is
Accepted → Accepted), so `waitForOrder` was added; and a fixed `sleep`
after submitting is not a substitute for polling an index.

## Verifying a Reclaim proof

A Reclaim proof is not a zero-knowledge object we check ourselves: it is a
claim SIGNED by an attestor who watched a TLS session. Verifying it means
recomputing exactly what the attestor signed and recovering who signed it.
Until this landed the record had a place for claim hashes and the anchor
carried them, but nothing verified anything — a merchant could have
anchored a hash they invented.

**The canonicalisation is not ours to choose**, so it was taken from the
published `@reclaimprotocol/js-sdk` (read at 5.8.3) rather than inferred:

```
identifier = keccak256(`${provider}\n${parameters}\n${context}`)
signData   = [identifier, owner.toLowerCase(), timestampS, epoch].join("\n")
```

with a non-empty `context` re-serialised as canonical JSON first, and the
signature an EIP-191 personal-sign over `signData`.

A verifier can be self-consistently wrong, and a test that signs with our
canonicalisation then checks it with our canonicalisation passes however
wrong both are. So `reclaim.test.ts` holds **known answers produced by
their code and by ethers** — four identifiers, one signData string and one
real signature — and we have to agree with them or we reject every real
proof. Cross-validation ran clean on all six comparisons, including two
contexts differing only in key order hashing identically, and non-ASCII
with nested numbers.

Two deliberate differences, both tightening:

1. `signData` recomputes the identifier from the claim info, so the
   signature says nothing about the `identifier` FIELD carried beside it.
   Reclaim's own `assertVerifiedProof` never compares the two. We do,
   because the stated identifier is exactly what gets anchored — accepting
   a proof whose stated hash differs from the signed one would put a hash
   on chain that no attestor ever saw.
2. We never trust `proof.witnesses`. The proof comes from the party who
   benefits from it, so its own list of who vouched is a claim, not
   evidence. Trust comes only from `RECLAIM_ATTESTORS`, and an empty set
   verifies nothing rather than everything — the route returns 503 rather
   than reporting success, which `e2e:claims` asserts.

Binding matters as much as the signature. A proof is a bearer object, so
without it one merchant could anchor another's standing; the key hash
travels in the Reclaim context, and `claimFromProof` refuses an unbound
proof outright even though the signature verifies.

The request flow is built too. `POST /api/claims/request` initialises a
Reclaim session server-side, because two things have to happen where a
browser cannot reach them. The application secret signs the request and
must not travel — `toJsonString()` carries the signature instead, which
was verified against the live API rather than assumed. And the CONTEXT is
set there: it holds the merchant's key hash, binding the proof to one
wallet, and a 128-bit nonce. A browser that chose its own context could
drop either.

Only providers listed in `app/lib/providers.ts` are accepted, so the
application's credentials cannot be spent on an arbitrary provider from
Reclaim's catalogue — one whose disclosures we have never described to
the merchant. That file records what each provider actually extracts,
read from the provider API rather than from its title, and the desk shows
it before a merchant starts rather than after.

`e2e:claims` exercises this against the live Reclaim API with the real
credentials, and asserts the secret is absent from the response, the
config is signed, the context binds and carries a fresh nonce each time,
and an unlisted provider is refused.

## CIP-0170 verification, step by step

An ATTEST carries no signature. A verifier does four things, and it is
worth being explicit about which of them are now demonstrated:

| step | demonstrated |
| --- | --- |
| 1. an `AUTH_BEGIN` for the AID is published and unsuperseded | **yes**, in `e2e:authority`, carrying a real ACDC credential chain |
| 2. the digest recomputes over the attested record | yes, in every identity suite |
| 3. the AID's key event log holds an event at the quoted sequence whose seal is that digest | **yes**, in `e2e:keri`, and from a witness rather than the agent |
| 4. the attestation falls between the AUTH_BEGIN and any AUTH_END | **yes**, in `e2e:authority`, including that an `AUTH_END` revokes forward and not retroactively |

All four are now demonstrated on Preprod. Steps 1 and 4 were the last to
land, and the blocker was not the envelope — that was written and
unit-tested early — but the fact that an `AUTH_BEGIN` publishes the
CREDENTIAL CHAIN establishing why an AID may attest, and the SDK refuses
to build one without it. An AUTH_BEGIN carrying nothing establishes
nothing, so there was no shortcut: it needed a real ACDC.

`pnpm acdc:schema` writes the `AnyqrIdentity` schema and computes its
SAID, which is a digest of the schema itself with `$id` blanked — so the
identifier cannot be written by hand and any edit changes it. Nested
blocks are saidified before the outer one, because the outer digest covers
the inner `$id`s. `pnpm schema:up` serves it at `/oobi/{said}` so KERIA
can resolve it, which is the job `vLEI-server` does in the vLEI
ecosystem.

`pnpm e2e:authority` then creates two AIDs — an issuer standing for anyqr
and a merchant desk — gives the issuer a credential registry, issues an
`AnyqrIdentity` credential ABOUT the desk, and publishes the resulting
CESR chain in an `AUTH_BEGIN` on Preprod. The chain runs to thousands of
bytes against metadata's 64-byte string limit, so it is chunked, and the
suite asserts it comes back byte-identical. It then writes a sealed
attestation and checks all four steps in order, and publishes an
`AUTH_END` to confirm the negative case: an attestation made before the
revocation stays authorised, one made after does not, and the verdict says
why. Withdrawing authority is deliberately not retroactive — otherwise
every settled trade would unwind when a desk left.

The first of those limits is now closed. `scripts/issuer-bootstrap.mjs`
creates anyqr's own issuer identity and its credential registry, and
`POST /api/identity/credential` grants a desk a credential from it — two
controllers, deliberately asymmetric:

- the **merchant's desk**: its passcode is derived in their browser from
  a signature by their own wallet, and never leaves it. We cannot sign as
  them, by construction.
- **anyqr's issuer**: its passcode is a secret we hold, because the
  assertion is ours — "this is a desk we recognise". It can issue and
  revoke credentials and nothing else: it cannot seal a merchant's
  attestations, spend an escrow, or resolve a dispute. A different class
  of key from the relayer this project removed, and worth being clear
  about rather than quiet.

Both can live on the same KERIA server; separation is at the controller,
not the host. `pnpm e2e:issuer` checks the property that matters — the
issuer is a different controller from the desk, and the chain carries
both — along with the refusals, including a basic B-prefix AID, which has
no key event log and so could never carry the seal a credential would be
vouching for.

What is still open: the credential is issued rather than GRANTed over
IPEX and admitted by the holder, so a desk does not yet hold its own
copy. That does not affect the four verification steps.

**In the app, on the production identity stack.** The schema was first
written for desks only (`AnyqrMerchantDesk`), which left every buyer's
attestations without an AUTH_BEGIN. It is now `AnyqrIdentity`, for buyers
and desks, served at `schemas.anyqr.cash`, and anyqr's issuer
(`EFc0ZP4iul_JQT2P2hxIvmlf-8msPrpbrUiZgkD741p4`) runs on the same agent the
app uses. Before an identity's first attestation the app fetches its
credential and the wallet publishes the AUTH_BEGIN, then waits for it.
`video/recorder/e2e-authority.mjs` drove that through the app on Preprod
(3 December 2026), and `scripts/verify-identity.mjs` passed all four steps
from public data:

| what | transaction |
| --- | --- |
| a buyer identity's AUTH_BEGIN (4,960 bytes, fee 0.37 ada, a 4,331-byte credential chain in 68 chunks) | `9d75014b9308995ac1cd1a047ce6b855870d06c820dcdc8c636923f9252d83a9` |
| that identity's record, written straight after it | `826347b86cea7fe2983e3fb95f98769398b5ec20c650f682cff715edc6af8dfa` |
| a merchant desk's AUTH_BEGIN (4,221 bytes, fee 0.34 ada, a 3,614-byte credential chain in 57 chunks) | `57871e065fa22fcea31c5f351cb246c956b6c81aed84802c8dfa49e0cafabcff` |
| a rate quote from that desk, in another browser tab, with no second AUTH_BEGIN | `4e0035156f9db5eca1b5b0bff22241e39d348c6625e72796cc07efba6cb0f07b` |

It found a real bug on the way: two transactions in a row from one wallet
built the second on a coin the first had spent, because the address-coins
view lags a confirmed transaction by a minute or more. Every build now
subtracts what this tab's recent transactions spent, and leaves out any
listed coin a node (Koios) reports already spent.

Step 3 was the one that mattered most, because it is what makes an attestation
an attestation rather than a shaped blob. `pnpm keria:up` brings up a local
agent and witness; `pnpm e2e:keri` then creates an agent-issued AID,
anchors the record's digest as an interaction event in its key event log,
writes the ATTEST on Preprod quoting that event's sequence, reads it back,
and finds the seal. Transaction
`2baa71a9f7f38471a3779d47c6df642e8509d45a976e37ab6e125631e4ee4c26`.

It drives the shipped `agentFromEnv`, not a parallel signify client — a
proof that exercises different code than production ships is not a proof of
production.

The identifiers are created WITH a witness, so the last three assertions
fetch the key event log **from the witness** and find the seal there. That
is the verification a third party performs: it needs no access to the keys
and no cooperation from the agent.

## What is tested and still not proven

- **Signatures over key events and credentials.** `verify-identity.mjs`
  checks every event's self-addressing digest and the seals, not the
  controller's or issuer's signatures; a KERI implementation checks those
  when it resolves the identifier.
- **Real payments to shops outside India.** The corridor checks stop where
  the merchant's bank app begins. See `docs/CORRIDORS.md`.
- **A live bank-alert proof.** The HDFC provider has not completed a live
  Reclaim verification.
- **Anything on Mainnet.** No check here makes a mainnet transaction.
- **The browser flows, beyond the three `video/recorder` checks.** Those
  drive the app with the demo wallets built into Preprod; real wallet
  extensions are exercised by hand.

## Measured fees, against the declared targets

Taken from the live suites rather than estimated. The proposal modelled
~0.31 ADA per transaction on both tracks; only one of them is close.

| | measured fee | declared txs | that yields | declared fee target | txs to reach it |
| --- | --- | --- | --- | --- | --- |
| stablecoins | ~0.358 ADA | 3,100 | ~₳1,110 | ₳960 | ~2,680 |
| identity | ~0.192 ADA | 1,000 | ~₳192 | ₳310 | **~1,616** |

Stablecoin transactions run a Plutus script, so they cost more than
modelled — the fee target arrives before the transaction count does, which
is the comfortable direction.

**Identity is the other way round.** An anchor is a self-payment carrying
metadata with no script to execute, so it costs about 0.19 ADA. At the
declared 1,000 anchors the counted fees come to roughly ₳192 against a
₳310 target, and reaching ₳310 needs about 1,600. Since the per-epoch
floors are denominated in ada, that gap is what binds.

This is the arithmetic that makes the merchant rate-quote attestations
(§6.7) load-bearing rather than upside: one anchor per closed order does
not get there on its own.
