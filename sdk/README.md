# `@qrpay/sdk`

Everything needed to place, take and settle an anyqr order on Cardano, plus
the QR, pricing, identity and measurement pieces around it. No server, no
hosted API: it talks to a Cardano provider and signs with a CIP-30 wallet.

```sh
npm install @qrpay/sdk @lucid-evolution/lucid
```

## Integrating a wallet

A wallet that lets its user pay a shop's QR code needs three things from
this package: the live escrow, the order actions, and the QR and pricing
helpers. [`examples/wallet/pay-a-qr.mjs`](https://github.com/SkepX/anyqr/tree/main/sdk/examples/wallet/pay-a-qr.mjs) is the whole
integration in about a hundred lines.

**Connect.** Any Lucid provider, and the wallet the user already has:

```ts
import { Lucid, Blockfrost } from "@lucid-evolution/lucid";
import { anyqrClient } from "@qrpay/sdk";

const lucid = await Lucid(new Blockfrost(url, projectId), "Mainnet");
lucid.selectWallet.fromAPI(await window.cardano.lace.enable()); // any CIP-30 wallet
const anyqr = anyqrClient(lucid); // anyqr's live escrow on this network
```

`anyqrClient` builds the escrow from the code shipped in this package and
the parameters in `DEPLOYMENTS`, and refuses to run unless the result is the
script merchants watch. Orders placed through it appear on anyqr.cash's
order board like any other; nothing goes through an anyqr server.

**Pay.** The user signs three transactions:

1. `parseQr(text)` reads the code (UPI, Pix, QRIS, PromptPay, VietQR,
   QR Ph, and the Argentine, Peruvian, Colombian and Ecuadorian schemes).
2. `quote({ fiatMinor, minorPerMajor, localPerUsd, merchantSpreadBps, protocolFeeBps })`
   prices it. The rate is yours to choose; a merchant accepts only if it
   suits them.
3. `placeOrder(anyqr).execute({ orderId, usdcAmount, fiatAmount, fiatCurrency })`
   locks the stablecoin. **User signs.**
4. `anyqr.waitForStatus(orderId, "Accepted")` until a merchant takes it, or
   `cancelUnaccepted` to take the money back.
5. `setPaymentAddr(anyqr).execute({ orderId, encrypted: encryptForMerchant(text, order.datum.merchant_pubkey) })`
   sends the shop's code to that merchant only. **User signs.**
6. The merchant pays the shop from their bank app, and the shop's screen
   shows it.
7. `confirmAndRelease(anyqr).execute({ orderId, merchantAddress: await merchantAddressOf(order, "Mainnet") })`
   confirms, and the escrow pays the merchant in the same transaction.
   **User signs.** Only the user can say the shop was paid, so never call
   this from a timer.

If the merchant goes quiet after accepting, `refund` returns the money after
the complete deadline. If the two disagree, `raiseDispute`, and two of the
three resolvers rule.

**Fees.** 0.25% of the order to anyqr, taken when the escrow pays out, plus
each transaction's network fee, paid by whoever signs it: about 0.53 ADA
each, because the escrow script travels inside every escrow transaction.
The buyer signs three, so about 1.6 ADA an order (Preprod, 13 December 2026).

**Try it on Preprod.** [`test-preprod.mjs`](https://github.com/SkepX/anyqr/tree/main/sdk/examples/wallet/test-preprod.mjs) runs the
integration end to end with `cip30-test-wallet.mjs`, a CIP-30 wallet over a
test seed that answers the same calls, in the same encodings, as Lace or
Eternl. A stand-in merchant accepts the order, opens the shop's code and
"pays" it, and the test checks what the merchant and the fee address
received.

```sh
# in a clone of github.com/SkepX/anyqr
cd sdk/examples/wallet && npm install
BUYER_SEED_FILE=buyer.seed MERCHANT_SEED_FILE=merchant.seed npm run test:preprod
```

Both wallets need test ADA; the buyer also needs tUSDM, Preprod's
stablecoin.

**Providers.** Any Lucid provider works. `chainProvider` pairs a
Blockfrost-style provider with Koios as a fallback. `merchantAddressOf` asks
Koios, which needs no key but answers no cross-origin requests: from a web
page, pass `{ koios: "<your proxy>" }`. An extension or a server can call it
directly.

## Prepare and execute

Every action returns `{ prepare, execute }`.

`prepare` builds and balances the transaction and hands it back unsigned.
`execute` does that and then signs and submits. The split exists because the
caller frequently needs the transaction in between — to show the user a fee,
to re-validate a wallet handle that died during a long build, or to retry a
submit without rebuilding. Nothing is hidden behind `execute` that `prepare`
cannot give you.

Both return a `Result` (from `neverthrow`), never a thrown error:

```ts
const prepared = await placeOrder(client).prepare({ orderId, usdcAmount, ... });
if (prepared.isErr()) return showError(prepared.error);   // SdkError
const { txHash } = (await submit(prepared.value)).unwrapOr({ txHash: "" });
```

## The order lifecycle

```
placeOrder        user locks the stablecoin                       user signs
acceptOrder       merchant takes it, publishing their AID,        merchant signs
                  their encryption key and their order ceiling
setPaymentAddr    user attaches the shop's address, encrypted     user signs
                  to the merchant
confirmAndRelease user confirms the cash arrived AND the escrow   user signs
                  pays the merchant, in one transaction
```

Three user transactions and one merchant transaction. `confirmAndRelease` is
what collapsed the old four-step flow: there is no separate claim, no
dispute window on the happy path, and no relayer holding a key.

The other redeemers are the ways out:

| action | who | when |
| --- | --- | --- |
| `cancelUnaccepted` | user | nobody took the order |
| `markPaid` | merchant | they sent the cash and the user has gone quiet |
| `complete` | anyone | after `markPaid`'s dispute window, pays the merchant |
| `refund` | user | the merchant accepted and then did nothing |
| `raiseDispute` | either | freeze the escrow for the resolvers |
| `resolveDispute` | two of three resolvers | pay the buyer or the merchant, in full |
| `timeoutRefund` | anyone | 48 hours after a dispute nobody ruled on, back to the buyer |

`complete` checks no signature — the escrow can only reach the merchant
named in the datum, so who submits it is irrelevant. In practice the
merchant does, from their own wallet.

## Reading QR codes

```ts
const parsed = parseQr(text);   // null if it is not a payment QR we handle
```

UPI is a URI scheme; the other nine corridors are EMVCo merchant-presented
TLV, with the checksum verified. `parsed.checksumValid` is false on a bad
scan, and `parsed.confidence` says whether the payment-address extraction
for that rail has been checked against real payloads (`"verified"`) or is on
the common subtag convention (`"convention"`). Do not settle a
`"convention"` corridor until you have confirmed one.

## Pricing

```ts
const q = quote({
  fiatMinor: 50_000n,                  // ₹500.00
  minorPerMajor: minorPerMajor("INR"), // 100 — but 1 for VND and IDR
  localPerUsd: 94.262076,
  merchantSpreadBps: 200,
  protocolFeeBps: 50,
});
```

All bigint, and every component rounds up so the escrow is never short of
what the validator demands. `minorPerMajor` throws for a currency it has no
scale for rather than assuming hundredths — dong and rupiah are quoted
whole, and the difference is a factor of 100.

## Encrypting the shop's address

```ts
const { secretKeyHex, publicKeyHex } = generateEciesKeys(); // merchant, once
const blob = encryptForMerchant(shopAddress, publicKeyHex); // buyer
const shopAddress = decryptAsMerchant(blob, secretKeyHex);  // merchant
```

ECIES over secp256k1 with a fresh ephemeral key per message, so the same
address encrypts differently each time and orders to one shop are not
linkable by comparing datums. Authenticated: `decryptAsMerchant` throws on a
tampered ciphertext rather than returning something you might pay.

## Identity

CIP-0170 attestations, at metadata label 170 with the anyqr record at 1170.

```ts
const d = identityDigest(identity);                  // anchor this in the KEL
const meta = identityMetadata(identity, { sequence: "1" });
```

An ATTEST carries no signature. Authority is a **seal**: the controller
anchors the digest in their key event log at `sequence`, and a verifier
fetches that log and looks for it. So the order is forced — build the record,
take its digest, write the seal, then submit. `identityMetadata` refuses a
basic-prefix AID, which has no key event log and therefore no seal to point
at, and `checkAnchorConformance` reports what can be judged offline while
`unverifiableOffline()` names the three steps that cannot.

`aidFromKey` derives a valid KERI basic prefix from an Ed25519 key. It is a
real self-certifying identifier, and it is not sufficient for an
attestation — see `canCarrySeal`.

## Measurement

`messageMetadata` builds the CIP-20 tag every anyqr transaction carries
(label 674, tag `anyqr/1`), and `isAnyqrMessage` / `stepOfMessage` /
`orderIdOfMessage` read it back. The tag is attached inside the spend
builder with the step derived from the redeemer, so a transaction cannot be
untagged or mislabelled.

`aggregate` and `assessEpochs` turn indexed transactions into per-epoch
totals and score them against floors, excluding wallets you declare as your
own.

## Networks

```ts
const net = parseNetwork(process.env.CARDANO_NETWORK); // throws on anything unknown
blockfrostUrl(net); explorerTxUrl(net, hash); networkId(net);
```

`parseNetwork` never defaults. A typo in the environment should stop a
deployment, not quietly point it at a testnet.
