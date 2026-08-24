<p align="center">
  <img src="app/app/opengraph-image.jpg" width="760"
       alt="anyqr.cash, spend cardano stablecoins at local QR codes across 10 countries">
</p>

<h1 align="center">anyqr</h1>

<p align="center">
  <b>Spend stablecoins at any local QR code.</b><br>
  <a href="https://anyqr.cash" target="_blank" rel="noopener">anyqr.cash</a> · by SyncAI.network
</p>

<p align="center">
  <img alt="Cardano Preprod" src="https://img.shields.io/badge/Cardano-Preprod%20live-c6ff00?style=flat-square&labelColor=0a0a0a">
  <img alt="Aiken" src="https://img.shields.io/badge/Aiken-v1.1.23-0a0a0a?style=flat-square">
  <img alt="Plutus V3" src="https://img.shields.io/badge/Plutus-V3-0a0a0a?style=flat-square">
  <img alt="License MIT" src="https://img.shields.io/badge/license-MIT-0a0a0a?style=flat-square">
</p>

---

Turning stablecoins into local currency takes an exchange, a bank and a lot of
waiting. anyqr closes that gap in about 90 seconds, in a completely
decentralised manner.

anyqr deletes the middle. Scan the shop's QR. Type the amount in rupees, reais,
rupiah, whatever the country uses. Sign once. A merchant on the other side pays
that shop from their own bank account in seconds, and the contract hands them
your stablecoin plus a 2 percent spread the moment you confirm the cash landed.

No custodian ever holds your funds. No company can freeze the order. An Aiken
validator on Cardano holds the escrow from the first signature to the last, and
the payout fires on its own with no claim button and no support ticket. Three
signatures, about 90 seconds, ten countries.

**Fully decentralised. Non custodial. Your keys, your funds.**

On mainnet it gets faster still: every order fans out to both the Cardano native
book and p2p.foundation's global merchant network, $31.4M settled across
341,200+ orders, so it fills wherever a merchant answers first.

## See it on chain

Everything below is live on Cardano Preprod.

**The escrow contract.** Every order that has ever existed, in one place:
<a href="https://preprod.cardanoscan.io/address/addr_test1wrultc2jal2y5ql8m5ant6u4xkn79zgpr8d590tav7fyjcqng2vfq" target="_blank" rel="noopener"><code>addr_test1wrultc…qng2vfq</code></a>

**One order, end to end.** The four transactions of a single trade, in order:

| Step | Transaction |
| --- | --- |
| Buyer locks the stablecoin | <a href="https://preprod.cardanoscan.io/transaction/88accf4062e5e7ddb527b79a42cf104bbb5e7db8690d778c3b7bdd59c9315ba3" target="_blank" rel="noopener"><code>88accf40…</code></a> |
| Merchant accepts | <a href="https://preprod.cardanoscan.io/transaction/b2089cc1e135affc9ae612fa4e7f3c0dd408a4939dbf6530e56a31332178fb6d" target="_blank" rel="noopener"><code>b2089cc1…</code></a> |
| Buyer confirms the cash arrived | <a href="https://preprod.cardanoscan.io/transaction/b4f97a0e97cd179b4d861ac183e56e265bb94409651d341f870657deccbdc461" target="_blank" rel="noopener"><code>b4f97a0e…</code></a> |
| Escrow releases to the merchant | <a href="https://preprod.cardanoscan.io/transaction/0739e8d89b192ce6fe0e60bc1b73166e323d55ccbcc42c0bc1bac9312469ada3" target="_blank" rel="noopener"><code>0739e8d8…</code></a> |

That last one is worth opening. It was submitted by a wallet generated
seconds earlier that had never touched the order, because `Complete`
authorises nobody: the escrow can only pay the merchant, so whoever pushes
the transaction is irrelevant. No signature from the merchant, and no key
of ours anywhere in it.

**CIP-0170 identity.** A DID anchored by each party from their own wallet:

| | Transaction |
| --- | --- |
| Buyer | <a href="https://preprod.cardanoscan.io/transaction/094ca474bb54d1e27bdbe3ac5c298e3d05baef755411b9a728f365670b8d1963" target="_blank" rel="noopener"><code>094ca474…</code></a> |
| Merchant | <a href="https://preprod.cardanoscan.io/transaction/abd56962988bb8031d7c42dc4df58fd5f4e3e5a3835888a6e9835b7e3ad2536b" target="_blank" rel="noopener"><code>abd56962…</code></a> |

Open either and look at the metadata: label 170 carries the `ATTEST`
envelope, label 1170 carries the record. `scripts/identity-anchor.mjs`
reproduces both and asserts the round trip.

## What is in this repo

```
qrpay/
  escrow/          Aiken v1.1.23 escrow validator (Plutus V3) + property tests
  sdk/             TypeScript SDK on Lucid Evolution, prepare + execute split
  app/             Next.js 16 web app (buyer wallet, merchant desk, scanner)
  scripts/         one shot scripts for wallet gen, minting, e2e lifecycle test
```

## The escrow

Each order is its own UTXO at a single Aiken validator address. Datum encodes
the order state, redeemer selects the action. Lifecycle:

```
Placed  ->  Accepted  ->  Paid  ->  (auto)  complete  ->  tUSDM to merchant
```

Any party can `raiseDispute` while the order is Accepted or Paid, which freezes
the escrow until an admin resolves it. Users can `cancelUnaccepted` or `refund`
if the flow stalls.

Every state transition is covered by property tests including deadlines,
signatures and the value preserving invariant on continuing outputs.

## The trust model

Buyer locks tUSDM into escrow on Cardano. Merchant sends fiat off chain from
their bank app. Buyer confirms receipt, which starts a short dispute window.
After the window closes without dispute, the escrow releases the tUSDM to the
merchant automatically.

Reputation lives on the merchant identity. Merchants who complete honest
trades build reputation and route more volume. Merchants who steal a trade
lose their entire reputation and future routing weight.

## Identity, CIP-0170

A basic CIP-0170 DID implementation, live on Preprod for merchants and
buyers.

An identity is anchored as a CIP-0170 attestation: an `ATTEST` envelope at
metadata label 170, carrying authority, beside an anyqr record at label 1170,
carrying meaning. The split lets an indexer verify the first without
understanding the second. The transaction is signed and paid by the
identity's own wallet, so nobody anchors on anyone else's behalf.

A merchant's record holds the corridors they can settle, the ECIES pubkey
buyers encrypt the shop QR to, and the hashes of any Reclaim zkTLS claims
they have proved. A buyer's record is thinner: they are risking their own
money and need to prove far less.

Written and then read back off the chain:

```
buyer     094ca474bb54d1e27bdbe3ac5c298e3d05baef755411b9a728f365670b8d1963
merchant  abd56962988bb8031d7c42dc4df58fd5f4e3e5a3835888a6e9835b7e3ad2536b
```

`scripts/identity-anchor.mjs` reproduces both and asserts the round trip: 19
checks covering the envelope shape, the signer's key hash, the merchant's
corridors, and the Reclaim claim hashes. `sdk/src/identity/schema.ts` carries
the full shape, including reputation scoring.

Next on this: KERI-issued AIDs in place of the wallet-derived identifier,
Reclaim proof verification, the indexer, and reputation feeding merchant
order limits. Label 1170 also needs claiming in the CIP-10 registry before
mainnet.

## Liquidity routing

Today every order fills on the Cardano native order book in this repo. Merchants
register here, watch the desk, and take orders one at a time.

On mainnet an order is published to two books at once:

```
                    +--> Cardano native book   (merchants running this app)
   order placed ----+
                    +--> p2p.foundation        (existing global merchant network)
```

Whichever side accepts first takes the order and the other listing drops. The
buyer never picks a route and never waits on one merchant being awake, which is
what gets resolution time down.

The second route is worth wiring in rather than growing a merchant base from
zero because p2p.foundation is already at scale:

```
$31.4M     total volume processed since inception
341,200+   orders settled
$4.69M     July 2026 volume, up 31 percent month over month
```

Those are p2p.foundation's numbers, not anyqr's. anyqr brings the Cardano side:
USDCx and USDM liquidity, the escrow validator in this repo, and buyers holding
stablecoin on Cardano who currently have no way to spend it at a local QR.

## Running locally

Requires Node 20+, pnpm 9+, and the Aiken toolchain
(`curl -sSfL https://install.aiken-lang.org | bash && aikup install v1.1.23`).

```
pnpm install
```

Set the following in a `.env` at the repo root:

```
BLOCKFROST_PROJECT_ID=preprod...
NEXT_PUBLIC_BLOCKFROST_PROJECT_ID=preprod...
TUSDC_POLICY_ID=<your test stablecoin policy>
TUSDC_ASSET_NAME=<hex asset name>
NEXT_PUBLIC_TUSDC_POLICY_ID=<same as above>
NEXT_PUBLIC_TUSDC_ASSET_NAME=<same as above>
ADMIN_ADDRESS=addr_test1...        # public address only, never the seed
RELAYER_SEED=<24 words>            # small ada float, holds no authority
```

Two wallets, deliberately split.

The **admin** is the only key the validator ever checks, and only on
`Resolve`, where it can pay the buyer or the merchant and nowhere else. Its
seed never reaches the server. Only `ADMIN_ADDRESS` is configured, and the
app derives the public key hash from it.

The **relayer** pushes `Complete` through once a dispute window closes. That
branch checks no signature at all, so the relayer has no authority over an
escrow: it cannot redirect funds, resolve a dispute, or spend an order early.
It pays fees and collateral. Fund it with a few ada and nothing more; if it
leaks, the loss is its float.

Then

```
cd escrow && aiken build           # compiles plutus.json
cd sdk && pnpm build               # compiles the SDK
cd app && pnpm dev                 # http://localhost:3000
```

## End to end test on Preprod

Once the Aiken validator is built and the SDK is compiled, an end to end
lifecycle test on Cardano Preprod runs from `scripts/e2e.mjs`. It places an
order, accepts it with the merchant seed, marks it paid, waits for the
dispute window, and completes it. Every transaction produces a cardanoscan
link.

```
cd scripts && node e2e.mjs
```

## The web app

`app/` is a Next.js 16 app using CIP-30 wallet connect. Buyer signs
placeOrder and markPaid with their own wallet. Merchant signs
acceptOrder and complete with theirs. A wallet is bound to a single role
(user or merchant) after first connect.

Routes:

```
/           landing with role picker
/start      country picker
/home       buyer dashboard, balance, recent orders
/scan       camera QR scanner + manual URI paste
/pay        review, sign, live status
/merchant   merchant desk (pre login onboarding, post login orders)
```

## The SDK

`@qrpay/sdk` is a TypeScript SDK built on Lucid Evolution. Every write
action has a matched `prepare` returning an unsigned tx builder and
`execute` that signs and submits. All returns are neverthrow `Result`
types. Zod validation at every boundary.

```ts
import { placeOrder, createClient } from "@qrpay/sdk";

const client = createClient({ lucid, validator, usdc, adminPkh });
const r = await placeOrder(client).execute({
  orderId, usdcAmount, fiatAmount, fiatCurrency: "INR", ...
});
```

## Status

Prototype on Cardano Preprod. Full lifecycle proven on chain end to end.
Not on mainnet yet. Dual routing to p2p.foundation ships with the mainnet
release, alongside the Cardano native book.

## License

MIT
