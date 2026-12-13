# Going to mainnet

The order to do things in, and what each step guards against. Every
setting named here is listed in `.env.example`.

## What changed in the escrow

The escrow is a **new script** with a new address. Orders placed under the
old one keep settling there.

- **The accepted stablecoins and the resolver set are pinned at deployment.**
  - Before this, the buyer wrote both into the order. A buyer could name
    themselves the only resolver: once the merchant had paid the shop, they
    would raise a dispute and rule it in their own favour. Or they could lock
    a worthless token in the right quantity.
  - Both are now validator parameters, like the fee. An order naming
    anything else is refused when its token is minted.
- **More than one stablecoin.** The escrow accepts a list (USDM and USDCx on
  mainnet).
  - Each order locks one coin, and every payout reads that order's own coin,
    so a USDCx order settles in USDCx.
  - The buyer picks the coin in the pay screen.
- **Resolve burns the order token**, as every other ending does.
- **Nobody accepts their own order.** Accept refuses a merchant key equal
  to the buyer's, so one wallet cannot trade with itself to add counted
  transactions.
- **A ruling needs a threshold of resolvers.** It is a transaction one
  resolver builds and signs, naming who will co-sign. The others add their
  signatures in `/admin`, and the last signature submits it. One resolver
  alone is refused on chain (checked on Preprod, `pnpm e2e:dispute`).
- **Every ruling says what it rested on.** The fourth line of the
  transaction's CIP-20 tag is the SHA-256 of the merchant's verified bank
  proof, or `no-evidence` when the resolvers ruled without one.

## 0. Blockfrost is shutting down

Blockfrost entered maintenance on 1 Dec 2026 and takes no new accounts.
**Preprod closes on 30 Dec 2026 and Mainnet on 31 Jan 2027**, in the middle
of the floored epochs (675–687). anyqr reads and submits through it on the
server, in the browser and in the scripts, so a mainnet launch has to move
first.

- `BLOCKFROST_URL` (server, scripts) and `NEXT_PUBLIC_BLOCKFROST_URL`
  (browser) point everything at a Blockfrost-compatible API instead.
- Blockfrost recommends Demeter (TxPipe), and anyqr uses it. Checked on
  mainnet on 2 Dec 2026: Demeter accepts the key in Blockfrost's own
  `project_id` header (also `dmtr-api-key`, or in the hostname), with or
  without `/api/v0`, so the settings are just
  `BLOCKFROST_URL=https://cardano-mainnet.blockfrost-m1.demeter.run/api/v0`
  and the port's key as `BLOCKFROST_PROJECT_ID`. Every endpoint below
  answered, Lucid built against it, and a full mainnet build served every
  page and API from it. Use one port for the server and a separate, limited
  port for the browser, whose key is public.
- **Koios is the fallback.** When Demeter fails or is over its quota (it
  answers with an empty 429), transactions are built and submitted through
  Koios, and the server's scans (history, quotes, identity, /stats) read
  Koios in Blockfrost's shape (`app/app/lib/koios-fallback.ts`). Demeter is
  then left alone for a minute. Set `KOIOS_TOKEN` (free at koios.rest) so
  the fallback is not held to Koios's public rate limit. Checked on Preprod
  on 3 Dec 2026 with Demeter's quota spent.
- **Test coverage before relying on it**: the scans use
  `/metadata/txs/labels/{label}`, `/addresses/{a}/transactions`,
  `/txs/{h}/utxos`, `/txs/{h}/metadata`, `/blocks/{n}`, `/epochs/latest`,
  transaction submit and `/utils/txs/evaluate`. Point a local build at the
  new URL and run `pnpm e2e:dispute` and `/stats` before switching
  production.

## 1. Decide, before configuring anything

| Decision | Setting | Notes |
|---|---|---|
| Who resolves disputes | `RESOLVER_PKHS`, `RESOLVER_THRESHOLD` | Three people, threshold 2. Each makes their own key and sends a key hash or address, never a seed. At least one outside the team. |
| The stablecoins | `STABLECOINS` | `USDM,USDCx`. Both are named by symbol and resolved to ids anyqr verified on chain (`KNOWN_STABLECOINS` in `sdk/src/settlement.ts`): USDM `c48cbb3d…47ad`, USDCx `1f3aec8b…7e34` (Circle xReserve). |
| The fee | `PROTOCOL_FEE_BPS` | Required on mainnet, even if 0. |
| Where the fee goes | `ADMIN_ADDRESS` | A **key** address, ideally a hardware wallet. Script addresses are refused. |

Each of these is part of the escrow's address. Changing one later means a new
deployment.

## 2. Compute and pin the escrow

1. Put the values above in `.env` with `CARDANO_NETWORK=Mainnet`.
2. Run:

   ```
   pnpm escrow:hash
   ```

3. Check the network, the fee, the stablecoins and the resolvers it prints.
4. Set `ESCROW_SCRIPT_HASH` to the hash it shows.

From then on the app and the scripts refuse to run if any setting would build
a different escrow. On mainnet they refuse to run without the pin at all.

## 3. Payment proofs for disputes (Reclaim)

1. **Organization key.** In Reclaim Builder, issue an org token and set it as
   `RECLAIM_ORG_SECRET` on the server only.
2. **Callback.** Subscribe `https://anyqr.cash/api/disputes/callback` to all
   five session-ending events:
   - `verification_success`
   - `verification_rejected`
   - `verification_error`
   - `verification_cancelled`
   - `session_expired`

   Builder refuses to create sessions with no subscription. Results are also
   fetched by polling, so a slow callback delays a proof but never loses it.
3. **Evidence key.** Set `DISPUTE_RECORD_KEY` once and back it up. Generate it
   with the command in `.env.example`. It seals dispute evidence at rest,
   because evidence names the shop. Losing it makes recorded evidence
   unreadable.
4. **Providers.** Only HDFC has a provider today
   (`a3b4fa2c-7025-49f8-af66-b5b0b74c5085`, v0.1.1). Merchants on other banks
   go to the resolvers without a bank proof. See `docs/BANK-ALERTS.md`.

## 4. Set the app's environment (Vercel)

1. Set everything in `.env.example` for production. The `NEXT_PUBLIC_*` values
   are build-time, so redeploy after changing them.
2. `NEXT_PUBLIC_CARDANO_NETWORK` must equal `CARDANO_NETWORK`. The build
   fails if they differ.
3. **Delete these from production.** The build refuses to run for mainnet
   while any of them is set:
   - `NEXT_PUBLIC_DEMO_WALLET`, `NEXT_PUBLIC_DEMO_SEED_*`
   - `NEXT_PUBLIC_ENABLE_CLAIMS_TEST`, `ALLOW_ANY_RECLAIM_PROVIDER`
   - `KERI_ALLOW_NO_WITNESSES`
   - `ADMIN_SEED`, `RELAYER_SEED`
4. Use a separate, rate-limited Blockfrost key for
   `NEXT_PUBLIC_BLOCKFROST_PROJECT_ID`: the browser can read it.
5. Set `BLOB_READ_WRITE_TOKEN`. Orders, disputes and the /stats scan cache
   live in Blob; without it the app writes local files, which a serverless
   deployment loses.
6. **Identity.** Point the app at the identity stack (`deploy/keria`):
   `KERIA_URL`, `KERIA_BOOT_URL`, `KERI_WITNESSES`, `KERI_WITNESS_OOBIS` and
   their `NEXT_PUBLIC_` twins, and `KERI_TOAD`. Then anyqr's issuer, which
   signs the credential every identity's AUTH_BEGIN publishes:
   - `ANYQR_SCHEMA_SAID` and `ANYQR_SCHEMA_OOBI`: the `AnyqrIdentity` schema,
     `EF9DgPg1uIXFg2IxzGAueJ6vrhmxr3cdJcmN7sLrPS7y`, served by the stack's
     schema server.
   - `ANYQR_ISSUER_BRAN`: the issuer's passcode, a secret. Run
     `pnpm issuer:bootstrap` with it once; it creates the issuer and its
     credential registry, and prints the next value.
   - `ANYQR_ISSUER_AID`: what the bootstrap printed
     (`EFc0ZP4iul_JQT2P2hxIvmlf-8msPrpbrUiZgkD741p4`). The footprint declares
     it, so verifiers can check who issued a credential.

   Without the issuer the app still works, and every attestation fails the
   first CIP-0170 verification step: `/api/identity/credential` answers 503
   and the app carries on without an AUTH_BEGIN.
7. **Add a Vercel Firewall rate-limit rule** for `/api/*`. Preprod runs 300
   requests a minute per IP: one merchant desk polls 40–60, and mobile
   carriers put many people behind one address. The routes limit themselves
   too, but each server instance counts on its own.

### How production deploys

anyqr.cash is a Vercel project that **is not connected to Git**: pushing
`main` deploys nothing. Deploy from `app/` with the CLI, giving it the team
and project ids (kept privately by whoever runs the deploy, not in this
repository):

```
cd app
VERCEL_ORG_ID=<team id> VERCEL_PROJECT_ID=<project id> npx vercel deploy --prod
```

The ids on the command line leave `app/.vercel` and `app/.env.local` alone.
`vercel link` in `app/` would overwrite `.env.local` with the project's
development values.

Things that differ from running it locally:

- Vercel installs `app/` on its own, from `app/pnpm-lock.yaml` with a frozen
  lockfile, not through the workspace. After adding a dependency to the app,
  run `pnpm install --lockfile-only --ignore-workspace` in `app/` and commit
  the result, or the deploy fails at install.
- Node runs with `--no-experimental-detect-module`: a `.js` file is CommonJS
  unless a `package.json` says otherwise. `app/patches/esprima-next@5.8.4.patch`
  exists for that; without it the Reclaim client cannot load and every
  dispute route returns 500.
- `app/.vercelignore` keeps every `.env*` file out of the upload. Production
  settings live in the project only.
- The team stores environment values as sensitive: `vercel env pull`
  returns `[sensitive]` for them. Keep your own copy of any value you set,
  `DISPUTE_RECORD_KEY` above all.

## 5. Publish the reference script (optional, saves fees)

`pnpm ref:publish` publishes the escrow once so transactions can reference it
instead of carrying 5.8 KB each. Then set `ESCROW_REF_TX` and `ESCROW_REF_IX`.

Before you run it, send the deposit somewhere no ordinary spend can sweep it.
Today it goes to the admin wallet.

## 6. Smoke test after deploying

1. `/api/config` reports:
   - `"network": "Mainnet"`;
   - the resolver set at its threshold;
   - the fee;
   - `stablecoins` listing USDM and USDCx.
2. Connect a mainnet wallet. The wallet menu shows no "wrong network" warning.
   A testnet wallet is refused before any transaction is built.
3. Place a small order and complete it end to end. The buyer's price note
   names anyqr's fee, and the merchant's card shows what they receive
   after it.
4. `/stats` reads "Starts at epoch 675" until that epoch begins. Its first
   load reads the whole history once; later loads read only what is new.

## Known gaps

- **Unique paise are not applied.** Payee, amount and day identify a payment.
  Two same-amount orders at one shop on one day could share a proof; the
  resolvers see both.
- **The HDFC provider hasn't run through a live Reclaim verification yet.**
  The first real dispute is its first end-to-end test. It reads Gmail in
  English, on desktop.
- **The app does not use the reference script yet** (`ESCROW_REF_TX` is read
  by the scripts only), so app transactions carry the script inline.
- **Metadata label 1170 (KERI anchors) is not registered** in the CIP-10
  registry.
- **Three routes are unauthenticated by design:** `/api/identity/credential`
  (a credential about someone else's AID grants nothing),
  `/api/identity/authority` (it only reads the chain) and
  `/api/orders/claim` (a courtesy; the chain decides who accepts). All are
  rate limited per instance; the firewall rule in step 4 bounds them across
  instances.
- **Merchant admission is not enforced.** A desk without a verified proof
  can see and accept orders on Mainnet, as on Preprod, and its settings
  card says so. See `docs/MERCHANT-ADMISSION.md`.
- **All three resolver keys are held by the team.** Step 1 asks for at
  least one outside it.
- **No corridor waits for three live merchants.** Every corridor takes
  orders as soon as any desk quotes it.
