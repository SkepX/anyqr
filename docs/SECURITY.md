# Security notes

Written for the M1 evidence bundle, and kept with the code so it goes stale
visibly rather than silently.

## Keys, and who holds them

**No key that can move funds is loaded by the server.** The app holds no
wallet seed, and `app/app/lib/server.ts` documents that as a property to
preserve rather than a current state of affairs. Every state transition is
built in the browser and signed by the party whose transition it is.

The server does hold three secrets, none of which can touch an escrow:
anyqr's credential issuer passcode (below), the Reclaim organisation key
that opens payment-proof sessions, and the key that seals dispute evidence
at rest.

This was not always true. Until `ConfirmAndRelease` existed, the escrow's
fourth transaction — the release — could only be pushed by something holding
ada for fees, so the server did it, falling back to the **arbitration key**
when a dedicated relayer seed was not provisioned. That meant the one key
the validator checks could be online. Both the relayer and the fallback are
gone.

| key | held by | what it can do |
| --- | --- | --- |
| buyer's wallet | the buyer | place, attach the address, confirm and release, cancel, refund, dispute |
| merchant's wallet | the merchant | accept, mark paid, claim after the window, dispute |
| resolver keys, three | the resolvers, never on a server | `Resolve` only, on a disputed order, and only when two of the three sign |
| fee address key | the team, never on a server | receives anyqr's fee; plays no part in any order |
| identity passcode | derived in each user's browser from their wallet's signature | controls that user's KERI identifier; controls no funds |
| anyqr issuer passcode | the server (`ANYQR_ISSUER_BRAN`) | issues and revokes anyqr's identity credentials; controls no funds |
| merchant ECIES key | merchant's browser | decrypts shop codes sent to them; controls no funds |

**Resolver keys stay off the server, and two of three must sign.** The escrow is
parameterised with the resolver set and the threshold at deployment, so a
ruling needs two distinct signatures and one key alone is refused on chain.
The server knows only their key hashes. `/admin` gates on the connected
wallet being one of them; that gate is a convenience, and the validator
performs the real check. **On mainnet today all three resolver keys are held
by the team**, so the threshold protects against a lost or stolen key, not
against the team. `docs/MAINNET.md` asks for at least one resolver outside
the team; until then a ruling is the team's decision, and it is said here
rather than implied otherwise.

**The issuer passcode is a server secret by design.** Its assertion is
anyqr's own ("this is an identity anyqr recognises"), so the key that makes
it is anyqr's. It can issue and revoke credentials and nothing else: it
cannot seal a user's attestations, which needs that user's passcode, move
any funds or rule on a dispute. Losing it means re-issuing every credential
from a new issuer; leaking it lets someone vouch as anyqr until it is
rotated. It lives in a secret store, never in the repository.

## What the validator constrains

The escrow can only ever reach the buyer or the merchant named in its own
datum.

- `ConfirmAndRelease` and `Complete` pay the merchant their share and the
  fee address the fee, and `pays_out` checks both legs together — either
  one alone is satisfiable by a transaction that shorts the other.
- `CancelUnaccepted` and `Refund` pay the buyer, in full.
- `Resolve` pays one side in full and takes no fee.
- `fee_bps` and `fee_addr` are fixed when the buyer places the order, at the
  one moment they see them, and `preserves_escrow` makes them immutable
  afterwards. Nobody can edit the fee mid-order.
- The merchant's AID and declared ceiling are set on `Accept` and immutable
  after.

So resolvers cannot redirect funds, split them or take a cut. The worst they
can do is decide the wrong winner, which is a judgement failure rather than
a custody one. If they decide nothing within 48 hours, the buyer can take
the order back in full (`TimeoutRefund`), with no signature from anyone.

## Known weaknesses, and what was done about them

**The dispute window used to be 60 seconds.** `MarkPaid` accepted any
deadline from `now + 60s`. Since a present buyer no longer uses that path,
`MarkPaid` is the merchant's route and the window is the only thing
protecting a buyer from a merchant who claims to have sent cash and has not.
A merchant could mark paid, wait a minute and take the escrow before anyone
could notice. The floor is now 15 minutes, with a 24-hour ceiling so a long
window cannot lock the merchant's capital indefinitely.

**The merchant's encryption key was 64 random bytes.** The datum field for
the merchant's secp256k1 key was filled with `crypto.getRandomValues`, so
nothing could ever be encrypted to a merchant — which is why the shop's
address travelled in clear text instead. Merchants now hold a real
persisted keypair.

**The public order book served every shop's address in clear text.**
`/api/orders/list` is polled by every merchant and included
`paymentAddress`, so any merchant could read any shop's UPI VPA or Pix key —
on those rails, enough to send money to them. It is removed from that
endpoint; the merchant holding the order decrypts it from the datum.

**Identity anchors were not CIP-0170 attestations.** The identifier and
digest were `"X" + hex`, a deliberate non-code so a verifier would reject
them. They are now real CESR qb64, and the remaining gap — a key event log
to seal digests into — is reported by `checkAnchorConformance` rather than
passed over.

## Still open

- **Disputes are ruled by people.** Two of three resolvers sign a ruling,
  and a merchant's bank-alert proof is evidence for them, recorded with
  the ruling by its hash. The validator does not check the proof itself.
  The response to the decision panel described a contract-verified proof;
  that is not built, and the only bank-alert provider (HDFC) has not yet
  completed a live verification. What the validator does guarantee: a
  ruling can pay only the buyer or the merchant, in full, and an order
  nobody rules on goes back to the buyer after 48 hours.
- **All three mainnet resolver keys are the team's.** See above.
- **Merchant admission is not enforced.** A desk without a verified proof
  is told on its settings card why it would not be admitted, and can still
  see and accept orders, on Preprod and on Mainnet.
- **The merchant's order ceiling is self-declared.** It protects the
  merchant from taking more than they intended. It is not a
  reputation-derived limit, which needs the identity record as a reference
  input.
- **Two corridors rest on thinner evidence than the rest.** All ten are
  live; Peru's formats change under a new national standard in 2027 and
  2028, and Ecuador has no published standard, so only DeUna links are
  read. A misreading cannot send money to the wrong place: the shop's own
  code travels to the merchant, and their bank app reads it. See
  `docs/CORRIDORS.md`.
- **The shop's code stays in the browser on its way to the pay page.**
  The scanner hands the code, the shop's payment ID and name to `/pay`
  after `#`, which browsers never send, so the web host's logs do not see
  them. (Until 6 December 2026 they travelled as a query string.) An old
  `/pay?pa=…` link still works, and does reach the logs. On chain the code
  is only ever ciphertext.
- **The off-chain registry is a public-access blob store.** Per order it
  holds two things, neither a source of truth: the merchant's "I have
  paid" signal and the shop's name off the QR. The blobs sit at unlisted
  addresses. Dispute evidence is a separate store, encrypted at rest.
- **The three witnesses share one machine.** They survive a crashed
  process, not a lost host. Moving one or two to other machines needs only
  their own salt, hostname and volume.
- **Identity credentials are issued, not granted.** anyqr's issuer writes
  each credential, and the AUTH_BEGIN publishes it; the holder does not
  admit its own copy over IPEX. The four verification steps do not depend
  on that.

## The identity stack

It runs on one server, from `deploy/keria`: a KERIA agent, three witnesses
and the schema server, behind TLS.

| part | where |
| --- | --- |
| agent | `https://keria.anyqr.cash` (agents are created at `keria-boot.anyqr.cash`) |
| witnesses | `wit1.anyqr.cash`, `wit2.anyqr.cash`, `wit3.anyqr.cash`; an event needs two receipts |
| schema | `https://schemas.anyqr.cash/oobi/EF9DgPg1uIXFg2IxzGAueJ6vrhmxr3cdJcmN7sLrPS7y` (`AnyqrIdentity`) |
| anyqr's issuer | `EFc0ZP4iul_JQT2P2hxIvmlf-8msPrpbrUiZgkD741p4`, with its credential registry on the same agent |

What happens for every buyer and merchant:

1. Their passcode is derived in their browser from a signature by their own
   wallet, so the same wallet finds the same identifier anywhere, and the
   passcode never leaves the browser.
2. The identifier is created with the three witnesses, so anyone can fetch
   its key event log from them.
3. Before the identity's first attestation, the app asks anyqr's issuer for
   a credential about it, and the wallet publishes it in an `AUTH_BEGIN`.
   Once per identity.
4. Each attestation (the identity record, a rate quote, a reputation stamp)
   has its digest sealed in the key event log before the Cardano
   transaction quoting that seal is submitted.

Anyone can check an attestation from public data alone:

```
node --env-file=.env scripts/verify-identity.mjs <attestation tx hash>
```

It reads the chain through any Blockfrost-compatible API and the key event
log from each witness separately, and reports the four CIP-0170 steps. It
checks every event's self-addressing digest, but not the signatures over
the events: that is KERI's own verification, done by any KERI
implementation that resolves the identifier.

Three things about this are worth keeping in mind.

**A passcode (bran) is the whole of its holder's authority.** Twenty-one
characters that derive every key the agent manages for it. Losing it loses
those identifiers; leaking it hands them over. A user's passcode exists only
in their browser, derived from their wallet when needed. anyqr's issuer
passcode is a server secret: it belongs in a secret store, never in a
repository and never in a browser.

**Witnesses are not optional for our purpose.** An AID created without them
has a key event log that only its own agent holds, so a third party cannot
fetch it to check a seal — and an attestation nobody else can verify is
precisely what we are trying to stop writing. `signifyAgent` refuses to
start without at least one.

**The ordering is forced.** The digest must exist before the seal can
contain it, and the seal before the Cardano transaction quotes its
sequence: build the record, take `identityDigest`, call `anchorSeal`, then
submit. The SDK enforces the last step — `identityMetadata` demands a seal
reference rather than defaulting to sequence zero — but the order is the
caller's to get right.

Until an agent is configured, the SDK refuses to write an attestation under
an identifier that cannot carry a seal. That refusal is the current
behaviour and it is deliberate: a well-formed anchor that no verifier will
accept is worse than no anchor, because it looks like progress.
