# Reclaim Protocol account — what we need, and how to get it

**Who does this:** anyone with a browser. No coding.

**Why:** merchants can raise what buyers see about them by proving things
from other services — trades already settled on another P2P venue, control
of a payment account. Reclaim produces those proofs. Our side is built and
tested: we verify a proof, check it belongs to that merchant's wallet, and
publish only a hash of it. What we cannot do without an account is let a
merchant *obtain* a proof in the first place.

**What we do NOT need:** the attestor addresses. Those are public and
already fetched —
`0x1be31a94361a391bbafb2a4ccd704f57dc04d4bb`,
`0x244897572368eadf65bfbc5aec98d8e5443a9072`,
`0x15ea90114bffea9bb996e8775bf6ca0a338e97e5`.

---

## Steps

1. Go to **https://dev.reclaimprotocol.org**
   (`portal.reclaimprotocol.org` is the same place if that one loads first.)

2. **Sign up.** Use a company email address, not a personal one — this
   account will own the production credentials.

3. In the left-hand menu, click **My Applications**, then **New
   Application**.

4. Name it **anyqr**. A description such as "non-custodial
   stablecoin-to-QR payments" is fine.

5. The next screen shows an **Application ID** and an **Application
   Secret**. Copy **both** now.

   > ⚠️ **The Secret is shown only once.** Leave the page without copying
   > it and it cannot be recovered — you would have to create a new
   > application. Paste both into a password manager before clicking
   > anything else.

6. Find the **providers** section (explore or browse providers). Search
   for and open each of these, and copy its **Provider ID**:

   - **Binance P2P** — or any P2P trading venue showing completed trades
   - **UPI** — or an Indian bank account / payment account provider
   - **Gmail** — or any email-ownership provider

7. If one of those is not in the list, **do not create a custom
   provider.** Instead send me the names of what you *did* find and I will
   choose. Custom providers need technical setup.

---

## What to send back

| | |
| --- | --- |
| Application ID | `0x…` |
| Application Secret | **send privately** — see below |
| Provider ID, P2P venue | plus the provider's exact name |
| Provider ID, payment account | plus the provider's exact name |
| Provider ID, email | plus the provider's exact name |

**The Application Secret is a password.** Do not put it in a group chat, a
shared document, or an email thread with several people. Send it through a
password manager's share feature, or a direct message, on its own. If it
is ever exposed, it can be rotated from the portal by creating a new
application.

---

## Before you pay for anything

If the portal asks for a paid plan, a card, or a usage commitment,
**stop and tell me the numbers before agreeing.** Our volumes for the
pilot are modest and may well sit inside a free tier, and this is not a
spending decision to make on the spot.

---

## What happens after

I wire the three provider IDs into the merchant desk so a merchant sees a
"prove it" button instead of having to paste JSON by hand. The
verification side — signature checking, binding a proof to the merchant's
own wallet, refusing a replayed or tampered proof — is already written and
covered by 46 tests. The account is the last missing piece.

Until the credentials arrive, `RECLAIM_ATTESTORS` is deliberately left
unset in the app, so the verification route refuses to run rather than
accepting proofs it cannot check.
