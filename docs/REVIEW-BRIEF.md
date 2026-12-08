# Independent security review: brief

anyqr lets a buyer pay any local QR code (UPI, Pix, QRIS and seven more) with a Cardano stablecoin. The buyer locks the stablecoin in an escrow, a merchant pays the shop in local currency, and the escrow releases the stablecoin to that merchant. This brief is for the two independent reviewers our Catalyst grant commits to. It says what to review, how to check that the code you read is the code on mainnet, and where we would like the most attention.

## Scope

Tag `review-v1`, directory `escrow/` (Aiken v1.1.23, stdlib v3.1.0, Plutus V3).

| File | What it is | Lines outside tests |
| --- | --- | --- |
| `validators/escrow.ak` | The escrow: a mint policy (the order token) and a spend validator with ten actions | 436 |
| `lib/qrpay/order_token.ak` | What the mint policy checks when an order is locked | 133 |
| `lib/qrpay/helpers.ak` | Payout, signature and continuing-output checks | 177 |
| `lib/qrpay/types.ak` | Datum, redeemer and parameter types | 167 |
| `validators/identity.ak` | A per-identity anchor thread (holds no user funds) | 164 |
| `lib/qrpay/identity_rules.ak` | The thread's rules | 126 |

The escrow holds user funds and matters most. The identity thread holds only min-ADA and its own token.

Out of scope: the TypeScript SDK (`sdk/`), the web app (`app/`), the off-chain dispute service. Point out anything in them you happen to see, but the report covers the contracts.

## Check that you are reading the live code

The escrow is parameterised, so the same source serves Preprod and mainnet:

```
cd escrow
aiken check        # 135 tests, all unit tests
aiken build        # writes plutus.json
cd .. && pnpm install
node scripts/verify-escrow-hash.mjs
```

`verify-escrow-hash.mjs` applies the parameters https://anyqr.cash/api/config publishes to your freshly built `plutus.json`, and checks that the result is the script at the mainnet address:

| | Mainnet |
| --- | --- |
| Escrow script hash | `29c70ce09dfad9ac82641a3c0a0736c2408eeaa52b0b38be1aa18c38` |
| Escrow address | `addr1wy5uwr8qnhadntyzvsdrczs8xmpyprh2554skw97r2sccwqajpw7v` |
| `fee_addr` | `78c9b42eefa3387239c8c94d1bcc7aabb7aa49a850ca6f4f37cd11a4` |
| `min_fee_bps` | 25 (0.25%) |
| Stablecoins | USDM `c48cbb3d5e57ed56e276bc45f99ab39abe94e6cd7ac39fb402da47ad.0014df105553444d`, USDCx `1f3aec8bfe7ea4fe14c5f121e2a92e301afe414147860d557cac7e34.5553444378` |
| Resolvers | `7c3bbe0b…`, `5d1babce…`, `55df308b…` (full keys from the config), threshold 2 |
| Identity thread hash (not parameterised) | `12f27fa8961630caddf6b22914d4cfadb62889e4366e946797199ba0` |

We ran this on a clean checkout of the tag and got the live hash.

## How an order moves

```
lock (mint token) ─► Placed ─Accept─► Accepted ─SetPaymentAddr─► Accepted
                       │                  │  ├─ConfirmAndRelease─► merchant paid, fee paid, token burned
                       │                  │  ├─MarkPaid─► Paid ─Complete (after dispute window)─► merchant paid
                       │                  │  │             └─ConfirmAndRelease─► merchant paid
                       │                  │  └─Refund (after complete deadline)─► buyer refunded
                       │                  └─RaiseDispute─► Disputed ─Resolve (2 of 3)─► buyer or merchant
                       │                                      └─TimeoutRefund (after 48h)─► buyer refunded
                       └─CancelUnaccepted─► buyer refunded
```

At lock, the mint policy (`opens_honestly`) checks the new datum: status `Placed`, no merchant yet, the fee address and the minimum fee from the parameters, the resolver set and threshold from the parameters, a listed stablecoin, `accept_deadline` in the future, `complete_deadline` after it, and the locked amount equal to the datum's. Every spend requires the order token on the input, so those checks bind for the order's whole life. Every action that ends an order burns the token. Every action that continues it mints nothing and keeps the token in the single continuing output.

| # | Action | Who signs | Allowed when | Must guarantee |
| --- | --- | --- | --- | --- |
| 0 | `Accept` | merchant | `Placed`, before `accept_deadline` | merchant is not the buyer, non-empty identity, declared ceiling covers the order, all other fields kept |
| 1 | `SetPaymentAddr` | buyer | `Accepted` | only `encrypted_payment_addr` changes |
| 2 | `MarkPaid` | buyer or merchant | `Accepted` | becomes `Paid`, dispute window 15–30 minutes from now |
| 3 | `Complete` | anyone | `Paid`, after the dispute window | merchant gets amount less fee, fee address gets the fee |
| 4 | `CancelUnaccepted` | buyer | `Placed` | buyer gets the full amount |
| 5 | `Refund` | buyer | `Accepted` only (never `Paid`), after `complete_deadline` | buyer gets the full amount |
| 6 | `RaiseDispute` | buyer or merchant | `Accepted` before `complete_deadline`, or `Paid` inside the dispute window | becomes `Disputed`, resolve deadline 48–49 hours from now |
| 7 | `Resolve` | 2 of the 3 resolvers | `Disputed` | the chosen side gets the full amount, no fee |
| 8 | `ConfirmAndRelease` | buyer | `Accepted` or `Paid` | merchant gets amount less fee, fee address gets the fee |
| 9 | `TimeoutRefund` | anyone | `Disputed`, after the resolve deadline | buyer gets the full amount |

## What should never happen

1. Stablecoin leaves the escrow to anyone but that order's buyer, its accepting merchant, or the fee address (fee share only).
2. A buyer locks an order with a fee, fee address, resolver set or coin other than the deployment's.
3. A merchant is paid without the buyer confirming, the dispute window passing, or 2 of the 3 resolvers ruling.
4. A buyer takes the money back after the merchant marked it paid, except through a dispute.
5. One signature counts twice towards the resolver threshold.
6. Funds get stuck: every non-terminal state has an exit that needs no cooperation from the other side (a deadline action), and any dispute can be closed within about 49 hours.
7. One transaction settles two orders against the same payout (double satisfaction).
8. A continuing action changes the amount, coin, buyer, deadlines or fee.

## Where we would like the most attention

These are questions, not known bugs:

- **Double satisfaction.** `pays_out` and `value_paid_to_pkh` sum every output to a key without tying it to one order. We rely on the mint rules: a terminal action burns exactly one token and nothing else may be minted, and continuing actions need exactly one output at the script. Please confirm that this rules out two orders in one transaction, including a terminal action combined with a continuing one.
- **`Resolve` has no deadline.** After the resolve deadline both `Resolve` and `TimeoutRefund` are valid, and whichever lands first wins.
- **Lock deadlines are only bounded from below.** The policy checks `accept_deadline > now` and `complete_deadline > accept_deadline`, with no upper bound (our app uses 10 and 30 minutes). A comment in `opens_honestly` reads as if a far-off deadline were refused; it is not. A buyer who sets far-off deadlines mostly delays their own refund, but they also lengthen the window in which `RaiseDispute` is allowed from `Accepted`.
- **Order ids are not forced unique.** The token's name is the order id the buyer chose, and nothing ties it to a spent input, so two orders can share an id and a token name. We believe the exact-burn rule keeps them from settling together; please check, and say whether ids should come from a consumed input.
- **Payouts match the payment key only.** `value_paid_to_pkh` accepts any address with the right payment key, whatever its stake credential.
- **The identity thread has no signature check.** Anyone can open the thread for an identifier first, and anyone can advance an existing thread with a new digest. No funds are at risk, but the thread is meant to say what an identity has anchored. Please assess the impact and whether a signature (or a key committed at opening) should be required.
- **Unused datum field.** `admin` is kept but no action consults it.
- **No property-based tests.** All 135 tests are unit tests.

## Trust assumptions

- The three resolver keys are held by the anyqr team today, and 2 of 3 sign a ruling. The contract enforces who may rule and where the money goes, not whether the ruling is right.
- **The contract does not verify a payment proof.** Our Catalyst plan described an on-chain check of the merchant's Reclaim zkTLS proof. Milestone 1 ships the fallback that plan allowed: the proof is checked off-chain, the resolvers rule on it, and the ruling transaction carries the evidence hash (or `no-evidence`) in its metadata. A Plutus script cannot read metadata, so only our service checks that line, not the contract. The 48-hour timeout means a dispute nobody rules on refunds the buyer.
- The fee address and parameters are fixed per deployment. Changing any of them gives a new address, and orders already placed settle under the old one.

## Bugs fixed before this review

- Buyers wrote their own datum (fee, deadlines): fixed by the order token and its lock checks.
- A buyer could refund after the merchant marked an order paid: `Refund` is now `Accepted` only.
- The dispute window was 60 seconds: now 15 to 30 minutes.
- A dispute had one exit, a single admin key: now 2 of 3 resolvers, plus `TimeoutRefund`.
- Duplicate resolver keys could pass a threshold with one signature: refused at lock and counted distinct at `Resolve`.
- The mint policy failed on burns ("unexpected empty list"): burns are left to the spend side.
- A wallet could accept its own order: refused.

## What we ask for

- A written report listing each finding with a severity, the scenario, and a suggested fix.
- After we fix the findings, a short follow-up confirming each fix (or saying it falls short).
- Permission to publish both reports, with your name, in `docs/audits/` and in our Catalyst milestone report.

The two reviews are independent: please don't share findings with the other reviewer before both reports are in. Send questions by reply to the message that brought you this brief.
