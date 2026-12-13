# Testing the proof flow

**Who:** anyone with a browser. No coding.

**What you are testing:** that a merchant can prove something about
themselves from another service, and that anyqr correctly accepts a real
proof and rejects anything else.

---

## Start with Gmail

There are three providers on the page. **Do the Gmail one first**, and
ideally only that one to begin with.

The reason is what each one shares with the site while it is being
checked. None of it is ever published — only a one-way hash goes on chain
— but it does pass through the server during verification:

| provider | what it shares |
| --- | --- |
| **Gmail Account** | your email address |
| HDFC Last Transaction | last transaction date, description, amount, **and your account balance** |
| Binance KYC Level | your **first and last name**, **date of birth**, KYC level |

Gmail shares one field, and that field is the thing being proven. The
other two are worth testing eventually, but use an account you do not
mind us seeing, and do not use a personal bank login just to try a
feature out.

---

## Steps

1. Open the link you were sent. It ends in **`/claims-test`**.

2. You will see three providers. Click **Prove** on **Gmail Account**.

3. A Reclaim window opens. Follow it — it will ask you to sign in to
   Google.

   > anyqr never sees your password. The sign-in happens inside Reclaim's
   > own window, and what comes back to us is a signed statement that the
   > account is yours.

4. When it finishes, look at the page. Under **What happened** you should
   see a line reading:

   ```
   VERIFIED: Gmail Account, hash 0x…
   ```

   and the address appears under **Verified**.

5. That is a pass. Take a screenshot of the **What happened** box.

---

## What a failure looks like

Any of these is worth reporting, with a screenshot of the same box:

- `REJECTED:` followed by a reason
- `could not start:` followed by a number or message
- The Reclaim window never opens
- It opens but never returns to the page
- The page shows **Disabled**

A `REJECTED:` line is not necessarily a bug — the system is supposed to
reject proofs that are stale, that belong to someone else, or that are not
signed by Reclaim. But on a proof you just made yourself it should say
VERIFIED, so if it does not, we want to know.

---

## What to send back

- A screenshot of the **What happened** box, pass or fail
- Which provider you used
- Roughly how long the whole thing took
- Anything that was confusing, slow or alarming — especially any screen
  that made you hesitate before clicking

That last one matters most. Merchants will do this on a phone, in a shop,
once, and if any step makes them stop, they do not come back.

---

## For whoever sets this up

The page is at `/claims-test` and needs
`NEXT_PUBLIC_ENABLE_CLAIMS_TEST=true`, plus `RECLAIM_APP_ID`,
`RECLAIM_APP_SECRET` and `RECLAIM_ATTESTORS` in the environment. It is off
by default because each run spends the Reclaim application's quota.

The proof returns by polling Reclaim's session API, not by a webhook, so
no public callback URL is needed — only the page has to be reachable by
the tester.

**Serve a production build, not `next dev`.** Exposed through a
Cloudflare quick tunnel, five of the dev server's JavaScript chunks came
back 403 — their generated filenames contain `%40` and long token-like
segments, which Cloudflare's WAF blocks. `curl` fetched the same URLs
fine, so it only reproduces in a browser. The page still rendered, which
is what made it confusing: React never hydrated, so the key hash was
never generated and every button stayed disabled, with nothing in the
console to explain it. `pnpm -C app build && pnpm -C app start` produces
clean hashed filenames and the problem disappears.

Remember that `NEXT_PUBLIC_*` values are baked in at build time, so build
with `NEXT_PUBLIC_ENABLE_CLAIMS_TEST=true` set, not just at start.

No wallet and no KERIA agent are required: the page generates a stand-in
key hash so binding is still exercised without anyone connecting a wallet.
