//// QRPay escrow validator.
////
//// Each order lives at its own UTXO of this validator. The datum is an
//// `Order`, the redeemer an `Action`. Every state transition either:
//// (a) produces a continuing output at the same address with an updated
////     datum and preserved escrow value, or
//// (b) releases the escrowed USDC to a specific party (user or merchant)
////     and terminates the order.

use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{
  PolicyId, Value, from_asset, from_lovelace, merge, quantity_of,
}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use qrpay/helpers.{
  count_signed, find_continuing_output, keeps_resolve_deadline, lower_bound,
  pays_out, preserves_escrow, signed_by, sole_script_input, upper_bound,
  value_paid_to_pkh,
}
use qrpay/order_token.{
  burns_one, holds_token, input_holds_token, mints_nothing, mints_one,
  opens_honestly, token_name,
}
use qrpay/types.{
  Accept, Accepted, Action, CancelUnaccepted, Complete, ConfirmAndRelease,
  Disputed, MarkPaid, Order, Paid, Placed, RaiseDispute, Refund, Resolve,
  SetPaymentAddr, Settlement, Stablecoin, TimeoutRefund,
}

/// The escrow, parameterised by where the protocol fee goes and the least
/// it may be.
///
/// PARAMETERS, NOT CONSTANTS. Compiling the fee address into the source
/// would mean the script that gets audited is not the script that gets
/// deployed — a mainnet address chosen later would require an edit and a
/// re-read. As parameters they are applied when the script is deployed, so
/// one audited validator serves Preprod and mainnet, and changing the fee
/// produces a new address while orders already placed keep settling under
/// the one they were placed with.
validator escrow(
  fee_addr: VerificationKeyHash,
  min_fee_bps: Int,
  settlement: Settlement,
) {
  /// Lock an order: mint its token and let the policy read the datum.
  ///
  /// This is the only moment the chain can check a datum being CREATED.
  /// Paying into a script address does not run the script, which is why
  /// the buyer used to be able to write their own fee and deadlines and
  /// have the validator enforce them later.
  mint(_redeemer: Void, policy: PolicyId, tx: Transaction) {
    // A BURN IS NOT A LOCK. When an order ends there is no output at this
    // address — that is what ending means — so the lock checks below would
    // fail on an empty list. That is exactly how the live flow broke:
    // "failed script execution Mint[0] unexpected empty list".
    //
    // A burn needs no checks here, because the token lives ONLY at this
    // script's address: to burn one you must spend the order it belongs
    // to, and that branch already requires `burns_one`. The spend
    // validator governs burns; this handler governs locks.
    expect [Pair(_n, qty)] = dict.to_pairs(assets.tokens(tx.mint, policy))
    if qty < 0 {
      True
    } else {
      let script_addr = Address {
        payment_credential: Script(policy),
        stake_credential: None,
      }
      expect [locked] = list.filter(
        tx.outputs,
        fn(o) { o.address == script_addr },
      )
      expect InlineDatum(data) = locked.datum
      expect order: Order = data
      and {
        mints_one(tx.mint, policy, token_name(order))?,
        (quantity_of(locked.value, policy, token_name(order)) == 1)?,
        opens_honestly(
          order,
          fee_addr,
          min_fee_bps,
          settlement,
          upper_bound(tx.validity_range),
          locked.value,
        )?,
      }
    }
  }

  spend(
    datum_opt: Option<Order>,
    action: Action,
    utxo_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(order) = datum_opt
    let signers = tx.extra_signatories

    // Locate the input we are spending so we can find its address for
    // continuing-output checks.
    expect Some(own_input) = list.find(
      tx.inputs,
      fn(i) { i.output_reference == utxo_ref },
    )
    let own_address: Address = own_input.output.address

    // THE TOKEN IS THE WHOLE POINT. The policy checked this order's datum
    // when it was minted; requiring the token here is what makes those
    // checks bind for the rest of the order's life. Without it a buyer
    // could lock funds at this address with any datum they liked and no
    // token at all, then spend them under rules the policy never saw.
    expect Script(own_policy) = own_address.payment_credential
    let token = token_name(order)
    expect input_holds_token(own_input, own_policy, token)?
    // ONE ORDER PER TRANSACTION, on every branch, terminal or continuing.
    // Each branch below checks the outputs as if its order were alone, so
    // two orders spent together could share one payout or one continuing
    // output while the second escrow went elsewhere (review-v1, F-02).
    expect sole_script_input(tx.inputs, own_policy)?

    when action is {
      // --- merchant claims the order ------------------------------------
      Accept { merchant, merchant_pubkey, merchant_aid, max_order_usdc } -> {
        // The order continues, so nothing is minted or burned — the token
        // travels in the continuing output.
        expect mints_nothing(tx.mint)?
        expect order.status == Placed
        expect signed_by(signers, merchant)
        // Nobody settles their own order. One wallet on both sides moves
        // nothing anywhere: it is a trade that exists only to be counted,
        // and adoption here is counted from these transactions.
        expect merchant != order.user
        // Must be before accept_deadline however late the transaction
        // lands, so the UPPER bound. The lower one let a backdated range
        // accept after the deadline (review-v1, F-01).
        expect upper_bound(tx.validity_range) < order.accept_deadline
        // An identity is required to take an order: the AID is what ties
        // a trade to something a buyer can check, and an empty one would
        // make the field decorative.
        expect merchant_aid != #""
        // The ceiling the merchant declares has to actually admit this
        // order, or accepting it means nothing.
        expect max_order_usdc >= order.usdc_amount
        // continuing output with updated datum
        let cont = find_continuing_output(tx.outputs, own_address)
        expect InlineDatum(new_data) = cont.datum
        expect new_order: Order = new_data
        and {
          // The token travels with the escrow. Without this a merchant
          // could move it out on a continuing branch, leaving a UTxO the
          // spend prologue refuses — the escrow locked for good.
          holds_token(cont, own_policy, token)?,
          preserves_escrow(cont, order, new_order),
          new_order.status == Accepted,
          new_order.merchant == Some(merchant),
          new_order.merchant_pubkey == merchant_pubkey,
          new_order.merchant_aid == Some(merchant_aid),
          new_order.max_order_usdc == Some(max_order_usdc),
          // dispute deadline is set later when MarkPaid runs
          new_order.dispute_deadline == order.dispute_deadline,
          // encrypted_payment_addr is preserved as empty for now
          new_order.encrypted_payment_addr == order.encrypted_payment_addr,
          keeps_resolve_deadline(order, new_order),
        }
      }

      // --- user attaches encrypted payment address ----------------------
      SetPaymentAddr { encrypted } -> {
        // The order continues, so nothing is minted or burned — the token
        // travels in the continuing output.
        expect mints_nothing(tx.mint)?
        expect order.status == Accepted
        expect signed_by(signers, order.user)
        let cont = find_continuing_output(tx.outputs, own_address)
        expect InlineDatum(new_data) = cont.datum
        expect new_order: Order = new_data
        and {
          // The token travels with the escrow. Without this a merchant
          // could move it out on a continuing branch, leaving a UTxO the
          // spend prologue refuses — the escrow locked for good.
          holds_token(cont, own_policy, token)?,
          preserves_escrow(cont, order, new_order),
          new_order.status == Accepted,
          new_order.merchant == order.merchant,
          new_order.merchant_pubkey == order.merchant_pubkey,
          new_order.merchant_aid == order.merchant_aid,
          new_order.max_order_usdc == order.max_order_usdc,
          new_order.encrypted_payment_addr == encrypted,
          new_order.dispute_deadline == order.dispute_deadline,
          keeps_resolve_deadline(order, new_order),
        }
      }

      // --- merchant signals the fiat leg complete ------------------------
      // Since ConfirmAndRelease exists, a present user never comes through
      // here: this is the path for a user who has gone quiet after the
      // merchant sent the cash. The dispute window is therefore the only
      // thing protecting a user from a merchant who claims to have paid
      // and has not — so it has a floor long enough for a person to
      // notice and act, which 60 seconds was not.
      MarkPaid -> {
        // The order continues, so nothing is minted or burned — the token
        // travels in the continuing output.
        expect mints_nothing(tx.mint)?
        expect (order.status == Accepted)?
        expect Some(m) = order.merchant
        expect (signed_by(signers, order.user) || signed_by(signers, m))?
        let earliest = lower_bound(tx.validity_range)
        let latest = upper_bound(tx.validity_range)
        let cont = find_continuing_output(tx.outputs, own_address)
        expect InlineDatum(new_data) = cont.datum
        expect new_order: Order = new_data
        and {
          // MarkPaid continues too: the token must stay with the escrow.
          holds_token(cont, own_policy, token)?,
          preserves_escrow(cont, order, new_order)?,
          (new_order.status == Paid)?,
          (new_order.merchant == order.merchant)?,
          (new_order.merchant_pubkey == order.merchant_pubkey)?,
          (new_order.merchant_aid == order.merchant_aid)?,
          (new_order.max_order_usdc == order.max_order_usdc)?,
          (new_order.encrypted_payment_addr == order.encrypted_payment_addr)?,
          // At least 15 minutes after the latest this can land, so the
          // buyer's window is real however the range is set: from the
          // lower bound, a backdated range wrote a window that had already
          // closed (review-v1, F-01).
          (new_order.dispute_deadline >= latest + 900_000)?,
          // Capped at 30 minutes from the earliest it can land. It was 24
          // hours, which left a merchant's float parked for a day on an
          // order the buyer had gone quiet on. The floor of 15 minutes is
          // what protects a buyer who has not spoken yet; the ceiling is
          // what lets a merchant recycle capital, which is the only reason
          // they run a desk at all.
          (new_order.dispute_deadline <= earliest + 1_800_000)?,
          keeps_resolve_deadline(order, new_order)?,
        }
      }

      // --- USDC released to merchant after dispute window ----------------
      // No signature required: anyone (in practice our server bot) may
      // trigger the release, because the escrowed USDC can only go to
      // the merchant and only after the dispute deadline. This is what
      // makes the release automatic — no wallet popup for the merchant.
      Complete -> {
        // The order ends here, so its token ends with it: a token that
        // outlived its order would be a name with nothing behind it.
        expect burns_one(tx.mint, own_policy, token)?
        expect order.status == Paid
        expect Some(m) = order.merchant
        // must be after dispute_deadline
        expect lower_bound(tx.validity_range) > order.dispute_deadline
        // the merchant takes their share and the fee address takes the fee
        pays_out(tx.outputs, order, m)
      }

      // --- user cancels before merchant accepts --------------------------
      CancelUnaccepted -> {
        // The order ends here, so its token ends with it: a token that
        // outlived its order would be a name with nothing behind it.
        expect burns_one(tx.mint, own_policy, token)?
        expect order.status == Placed
        expect signed_by(signers, order.user)
        let received = value_paid_to_pkh(
          tx.outputs,
          order.user,
          order.usdc_policy,
          order.usdc_name,
        )
        received >= order.usdc_amount
      }

      // --- user force-refunds after a no-show merchant -------------------
      //
      // ACCEPTED ONLY. This used to accept `Paid` as well, once the
      // complete deadline had passed — which let a buyer take their money
      // back AFTER the merchant had already sent the cash to the shop.
      // The merchant's only protection was that the relayer usually
      // released first, which is a race, not a rule.
      //
      // A buyer who believes a merchant marked paid falsely is not left
      // without recourse: they escalate inside the dispute window, and an
      // unresolved dispute refunds them automatically after 48 hours. The
      // difference is that the merchant gets to answer first, which is the
      // whole point of marking paid.
      Refund -> {
        // The order ends here, so its token ends with it: a token that
        // outlived its order would be a name with nothing behind it.
        expect burns_one(tx.mint, own_policy, token)?
        expect (order.status == Accepted)?
        expect signed_by(signers, order.user)
        // Only once the merchant has had their window to act.
        expect (lower_bound(tx.validity_range) > order.complete_deadline)?
        let received = value_paid_to_pkh(
          tx.outputs,
          order.user,
          order.usdc_policy,
          order.usdc_name,
        )
        received >= order.usdc_amount
      }

      // --- either party escalates ---------------------------------------
      // Escalation is bounded in time and starts a clock. It used to be
      // neither: a dispute could be raised at any moment the order was
      // open, and once raised the order could only move if the admin
      // signed. Both are fixed here.
      RaiseDispute -> {
        // The order continues, so nothing is minted or burned — the token
        // travels in the continuing output.
        expect mints_nothing(tx.mint)?
        expect Some(m) = order.merchant
        expect signed_by(signers, order.user) || signed_by(signers, m)
        let earliest = lower_bound(tx.validity_range)
        let latest = upper_bound(tx.validity_range)
        // Only valid mid-flight, and only inside the window that belongs
        // to this state. From Paid that is the dispute window, because
        // after it the merchant may already have been paid and there is
        // nothing left to freeze. From Accepted it is the complete
        // deadline, so a merchant who sent the cash can still escalate
        // before the buyer force-refunds.
        //
        // "Still inside" is the UPPER bound. Read from the lower one, a
        // buyer backdated the range, disputed long after the merchant had
        // paid, and wrote a resolve deadline already past, so the timeout
        // refunded them at once (review-v1, F-01).
        expect or {
            order.status == Accepted && latest <= order.complete_deadline,
            order.status == Paid && latest <= order.dispute_deadline,
          }
        let cont = find_continuing_output(tx.outputs, own_address)
        expect InlineDatum(new_data) = cont.datum
        expect new_order: Order = new_data
        and {
          // The token travels with the escrow. Without this a merchant
          // could move it out on a continuing branch, leaving a UTxO the
          // spend prologue refuses — the escrow locked for good.
          holds_token(cont, own_policy, token)?,
          preserves_escrow(cont, order, new_order),
          new_order.status == Disputed,
          new_order.merchant == order.merchant,
          new_order.merchant_pubkey == order.merchant_pubkey,
          new_order.merchant_aid == order.merchant_aid,
          new_order.max_order_usdc == order.max_order_usdc,
          new_order.encrypted_payment_addr == order.encrypted_payment_addr,
          new_order.dispute_deadline == order.dispute_deadline,
          // 48 hours for the dispute to be resolved, after which the
          // buyer is refunded by TimeoutRefund. Bounded on BOTH sides
          // because each side would game a different one: a later
          // deadline suits a merchant hunting for a proof, an earlier
          // one suits a buyer who wants their money back. The floor counts
          // from the latest this can land and the ceiling from the
          // earliest, so neither side can move it by choosing the range;
          // the hour between them is the room a real range needs.
          (new_order.resolve_deadline >= latest + 172_800_000)?,
          (new_order.resolve_deadline <= earliest + 176_400_000)?,
        }
      }

      // --- user confirms the cash arrived; escrow pays out at once -------
      // The happy path, and the only release the user pays for. Nothing is
      // held back for a dispute window because the user signing this IS the
      // confirmation a window would have waited for; the window only ever
      // protected a user who had not spoken yet (see MarkPaid). Collapsing
      // the two means three transactions per order instead of four, and no
      // relayer holding a key to close the fourth.
      //
      // Valid from Accepted (the user confirms first) and from Paid (the
      // merchant claimed the fiat leg was done and the user now agrees,
      // short-circuiting the remaining window). Disputed is excluded: once
      // escalated, only the admin moves the funds.
      ConfirmAndRelease -> {
        // The order ends here, so its token ends with it: a token that
        // outlived its order would be a name with nothing behind it.
        expect burns_one(tx.mint, own_policy, token)?
        expect or {
            order.status == Accepted,
            order.status == Paid,
          }
        expect Some(m) = order.merchant
        expect signed_by(signers, order.user)
        pays_out(tx.outputs, order, m)
      }

      // --- admin resolves a dispute -------------------------------------
      // No fee is taken here. An order that needed arbitration has not
      // earned anyqr a cut, and paying the winner in full keeps the branch
      // a single unambiguous transfer. On a merchant win that means they
      // receive the fee portion too, which is a rounding-scale overpay and
      // never a loss to the user.
      Resolve { to_merchant } -> {
        // The order ends, so its token ends with it, as on every other
        // terminal branch. Left unburned, the token could be re-locked
        // under a datum the minting policy never saw — and a token at this
        // address is exactly what vouches for a datum.
        expect burns_one(tx.mint, own_policy, token)?
        expect order.status == Disputed
        // A threshold of DISTINCT resolvers, not one admin key. The old
        // single signature was one point of failure for a wrong decision;
        // `admin` is no longer consulted at all, so holding it alone
        // settles nothing.
        expect order.resolver_threshold >= 1
        expect
          count_signed(signers, order.resolvers) >= order.resolver_threshold
        let target = if to_merchant {
          expect Some(m) = order.merchant
          m
        } else {
          order.user
        }
        let received = value_paid_to_pkh(
          tx.outputs,
          target,
          order.usdc_policy,
          order.usdc_name,
        )
        received >= order.usdc_amount
      }

      // --- an unresolved dispute times out, and the buyer is refunded ---
      // No signature, exactly as Complete takes none: the escrow can go
      // to one party only, and only after a deadline has passed, so there
      // is nothing for a signature to protect. Anyone may push it — in
      // practice whoever is watching, usually the buyer's own app.
      //
      // This is the branch that makes "worst case is delay, not loss"
      // true. Without it a Disputed order had exactly one exit, Resolve,
      // signed by a single admin key: lose that key, or simply fail to
      // act, and the money stayed in the script forever.
      TimeoutRefund -> {
        // The order ends here, so its token ends with it: a token that
        // outlived its order would be a name with nothing behind it.
        expect burns_one(tx.mint, own_policy, token)?
        expect (order.status == Disputed)?
        expect (lower_bound(tx.validity_range) > order.resolve_deadline)?
        let received = value_paid_to_pkh(
          tx.outputs,
          order.user,
          order.usdc_policy,
          order.usdc_name,
        )
        // The full amount, no fee: an order that needed arbitration and
        // did not get it has earned anyqr nothing.
        (received >= order.usdc_amount)?
      }
    }
  }

  else(_ctx) {
    fail @"escrow validator does not accept other script purposes"
  }
}

// ============================================================================
// Tests
// ============================================================================

const t_usdc_policy: ByteArray = #"aaaa"

const t_usdc_name: ByteArray = #"55534443"

const t_user_pkh: ByteArray =
  #"11111111111111111111111111111111111111111111111111111111"

const t_merchant_pkh: ByteArray =
  #"22222222222222222222222222222222222222222222222222222222"

const t_admin_pkh: ByteArray =
  #"33333333333333333333333333333333333333333333333333333333"

/// A second and third resolver, so every fixture exercises a real 2-of-3
/// rather than a threshold of one wearing a list.
const t_admin2_pkh: ByteArray =
  #"44444444444444444444444444444444444444444444444444444444"

const t_admin3_pkh: ByteArray =
  #"55555555555555555555555555555555555555555555555555555555"

const t_merchant_pubkey: ByteArray =
  #"0403040304030403040304030403040304030403040304030403040304030403"

const t_escrow_hash: ByteArray =
  #"9999999999999999999999999999999999999999999999999999999999999999"

const t_fee_pkh: ByteArray =
  #"44444444444444444444444444444444444444444444444444444444"

/// A CESR qb64 AID as ASCII bytes — 44 characters, code E.
const t_merchant_aid: ByteArray = "EGQ3s6w4RlEz_7Y7dSc6jbVIxVhGXXnbA_01nGzVvZ2F"

/// The deployment's settlement, matching `t_base_order`.
fn t_settlement() -> Settlement {
  Settlement {
    stablecoins: [
      Stablecoin { policy: t_usdc_policy, name: t_usdc_name },
      Stablecoin { policy: t_usdcx_policy, name: t_usdcx_name },
    ],
    resolvers: [t_admin_pkh, t_admin2_pkh, t_admin3_pkh],
    resolver_threshold: 2,
  }
}

/// A second listed stablecoin, as USDCx sits beside USDM.
const t_usdcx_policy: ByteArray = #"cccc"

const t_usdcx_name: ByteArray = #"5553444378"

fn t_escrow_addr() -> Address {
  Address { payment_credential: Script(t_escrow_hash), stake_credential: None }
}

fn t_base_order() -> Order {
  Order {
    order_id: #"deadbeef",
    user: t_user_pkh,
    merchant: None,
    merchant_pubkey: #"",
    usdc_policy: t_usdc_policy,
    usdc_name: t_usdc_name,
    usdc_amount: 1_000_000,
    fiat_currency: "INR",
    fiat_amount: 850_000,
    encrypted_payment_addr: #"",
    status: Placed,
    accept_deadline: 2_000_000,
    complete_deadline: 5_000_000,
    dispute_deadline: 0,
    admin: t_admin_pkh,
    merchant_aid: None,
    max_order_usdc: None,
    fee_bps: 0,
    fee_addr: t_fee_pkh,
    resolve_deadline: 0,
    resolvers: [t_admin_pkh, t_admin2_pkh, t_admin3_pkh],
    resolver_threshold: 2,
  }
}

fn t_escrow_utxo(order: Order) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: #"cafe",
      output_index: 0,
    },
    output: Output {
      address: t_escrow_addr(),
      value: merge(
        merge(
          from_lovelace(2_000_000),
          from_asset(order.usdc_policy, order.usdc_name, order.usdc_amount),
        ),
        // Every real escrow UTxO carries its order token; a fixture
        // without one is testing a state that cannot exist.
        from_asset(t_escrow_hash, order.order_id, 1),
      ),
      datum: InlineDatum(order),
      reference_script: None,
    },
  }
}

fn t_continuing_output(new_order: Order) -> Output {
  Output {
    address: t_escrow_addr(),
    value: merge(
      merge(
        from_lovelace(2_000_000),
        from_asset(
          new_order.usdc_policy,
          new_order.usdc_name,
          new_order.usdc_amount,
        ),
      ),
      from_asset(t_escrow_hash, new_order.order_id, 1),
    ),
    datum: InlineDatum(new_order),
    reference_script: None,
  }
}

/// A terminal branch burns the order's token, so its fixtures must too.
fn t_burn(order: Order) -> Value {
  from_asset(t_escrow_hash, order.order_id, -1)
}

fn t_payout(pkh: ByteArray, amount: Int) -> Output {
  Output {
    address: Address {
      payment_credential: VerificationKey(pkh),
      stake_credential: None,
    },
    value: from_asset(t_usdc_policy, t_usdc_name, amount),
    datum: NoDatum,
    reference_script: None,
  }
}

test accept_happy_path() {
  let order = t_base_order()
  let new_order = Order {
    ..order,
    merchant: Some(t_merchant_pkh),
    merchant_pubkey: t_merchant_pubkey,
    merchant_aid: Some(t_merchant_aid),
    max_order_usdc: Some(1_000_000),
    status: Accepted,
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_continuing_output(new_order)],
    extra_signatories: [t_merchant_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Accept {
      merchant: t_merchant_pkh,
      merchant_pubkey: t_merchant_pubkey,
      merchant_aid: t_merchant_aid,
      max_order_usdc: 1_000_000,
    },
    input.output_reference,
    tx,
  )
}

test accept_fails_without_merchant_signature() fail {
  let order = t_base_order()
  let new_order = Order {
    ..order,
    merchant: Some(t_merchant_pkh),
    merchant_pubkey: t_merchant_pubkey,
    merchant_aid: Some(t_merchant_aid),
    max_order_usdc: Some(1_000_000),
    status: Accepted,
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_continuing_output(new_order)],
    extra_signatories: [],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Accept {
      merchant: t_merchant_pkh,
      merchant_pubkey: t_merchant_pubkey,
      merchant_aid: t_merchant_aid,
      max_order_usdc: 1_000_000,
    },
    input.output_reference,
    tx,
  )
}

test accept_fails_after_deadline() fail {
  let order = t_base_order()
  let new_order = Order {
    ..order,
    merchant: Some(t_merchant_pkh),
    merchant_pubkey: t_merchant_pubkey,
    merchant_aid: Some(t_merchant_aid),
    max_order_usdc: Some(1_000_000),
    status: Accepted,
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_continuing_output(new_order)],
    extra_signatories: [t_merchant_pkh],
    validity_range: interval.between(3_000_000, 3_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Accept {
      merchant: t_merchant_pkh,
      merchant_pubkey: t_merchant_pubkey,
      merchant_aid: t_merchant_aid,
      max_order_usdc: 1_000_000,
    },
    input.output_reference,
    tx,
  )
}

test cancel_unaccepted_happy_path() {
  let order = t_base_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_user_pkh, order.usdc_amount)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    CancelUnaccepted,
    input.output_reference,
    tx,
  )
}

test cancel_fails_if_accepted() fail {
  let order = Order {
    ..t_base_order(),
    status: Accepted,
    merchant: Some(t_merchant_pkh),
    merchant_pubkey: t_merchant_pubkey,
    merchant_aid: Some(t_merchant_aid),
    max_order_usdc: Some(1_000_000),
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_user_pkh, order.usdc_amount)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    CancelUnaccepted,
    input.output_reference,
    tx,
  )
}

test mark_paid_happy_path() {
  let order = Order {
    ..t_base_order(),
    status: Accepted,
    merchant: Some(t_merchant_pkh),
    merchant_pubkey: t_merchant_pubkey,
    merchant_aid: Some(t_merchant_aid),
    max_order_usdc: Some(1_000_000),
  }
  let paid = Order {
    ..order,
    status: Paid,
    // the floor is now 15 minutes, not 60 seconds
    dispute_deadline: 1_500_000 + 900_000,
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_continuing_output(paid)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_500_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    MarkPaid,
    input.output_reference,
    tx,
  )
}

test complete_happy_path() {
  let order = Order {
    ..t_base_order(),
    status: Paid,
    merchant: Some(t_merchant_pkh),
    merchant_pubkey: t_merchant_pubkey,
    merchant_aid: Some(t_merchant_aid),
    max_order_usdc: Some(1_000_000),
    dispute_deadline: 3_000_000,
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    extra_signatories: [t_merchant_pkh],
    validity_range: interval.between(4_000_000, 4_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Complete,
    input.output_reference,
    tx,
  )
}

test complete_fails_before_dispute_deadline() fail {
  let order = Order {
    ..t_base_order(),
    status: Paid,
    merchant: Some(t_merchant_pkh),
    merchant_pubkey: t_merchant_pubkey,
    merchant_aid: Some(t_merchant_aid),
    max_order_usdc: Some(1_000_000),
    dispute_deadline: 3_000_000,
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    extra_signatories: [t_merchant_pkh],
    validity_range: interval.between(2_500_000, 2_600_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Complete,
    input.output_reference,
    tx,
  )
}

test complete_fails_underpaid() fail {
  let order = Order {
    ..t_base_order(),
    status: Paid,
    merchant: Some(t_merchant_pkh),
    merchant_pubkey: t_merchant_pubkey,
    merchant_aid: Some(t_merchant_aid),
    max_order_usdc: Some(1_000_000),
    dispute_deadline: 3_000_000,
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount - 1)],
    extra_signatories: [t_merchant_pkh],
    validity_range: interval.between(4_000_000, 4_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Complete,
    input.output_reference,
    tx,
  )
}

// ----------------------------------------------------------------------------
// ConfirmAndRelease — the merged happy path
// ----------------------------------------------------------------------------

fn t_accepted_order() -> Order {
  Order {
    ..t_base_order(),
    status: Accepted,
    merchant: Some(t_merchant_pkh),
    merchant_pubkey: t_merchant_pubkey,
    merchant_aid: Some(t_merchant_aid),
    max_order_usdc: Some(1_000_000),
  }
}

/// An accepted order carrying a protocol fee, for the payout tests.
fn t_fee_order(bps: Int) -> Order {
  Order { ..t_accepted_order(), fee_bps: bps }
}

test confirm_and_release_happy_path() {
  let order = t_accepted_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    ConfirmAndRelease,
    input.output_reference,
    tx,
  )
}

/// The user may also confirm after the merchant already claimed the fiat leg
/// was done, which cuts the remaining dispute window short.
test confirm_and_release_from_paid() {
  let order = Order {
    ..t_accepted_order(),
    status: Paid,
    dispute_deadline: 9_000_000,
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    ConfirmAndRelease,
    input.output_reference,
    tx,
  )
}

/// Nobody but the user can release early — this is the whole reason the
/// branch is safe without a dispute window.
test confirm_and_release_fails_without_user_signature() fail {
  let order = t_accepted_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    extra_signatories: [t_merchant_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    ConfirmAndRelease,
    input.output_reference,
    tx,
  )
}

test confirm_and_release_fails_underpaid() fail {
  let order = t_accepted_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount - 1)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    ConfirmAndRelease,
    input.output_reference,
    tx,
  )
}

/// A signed user cannot redirect the escrow back to themselves: the payout
/// has to reach the merchant named in the datum.
test confirm_and_release_fails_paying_user() fail {
  let order = t_accepted_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_user_pkh, order.usdc_amount)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    ConfirmAndRelease,
    input.output_reference,
    tx,
  )
}

/// No merchant has accepted yet, so there is nobody to pay.
test confirm_and_release_fails_when_placed() fail {
  let order = t_base_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    ConfirmAndRelease,
    input.output_reference,
    tx,
  )
}

/// Once escalated, only the admin moves the funds.
test confirm_and_release_fails_when_disputed() fail {
  let order = Order { ..t_accepted_order(), status: Disputed }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    ConfirmAndRelease,
    input.output_reference,
    tx,
  )
}

// ----------------------------------------------------------------------------
// SetPaymentAddr
// ----------------------------------------------------------------------------

const t_ciphertext: ByteArray = #"c0ffee0102030405"

test set_payment_addr_happy_path() {
  let order = t_accepted_order()
  let new_order = Order { ..order, encrypted_payment_addr: t_ciphertext }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_continuing_output(new_order)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    SetPaymentAddr { encrypted: t_ciphertext },
    input.output_reference,
    tx,
  )
}

/// Only the user knows the shop QR, so only the user may attach it.
test set_payment_addr_fails_without_user_signature() fail {
  let order = t_accepted_order()
  let new_order = Order { ..order, encrypted_payment_addr: t_ciphertext }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_continuing_output(new_order)],
    extra_signatories: [t_merchant_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    SetPaymentAddr { encrypted: t_ciphertext },
    input.output_reference,
    tx,
  )
}

/// There is no merchant pubkey to encrypt to until someone has accepted.
test set_payment_addr_fails_if_not_accepted() fail {
  let order = t_base_order()
  let new_order = Order { ..order, encrypted_payment_addr: t_ciphertext }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_continuing_output(new_order)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    SetPaymentAddr { encrypted: t_ciphertext },
    input.output_reference,
    tx,
  )
}

/// The value-preserving invariant: attaching an address must not skim the
/// escrow on the way through.
test set_payment_addr_fails_if_escrow_drained() fail {
  let order = t_accepted_order()
  let new_order = Order {
    ..order,
    encrypted_payment_addr: t_ciphertext,
    usdc_amount: order.usdc_amount - 1,
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_continuing_output(new_order)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    SetPaymentAddr { encrypted: t_ciphertext },
    input.output_reference,
    tx,
  )
}

// ----------------------------------------------------------------------------
// Refund — the user's escape from a merchant who accepted and vanished
// ----------------------------------------------------------------------------

test refund_happy_path_after_complete_deadline() {
  let order = t_accepted_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_user_pkh, order.usdc_amount)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(6_000_000, 6_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Refund,
    input.output_reference,
    tx,
  )
}

test refund_fails_before_complete_deadline() fail {
  let order = t_accepted_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_user_pkh, order.usdc_amount)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(3_000_000, 3_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Refund,
    input.output_reference,
    tx,
  )
}

/// INVERTED, deliberately. This test used to assert that a buyer COULD
/// refund from Paid once the complete deadline passed — and that was the
/// hole: the merchant has sent cash to the shop by then, and the buyer
/// could take the escrow back anyway. The merchant's only protection was
/// that the relayer usually released first, which is a race, not a rule.
///
/// It is kept rather than deleted because the behaviour it describes is
/// exactly what must never come back. A buyer who thinks the merchant
/// lied escalates instead, and an unresolved dispute refunds them after
/// 48 hours — see timeout_refund_pays_the_buyer_with_no_signature.
test refund_fails_from_paid_even_after_the_deadline() fail {
  let order = Order {
    ..t_accepted_order(),
    status: Paid,
    dispute_deadline: 4_000_000,
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_user_pkh, order.usdc_amount)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(6_000_000, 6_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Refund,
    input.output_reference,
    tx,
  )
}

test refund_fails_without_user_signature() fail {
  let order = t_accepted_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_user_pkh, order.usdc_amount)],
    extra_signatories: [t_merchant_pkh],
    validity_range: interval.between(6_000_000, 6_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Refund,
    input.output_reference,
    tx,
  )
}

/// A refund pays the user. It is not a second route to the merchant.
test refund_fails_paying_merchant() fail {
  let order = t_accepted_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(6_000_000, 6_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Refund,
    input.output_reference,
    tx,
  )
}

// ----------------------------------------------------------------------------
// RaiseDispute — freezes the escrow for the admin
// ----------------------------------------------------------------------------

test raise_dispute_by_user() {
  let order = t_accepted_order()
  // The range below is [1_000_000, 1_500_000], so the clock lands 48h
  // after the latest the transaction can land. RaiseDispute is the one
  // branch allowed to move it.
  let new_order = Order {
    ..order,
    status: Disputed,
    resolve_deadline: 1_500_000 + 172_800_000,
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_continuing_output(new_order)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    RaiseDispute,
    input.output_reference,
    tx,
  )
}

test raise_dispute_by_merchant_from_paid() {
  let order = Order {
    ..t_accepted_order(),
    status: Paid,
    dispute_deadline: 3_000_000,
  }
  let new_order = Order {
    ..order,
    status: Disputed,
    resolve_deadline: 1_500_000 + 172_800_000,
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_continuing_output(new_order)],
    extra_signatories: [t_merchant_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    RaiseDispute,
    input.output_reference,
    tx,
  )
}

/// Nothing is in flight before a merchant accepts, so there is nothing to
/// escalate.
test raise_dispute_fails_when_placed() fail {
  let order = t_base_order()
  let new_order = Order { ..order, status: Disputed }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_continuing_output(new_order)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    RaiseDispute,
    input.output_reference,
    tx,
  )
}

/// A third party cannot freeze somebody else's order.
test raise_dispute_fails_without_party_signature() fail {
  let order = t_accepted_order()
  let new_order = Order { ..order, status: Disputed }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_continuing_output(new_order)],
    extra_signatories: [t_admin_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    RaiseDispute,
    input.output_reference,
    tx,
  )
}

// ----------------------------------------------------------------------------
// Resolve — the only branch the admin key can reach
// ----------------------------------------------------------------------------

fn t_disputed_order() -> Order {
  Order {
    ..t_accepted_order(),
    status: Disputed,
    dispute_deadline: 3_000_000,
    // The clock RaiseDispute would have set. Resolve ignores it; the
    // timeout tests below depend on it.
    resolve_deadline: 173_800_000,
  }
}

test resolve_to_merchant() {
  let order = t_disputed_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    mint: t_burn(order),
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    extra_signatories: [t_admin_pkh, t_admin2_pkh],
    validity_range: interval.between(4_000_000, 4_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Resolve { to_merchant: True },
    input.output_reference,
    tx,
  )
}

test resolve_to_user() {
  let order = t_disputed_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    mint: t_burn(order),
    outputs: [t_payout(t_user_pkh, order.usdc_amount)],
    extra_signatories: [t_admin_pkh, t_admin2_pkh],
    validity_range: interval.between(4_000_000, 4_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Resolve { to_merchant: False },
    input.output_reference,
    tx,
  )
}

/// The admin decides the winner, so the admin's signature is the whole
/// authority on this branch.
test resolve_fails_without_admin_signature() fail {
  let order = t_disputed_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    mint: t_burn(order),
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    extra_signatories: [t_merchant_pkh],
    validity_range: interval.between(4_000_000, 4_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Resolve { to_merchant: True },
    input.output_reference,
    tx,
  )
}

/// The admin cannot reach into a live order — only an escalated one.
test resolve_fails_if_not_disputed() fail {
  let order = Order {
    ..t_accepted_order(),
    status: Paid,
    dispute_deadline: 3_000_000,
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    mint: t_burn(order),
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    extra_signatories: [t_admin_pkh, t_admin2_pkh],
    validity_range: interval.between(4_000_000, 4_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Resolve { to_merchant: True },
    input.output_reference,
    tx,
  )
}

/// Resolve pays one side in full; it is not a place to split the escrow.
test resolve_fails_underpaid() fail {
  let order = t_disputed_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    mint: t_burn(order),
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount - 1)],
    extra_signatories: [t_admin_pkh, t_admin2_pkh],
    validity_range: interval.between(4_000_000, 4_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Resolve { to_merchant: True },
    input.output_reference,
    tx,
  )
}

// ----------------------------------------------------------------------------
// Accept — identity and the merchant's declared ceiling
// ----------------------------------------------------------------------------

fn t_accept(aid: ByteArray, cap: Int) -> Action {
  Accept {
    merchant: t_merchant_pkh,
    merchant_pubkey: t_merchant_pubkey,
    merchant_aid: aid,
    max_order_usdc: cap,
  }
}

fn t_accept_tx(order: Order, new_order: Order) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [t_escrow_utxo(order)],
    outputs: [t_continuing_output(new_order)],
    extra_signatories: [t_merchant_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
}

/// An order cannot be taken without an identity to tie it to.
test accept_fails_with_empty_aid() fail {
  let order = t_base_order()
  let new_order = Order {
    ..order,
    merchant: Some(t_merchant_pkh),
    merchant_pubkey: t_merchant_pubkey,
    merchant_aid: Some(#""),
    max_order_usdc: Some(1_000_000),
    status: Accepted,
  }
  let input = t_escrow_utxo(order)
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    t_accept(#"", 1_000_000),
    input.output_reference,
    t_accept_tx(order, new_order),
  )
}

/// A buyer cannot take their own order, even signing as the merchant.
test accept_fails_for_the_buyer_themselves() fail {
  let order = Order { ..t_base_order(), user: t_merchant_pkh }
  let new_order = Order {
    ..order,
    merchant: Some(t_merchant_pkh),
    merchant_pubkey: t_merchant_pubkey,
    merchant_aid: Some(t_merchant_aid),
    max_order_usdc: Some(1_000_000),
    status: Accepted,
  }
  let input = t_escrow_utxo(order)
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    t_accept(t_merchant_aid, 1_000_000),
    input.output_reference,
    t_accept_tx(order, new_order),
  )
}

/// The datum must record the AID the redeemer declared, not some other one.
test accept_fails_if_datum_aid_differs() fail {
  let order = t_base_order()
  let new_order = Order {
    ..order,
    merchant: Some(t_merchant_pkh),
    merchant_pubkey: t_merchant_pubkey,
    merchant_aid: Some("ESomeOtherAidEntirely_padded_to_44_chars_xxxx"),
    max_order_usdc: Some(1_000_000),
    status: Accepted,
  }
  let input = t_escrow_utxo(order)
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    t_accept(t_merchant_aid, 1_000_000),
    input.output_reference,
    t_accept_tx(order, new_order),
  )
}

/// Declaring a ceiling below the order being accepted is incoherent.
test accept_fails_if_ceiling_below_order() fail {
  let order = t_base_order()
  let new_order = Order {
    ..order,
    merchant: Some(t_merchant_pkh),
    merchant_pubkey: t_merchant_pubkey,
    merchant_aid: Some(t_merchant_aid),
    max_order_usdc: Some(999_999),
    status: Accepted,
  }
  let input = t_escrow_utxo(order)
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    t_accept(t_merchant_aid, 999_999),
    input.output_reference,
    t_accept_tx(order, new_order),
  )
}

test accept_allows_a_ceiling_above_the_order() {
  let order = t_base_order()
  let new_order = Order {
    ..order,
    merchant: Some(t_merchant_pkh),
    merchant_pubkey: t_merchant_pubkey,
    merchant_aid: Some(t_merchant_aid),
    max_order_usdc: Some(50_000_000),
    status: Accepted,
  }
  let input = t_escrow_utxo(order)
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    t_accept(t_merchant_aid, 50_000_000),
    input.output_reference,
    t_accept_tx(order, new_order),
  )
}

/// The identity recorded at accept is not editable afterwards.
test set_payment_addr_fails_if_aid_changed() fail {
  let order = t_accepted_order()
  let new_order = Order {
    ..order,
    encrypted_payment_addr: t_ciphertext,
    merchant_aid: Some("EAnAidSwappedInLaterrrrrrrrrrrrrrrrrrrrrrrrrr"),
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_continuing_output(new_order)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    SetPaymentAddr { encrypted: t_ciphertext },
    input.output_reference,
    tx,
  )
}

// ----------------------------------------------------------------------------
// The fee split
// ----------------------------------------------------------------------------

/// 2.5% of 1_000_000 is 25_000, leaving the merchant 975_000.
const t_fee_bps: Int = 250

const t_fee_amount: Int = 25_000

const t_merchant_amount: Int = 975_000

test confirm_and_release_splits_the_fee() {
  let order = t_fee_order(t_fee_bps)
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [
      t_payout(t_merchant_pkh, t_merchant_amount),
      t_payout(t_fee_pkh, t_fee_amount),
    ],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    ConfirmAndRelease,
    input.output_reference,
    tx,
  )
}

/// Paying the merchant everything and the fee address nothing.
test confirm_and_release_fails_without_the_fee_output() fail {
  let order = t_fee_order(t_fee_bps)
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    ConfirmAndRelease,
    input.output_reference,
    tx,
  )
}

/// Paying the fee but shorting the merchant — the other half of the check.
test confirm_and_release_fails_if_merchant_shorted() fail {
  let order = t_fee_order(t_fee_bps)
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [
      t_payout(t_merchant_pkh, t_merchant_amount - 1),
      t_payout(t_fee_pkh, t_fee_amount),
    ],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    ConfirmAndRelease,
    input.output_reference,
    tx,
  )
}

test confirm_and_release_fails_if_fee_underpaid() fail {
  let order = t_fee_order(t_fee_bps)
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [
      t_payout(t_merchant_pkh, t_merchant_amount),
      t_payout(t_fee_pkh, t_fee_amount - 1),
    ],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    ConfirmAndRelease,
    input.output_reference,
    tx,
  )
}

/// A zero fee needs no fee output at all — requiring one would force every
/// release to carry a dust UTXO.
test release_with_zero_fee_needs_no_fee_output() {
  let order = t_accepted_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    ConfirmAndRelease,
    input.output_reference,
    tx,
  )
}

/// The merchant's own timeout claim splits the fee the same way.
test complete_splits_the_fee() {
  let order = Order {
    ..t_fee_order(t_fee_bps),
    status: Paid,
    dispute_deadline: 3_000_000,
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [
      t_payout(t_merchant_pkh, t_merchant_amount),
      t_payout(t_fee_pkh, t_fee_amount),
    ],
    extra_signatories: [t_merchant_pkh],
    validity_range: interval.between(4_000_000, 4_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Complete,
    input.output_reference,
    tx,
  )
}

/// Rounding favours the merchant: 1 bps of 1_000_000 is 100 exactly, but
/// an amount that does not divide evenly leaves the remainder with them.
test fee_rounding_never_shorts_the_merchant() {
  let order = Order { ..t_fee_order(1), usdc_amount: 9_999 }
  // 9_999 * 1 / 10_000 truncates to 0, so the merchant takes all of it.
  let input = Input {
    output_reference: OutputReference {
      transaction_id: #"cafe",
      output_index: 0,
    },
    output: Output {
      address: t_escrow_addr(),
      value: merge(
        merge(
          from_lovelace(2_000_000),
          from_asset(order.usdc_policy, order.usdc_name, order.usdc_amount),
        ),
        // Every real escrow UTxO carries its order token; a fixture
        // without one is testing a state that cannot exist.
        from_asset(t_escrow_hash, order.order_id, 1),
      ),
      datum: InlineDatum(order),
      reference_script: None,
    },
  }
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_merchant_pkh, 9_999)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    ConfirmAndRelease,
    input.output_reference,
    tx,
  )
}

/// The fee the user agreed to cannot be edited after placement.
test raise_dispute_fails_if_fee_changed() fail {
  let order = t_fee_order(t_fee_bps)
  let new_order = Order { ..order, status: Disputed, fee_bps: 0 }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_continuing_output(new_order)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    RaiseDispute,
    input.output_reference,
    tx,
  )
}

test raise_dispute_fails_if_fee_address_changed() fail {
  let order = t_fee_order(t_fee_bps)
  let new_order = Order { ..order, status: Disputed, fee_addr: t_merchant_pkh }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_continuing_output(new_order)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    RaiseDispute,
    input.output_reference,
    tx,
  )
}

/// Arbitration pays the winner in full and takes no fee — see the comment
/// on the Resolve branch.
test resolve_takes_no_fee() {
  let order = Order {
    ..t_fee_order(t_fee_bps),
    status: Disputed,
    dispute_deadline: 3_000_000,
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    mint: t_burn(order),
    outputs: [t_payout(t_user_pkh, order.usdc_amount)],
    extra_signatories: [t_admin_pkh, t_admin2_pkh],
    validity_range: interval.between(4_000_000, 4_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Resolve { to_merchant: False },
    input.output_reference,
    tx,
  )
}

// ----------------------------------------------------------------------------
// MarkPaid — the dispute window has to be long enough to use
// ----------------------------------------------------------------------------

fn t_mark_paid_tx(order: Order, deadline: Int, now: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [t_escrow_utxo(order)],
    outputs: [
      t_continuing_output(
        Order { ..order, status: Paid, dispute_deadline: deadline },
      ),
    ],
    extra_signatories: [t_merchant_pkh],
    validity_range: interval.between(now, now),
  }
}

/// The window this exists to prevent: a merchant marking paid and claiming
/// a minute later, before a user could plausibly notice and dispute.
test mark_paid_fails_with_a_sixty_second_window() fail {
  let order = t_accepted_order()
  let now = 1_500_000
  let input = t_escrow_utxo(order)
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    MarkPaid,
    input.output_reference,
    t_mark_paid_tx(order, now + 60_000, now),
  )
}

test mark_paid_accepts_the_fifteen_minute_floor() {
  let order = t_accepted_order()
  let now = 1_500_000
  let input = t_escrow_utxo(order)
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    MarkPaid,
    input.output_reference,
    t_mark_paid_tx(order, now + 900_000, now),
  )
}

/// The ceiling is thirty minutes, not a day. A buyer who has gone quiet
/// gets half an hour to object; past that the merchant's float is free.
test mark_paid_accepts_the_thirty_minute_ceiling() {
  let order = t_accepted_order()
  let now = 1_500_000
  let input = t_escrow_utxo(order)
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    MarkPaid,
    input.output_reference,
    t_mark_paid_tx(order, now + 1_800_000, now),
  )
}

/// A day was the old ceiling, and it parked a merchant's capital for a day
/// on a single quiet buyer.
test mark_paid_fails_beyond_thirty_minutes() fail {
  let order = t_accepted_order()
  let now = 1_500_000
  let input = t_escrow_utxo(order)
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    MarkPaid,
    input.output_reference,
    t_mark_paid_tx(order, now + 86_400_001, now),
  )
}

// ----------------------------------------------------------------------------
// The 48-hour timeout: a disputed order that nobody resolves
// ----------------------------------------------------------------------------
//
// These are the tests for the branch that makes "worst case is delay, not
// loss" true. They can do what a live run cannot: move time forward two
// days without waiting two days.

/// Past the deadline, the buyer is refunded — and NOBODY signs it.
/// `extra_signatories: []` is the assertion: no admin, no buyer, no
/// merchant. If this ever needs a signature, the refund has stopped
/// being automatic and the guarantee is gone.
test timeout_refund_pays_the_buyer_with_no_signature() {
  let order = t_disputed_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_user_pkh, order.usdc_amount)],
    extra_signatories: [],
    validity_range: interval.between(173_800_001, 173_900_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    TimeoutRefund,
    input.output_reference,
    tx,
  )
}

/// One second before the deadline it must not work, or the window is
/// decorative and a buyer could pull the money out of a live dispute.
test timeout_refund_fails_before_the_deadline() fail {
  let order = t_disputed_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_user_pkh, order.usdc_amount)],
    extra_signatories: [],
    validity_range: interval.between(173_000_000, 173_800_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    TimeoutRefund,
    input.output_reference,
    tx,
  )
}

/// Only a DISPUTED order times out. A merely accepted one has its own
/// path, and letting this branch touch it would hand the buyer a refund
/// on an order the merchant may already have paid in cash.
test timeout_refund_fails_if_not_disputed() fail {
  let order = Order { ..t_accepted_order(), resolve_deadline: 173_800_000 }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_user_pkh, order.usdc_amount)],
    extra_signatories: [],
    validity_range: interval.between(173_800_001, 173_900_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    TimeoutRefund,
    input.output_reference,
    tx,
  )
}

/// It pays the buyer, in full, and nobody else. Paying the merchant here
/// would invert the whole point of the branch.
test timeout_refund_fails_if_it_pays_the_merchant() fail {
  let order = t_disputed_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    extra_signatories: [],
    validity_range: interval.between(173_800_001, 173_900_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    TimeoutRefund,
    input.output_reference,
    tx,
  )
}

/// No fee is taken. An order that needed arbitration and did not get it
/// has earned anyqr nothing, so the buyer gets the whole amount back.
test timeout_refund_fails_if_the_buyer_is_shorted() fail {
  let order = t_disputed_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_user_pkh, order.usdc_amount - 1)],
    extra_signatories: [],
    validity_range: interval.between(173_800_001, 173_900_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    TimeoutRefund,
    input.output_reference,
    tx,
  )
}

// ----------------------------------------------------------------------------
// RaiseDispute: the clock must be set, and honestly
// ----------------------------------------------------------------------------

/// Escalating without setting the clock would recreate the original bug —
/// a disputed order with no way out but the admin's signature.
test raise_dispute_fails_without_the_resolve_clock() fail {
  let order = t_accepted_order()
  let new_order = Order { ..order, status: Disputed, resolve_deadline: 0 }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_continuing_output(new_order)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    RaiseDispute,
    input.output_reference,
    tx,
  )
}

/// A merchant hunting for a proof would want a longer runway. The upper
/// bound is what stops them taking a year.
test raise_dispute_fails_if_the_clock_is_pushed_out() fail {
  let order = t_accepted_order()
  let new_order = Order {
    ..order,
    status: Disputed,
    resolve_deadline: 999_000_000,
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_continuing_output(new_order)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    RaiseDispute,
    input.output_reference,
    tx,
  )
}

/// And a buyer would want it sooner, to get their money back before the
/// merchant can produce anything. The lower bound stops that.
test raise_dispute_fails_if_the_clock_is_pulled_in() fail {
  let order = t_accepted_order()
  let new_order = Order {
    ..order,
    status: Disputed,
    resolve_deadline: 2_000_000,
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_continuing_output(new_order)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    RaiseDispute,
    input.output_reference,
    tx,
  )
}

/// Escalation is bounded. Past the dispute window the merchant may
/// already have been paid by Complete, so there is nothing to freeze and
/// a late dispute would only be a way to harass a settled trade.
test raise_dispute_fails_after_the_window_closes() fail {
  let order = Order {
    ..t_accepted_order(),
    status: Paid,
    dispute_deadline: 3_000_000,
  }
  let new_order = Order {
    ..order,
    status: Disputed,
    resolve_deadline: 176_800_000,
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_continuing_output(new_order)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(4_000_000, 4_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    RaiseDispute,
    input.output_reference,
    tx,
  )
}

// ============================================================================
// The order token — what the policy refuses at lock, and what the spend
// branches refuse without it
// ============================================================================
//
// These are the tests for the hole the token closes. Before it, paying
// INTO the script did not run the script, so the buyer wrote the datum
// and the validator enforced whatever they wrote — including a fee of
// zero to an address of their choosing.

const t_other_pkh: ByteArray =
  #"99999999999999999999999999999999999999999999999999999999"

/// A lock transaction: mints the token and pays the escrow to the script.
fn t_lock_tx(order: Order, mint_qty: Int, now_hi: Int) -> Transaction {
  Transaction {
    ..placeholder,
    mint: from_asset(t_escrow_hash, order.order_id, mint_qty),
    outputs: [t_lock_output(order)],
    validity_range: interval.between(1_000_000, now_hi),
  }
}

fn t_lock_output(order: Order) -> Output {
  Output {
    address: t_escrow_addr(),
    value: merge(
      merge(
        from_lovelace(2_000_000),
        from_asset(order.usdc_policy, order.usdc_name, order.usdc_amount),
      ),
      from_asset(t_escrow_hash, order.order_id, 1),
    ),
    datum: InlineDatum(order),
    reference_script: None,
  }
}

/// An order whose fee is the one the deployed parameters require.
fn t_honest_lock() -> Order {
  Order {
    ..t_base_order(),
    fee_bps: 25,
    fee_addr: t_fee_pkh,
    accept_deadline: 2_000_000,
    complete_deadline: 5_000_000,
  }
}

test lock_mints_the_order_token() {
  let order = t_honest_lock()
  escrow.mint(
    t_fee_pkh,
    25,
    t_settlement(),
    Void,
    t_escrow_hash,
    t_lock_tx(order, 1, 1_500_000),
  )
}

/// THE HOLE. A buyer building their own transaction used to set the fee
/// address to themselves and keep the protocol's cut. The policy reads the
/// datum at the one moment it can, and refuses.
test lock_refuses_a_buyer_chosen_fee_address() fail {
  let order = Order { ..t_honest_lock(), fee_addr: t_other_pkh }
  escrow.mint(
    t_fee_pkh,
    25,
    t_settlement(),
    Void,
    t_escrow_hash,
    t_lock_tx(order, 1, 1_500_000),
  )
}

/// The same hole by the other lever: keep the address, zero the rate.
test lock_refuses_a_fee_below_the_minimum() fail {
  let order = Order { ..t_honest_lock(), fee_bps: 0 }
  escrow.mint(
    t_fee_pkh,
    25,
    t_settlement(),
    Void,
    t_escrow_hash,
    t_lock_tx(order, 1, 1_500_000),
  )
}

test lock_accepts_a_fee_above_the_minimum() {
  let order = Order { ..t_honest_lock(), fee_bps: 250 }
  escrow.mint(
    t_fee_pkh,
    25,
    t_settlement(),
    Void,
    t_escrow_hash,
    t_lock_tx(order, 1, 1_500_000),
  )
}

/// An accept deadline already past would let the buyer cancel instantly,
/// before any merchant could take the order.
test lock_refuses_a_deadline_in_the_past() fail {
  let order = Order { ..t_honest_lock(), accept_deadline: 500_000 }
  escrow.mint(
    t_fee_pkh,
    25,
    t_settlement(),
    Void,
    t_escrow_hash,
    t_lock_tx(order, 1, 1_500_000),
  )
}

/// The complete deadline must come after the accept deadline, or a
/// merchant's window closes before it opens.
test lock_refuses_deadlines_out_of_order() fail {
  let order = Order {
    ..t_honest_lock(),
    accept_deadline: 5_000_000,
    complete_deadline: 2_000_000,
  }
  escrow.mint(
    t_fee_pkh,
    25,
    t_settlement(),
    Void,
    t_escrow_hash,
    t_lock_tx(order, 1, 1_500_000),
  )
}

/// The datum must describe what is actually locked.
test lock_refuses_a_datum_claiming_more_than_is_locked() fail {
  let order = t_honest_lock()
  let lying = Order { ..order, usdc_amount: order.usdc_amount * 2 }
  // The DATUM claims double; the value locked is the honest amount.
  let out = Output {
    address: t_escrow_addr(),
    value: merge(
      merge(
        from_lovelace(2_000_000),
        from_asset(order.usdc_policy, order.usdc_name, order.usdc_amount),
      ),
      from_asset(t_escrow_hash, order.order_id, 1),
    ),
    datum: InlineDatum(lying),
    reference_script: None,
  }
  let tx = Transaction {
    ..placeholder,
    mint: from_asset(t_escrow_hash, lying.order_id, 1),
    outputs: [out],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.mint(t_fee_pkh, 25, t_settlement(), Void, t_escrow_hash, tx)
}

/// Two tokens would be two claims on one order.
test lock_refuses_minting_two() fail {
  let order = t_honest_lock()
  escrow.mint(
    t_fee_pkh,
    25,
    t_settlement(),
    Void,
    t_escrow_hash,
    t_lock_tx(order, 2, 1_500_000),
  )
}

/// An order that opens already accepted would skip the merchant entirely.
test lock_refuses_a_pre_accepted_order() fail {
  let order = Order { ..t_honest_lock(), status: Accepted }
  escrow.mint(
    t_fee_pkh,
    25,
    t_settlement(),
    Void,
    t_escrow_hash,
    t_lock_tx(order, 1, 1_500_000),
  )
}

/// And the spend side: the token is what carries the policy's checks
/// forward. A UTxO at this address without one was never vetted.
test spend_refuses_an_untokened_utxo() fail {
  let order = t_base_order()
  let input = Input {
    output_reference: OutputReference {
      transaction_id: #"cafe",
      output_index: 0,
    },
    output: Output {
      address: t_escrow_addr(),
      value: merge(
        from_lovelace(2_000_000),
        from_asset(order.usdc_policy, order.usdc_name, order.usdc_amount),
      ),
      datum: InlineDatum(order),
      reference_script: None,
    },
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_payout(t_user_pkh, order.usdc_amount)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    CancelUnaccepted,
    input.output_reference,
    tx,
  )
}

/// A terminal branch that does not burn leaves a token with no order.
test terminal_branch_must_burn_the_token() fail {
  let order = t_base_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_payout(t_user_pkh, order.usdc_amount)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    CancelUnaccepted,
    input.output_reference,
    tx,
  )
}

/// The mint handler must PERMIT a burn.
///
/// Regression test for the live failure "Mint[0] unexpected empty list":
/// a terminal transaction has no output at the script address, and the
/// handler used to try to read one anyway. Every terminal branch burns,
/// so this broke confirm-release, complete, cancel, refund and resolve —
/// all of them, and only once a real transaction was built.
test mint_handler_permits_a_burn() {
  let order = t_base_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [input],
    outputs: [t_payout(t_user_pkh, order.usdc_amount)],
    extra_signatories: [t_user_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.mint(t_fee_pkh, 0, t_settlement(), Void, t_escrow_hash, tx)
}

/// Moving the token out on a continuing branch would leave a UTxO the
/// spend prologue refuses — the escrow locked for good, by accident.
test continuing_branch_must_keep_the_token() fail {
  let order = t_base_order()
  let new_order = Order {
    ..order,
    status: Accepted,
    merchant: Some(t_merchant_pkh),
  }
  let input = t_escrow_utxo(order)
  let stripped = Output {
    address: t_escrow_addr(),
    value: merge(
      from_lovelace(2_000_000),
      from_asset(order.usdc_policy, order.usdc_name, order.usdc_amount),
    ),
    datum: InlineDatum(new_order),
    reference_script: None,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [stripped],
    extra_signatories: [t_merchant_pkh],
    validity_range: interval.between(1_000_000, 1_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Accept {
      merchant: t_merchant_pkh,
      merchant_pubkey: t_merchant_pubkey,
      merchant_aid: t_merchant_aid,
      max_order_usdc: 1_000_000,
    },
    input.output_reference,
    tx,
  )
}

// ---------------------------------------------------------------------
// The resolver threshold
//
// The old Resolve took one admin signature. One key deciding where
// disputed funds go was a single point for a WRONG decision — error,
// coercion, or a compromised key favouring a colluding merchant. It was
// never a theft risk: the validator only ever lets funds reach `user` or
// `merchant`, so these tests are about who decides, not about custody.
// ---------------------------------------------------------------------

test resolve_accepts_the_threshold_exactly() {
  let order = t_disputed_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    mint: t_burn(order),
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    // Two of three, the threshold exactly.
    extra_signatories: [t_admin2_pkh, t_admin3_pkh],
    validity_range: interval.between(4_000_000, 4_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Resolve { to_merchant: True },
    input.output_reference,
    tx,
  )
}

test resolve_rejects_one_short_of_the_threshold() fail {
  let order = t_disputed_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    mint: t_burn(order),
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    // One resolver, where two are required. This is the whole point: the
    // previous validator accepted exactly this.
    extra_signatories: [t_admin_pkh],
    validity_range: interval.between(4_000_000, 4_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Resolve { to_merchant: True },
    input.output_reference,
    tx,
  )
}

test resolve_rejects_a_stranger_making_up_the_count() fail {
  let order = t_disputed_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    mint: t_burn(order),
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    // Two signatures, but only one belongs to a resolver. A count of
    // signatories rather than of RESOLVERS would pass this.
    extra_signatories: [t_admin_pkh, t_user_pkh],
    validity_range: interval.between(4_000_000, 4_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Resolve { to_merchant: True },
    input.output_reference,
    tx,
  )
}

test resolve_rejects_the_old_admin_key_alone() fail {
  // `admin` is retained in the datum so field order stays append-only,
  // but it is no longer consulted. Whoever holds it settles nothing.
  let order = Order {
    ..t_disputed_order(),
    resolvers: [t_admin2_pkh, t_admin3_pkh],
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    mint: t_burn(order),
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    extra_signatories: [t_admin_pkh],
    validity_range: interval.between(4_000_000, 4_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Resolve { to_merchant: True },
    input.output_reference,
    tx,
  )
}

test resolve_rejects_a_zero_threshold() fail {
  // A threshold of 0 would make an UNSIGNED Resolve pass, letting anyone
  // send a disputed order's funds to either party. opens_honestly refuses
  // such an order at placement; this is the validator refusing to honour
  // one even if it somehow existed.
  let order = Order { ..t_disputed_order(), resolver_threshold: 0 }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    mint: t_burn(order),
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    extra_signatories: [],
    validity_range: interval.between(4_000_000, 4_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Resolve { to_merchant: True },
    input.output_reference,
    tx,
  )
}

test resolve_rejects_a_duplicated_resolver_meeting_the_count() fail {
  // [A, A, B] with a threshold of 2 is a 1-of-3 that READS as a 2-of-3.
  // Counting distinct resolvers is what stops A alone from settling it.
  let order = Order {
    ..t_disputed_order(),
    resolvers: [t_admin_pkh, t_admin_pkh, t_admin2_pkh],
    resolver_threshold: 2,
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    mint: t_burn(order),
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    extra_signatories: [t_admin_pkh],
    validity_range: interval.between(4_000_000, 4_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Resolve { to_merchant: True },
    input.output_reference,
    tx,
  )
}

// ----------------------------------------------------------------------------
// The settlement is the deployment's, not the buyer's
// ----------------------------------------------------------------------------
//
// THE ATTACK. A buyer writes the datum. Choosing themselves as the only
// resolver, they place an order, a merchant accepts it and pays the shop
// in real money, and the buyer raises a dispute and resolves it to
// themselves. The shape checks alone allowed it: a 1-of-1 of one distinct
// key is a perfectly well-formed resolver set.

test lock_rejects_a_buyer_chosen_resolver_set() fail {
  let order = Order {
    ..t_honest_lock(),
    resolvers: [t_user_pkh],
    resolver_threshold: 1,
  }
  escrow.mint(
    t_fee_pkh,
    25,
    t_settlement(),
    Void,
    t_escrow_hash,
    t_lock_tx(order, 1, 1_500_000),
  )
}

/// The right keys at a lower threshold is still a weaker court.
test lock_rejects_a_lowered_threshold() fail {
  let order = Order { ..t_honest_lock(), resolver_threshold: 1 }
  escrow.mint(
    t_fee_pkh,
    25,
    t_settlement(),
    Void,
    t_escrow_hash,
    t_lock_tx(order, 1, 1_500_000),
  )
}

/// A worthless token in the right quantity: the merchant would pay the
/// shop and be released something that buys nothing.
test lock_rejects_another_stablecoin() fail {
  let order = Order { ..t_honest_lock(), usdc_policy: #"bbbb" }
  escrow.mint(
    t_fee_pkh,
    25,
    t_settlement(),
    Void,
    t_escrow_hash,
    t_lock_tx(order, 1, 1_500_000),
  )
}

test lock_rejects_another_asset_name() fail {
  let order = Order { ..t_honest_lock(), usdc_name: "FAKE" }
  escrow.mint(
    t_fee_pkh,
    25,
    t_settlement(),
    Void,
    t_escrow_hash,
    t_lock_tx(order, 1, 1_500_000),
  )
}

/// Resolve ends the order, so it burns the token like every terminal
/// branch. Left alive, the token could vouch for a datum the policy never
/// read.
test resolve_fails_without_burning_the_token() fail {
  let order = t_disputed_order()
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    extra_signatories: [t_admin_pkh, t_admin2_pkh],
    validity_range: interval.between(4_000_000, 4_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Resolve { to_merchant: True },
    input.output_reference,
    tx,
  )
}

/// Different keys at the deployment's own threshold: only the key check
/// can catch this one, so it is the test that keeps that check honest.
test lock_rejects_other_resolvers_at_the_same_threshold() fail {
  let order = Order {
    ..t_honest_lock(),
    resolvers: [t_user_pkh, t_merchant_pkh, t_admin3_pkh],
    resolver_threshold: 2,
  }
  escrow.mint(
    t_fee_pkh,
    25,
    t_settlement(),
    Void,
    t_escrow_hash,
    t_lock_tx(order, 1, 1_500_000),
  )
}

// ----------------------------------------------------------------------------
// More than one stablecoin
// ----------------------------------------------------------------------------

/// Any listed coin may be locked — USDCx as readily as USDM.
test lock_accepts_a_second_listed_stablecoin() {
  let order = Order {
    ..t_honest_lock(),
    usdc_policy: t_usdcx_policy,
    usdc_name: t_usdcx_name,
  }
  escrow.mint(
    t_fee_pkh,
    25,
    t_settlement(),
    Void,
    t_escrow_hash,
    t_lock_tx(order, 1, 1_500_000),
  )
}

/// A listed policy with an unlisted name is a different coin.
test lock_rejects_a_listed_policy_under_another_name() fail {
  let order = Order {
    ..t_honest_lock(),
    usdc_policy: t_usdcx_policy,
    usdc_name: t_usdc_name,
  }
  escrow.mint(
    t_fee_pkh,
    25,
    t_settlement(),
    Void,
    t_escrow_hash,
    t_lock_tx(order, 1, 1_500_000),
  )
}

/// A USDCx order is paid out in USDCx: Resolve reads the order's own coin,
/// so paying the right amount of a DIFFERENT listed coin does not count.
test resolve_pays_in_the_order_own_coin() fail {
  let order = Order {
    ..t_disputed_order(),
    usdc_policy: t_usdcx_policy,
    usdc_name: t_usdcx_name,
  }
  let input = t_escrow_utxo(order)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    mint: t_burn(order),
    // Paid in the first listed coin, not the order's own.
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    extra_signatories: [t_admin_pkh, t_admin2_pkh],
    validity_range: interval.between(4_000_000, 4_500_000),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    Resolve { to_merchant: True },
    input.output_reference,
    tx,
  )
}

// ----------------------------------------------------------------------------
// review-v1 F-01: time is read from the bound the signer cannot move
// ----------------------------------------------------------------------------
//
// The ledger guarantees only `lower <= now < upper`, and the builder picks
// both. "Not yet passed" reads `upper`; "has passed" reads `lower`; a
// deadline written as now+N is at least upper+N and at most lower+N_max.
// Each attack below was accepted by the escrow deployed before review-v1
// (the reviewer's proofs of concept); each sits beside the honest
// transaction it imitates, which must still pass.

const r_now: Int = 1_800_000_000_000

const r_hour: Int = 3_600_000

const r_minute: Int = 60_000

fn r_accepted(accept_dl: Int, complete_dl: Int) -> Order {
  Order {
    ..t_accepted_order(),
    accept_deadline: accept_dl,
    complete_deadline: complete_dl,
    encrypted_payment_addr: t_ciphertext,
  }
}

fn r_paid(dispute_dl: Int) -> Order {
  Order {
    ..r_accepted(r_now - 2 * r_hour, r_now + r_hour),
    status: Paid,
    dispute_deadline: dispute_dl,
  }
}

fn r_disputed(resolve_dl: Int) -> Order {
  Order {
    ..r_paid(r_now - r_hour),
    status: Disputed,
    resolve_deadline: resolve_dl,
  }
}

fn r_continue(
  order: Order,
  next: Order,
  signer: ByteArray,
  range,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [t_escrow_utxo(order)],
    outputs: [t_continuing_output(next)],
    extra_signatories: [signer],
    validity_range: range,
  }
}

fn r_spend(order: Order, action: Action, tx: Transaction) -> Bool {
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    action,
    t_escrow_utxo(order).output_reference,
    tx,
  )
}

fn r_lock(order: Order, range) -> Bool {
  escrow.mint(
    t_fee_pkh,
    25,
    t_settlement(),
    Void,
    t_escrow_hash,
    Transaction { ..t_lock_tx(order, 1, 0), validity_range: range },
  )
}

fn r_mark(order: Order, dispute_dl: Int, range) -> Bool {
  r_spend(
    order,
    MarkPaid,
    r_continue(
      order,
      Order { ..order, status: Paid, dispute_deadline: dispute_dl },
      t_merchant_pkh,
      range,
    ),
  )
}

fn r_dispute(order: Order, resolve_dl: Int, signer: ByteArray, range) -> Bool {
  r_spend(
    order,
    RaiseDispute,
    r_continue(
      order,
      Order { ..order, status: Disputed, resolve_deadline: resolve_dl },
      signer,
      range,
    ),
  )
}

fn r_accept(order: Order, range) -> Bool {
  let next = Order {
    ..order,
    merchant: Some(t_merchant_pkh),
    merchant_pubkey: t_merchant_pubkey,
    merchant_aid: Some(t_merchant_aid),
    max_order_usdc: Some(1_000_000),
    status: Accepted,
  }
  r_spend(
    order,
    Accept {
      merchant: t_merchant_pkh,
      merchant_pubkey: t_merchant_pubkey,
      merchant_aid: t_merchant_aid,
      max_order_usdc: 1_000_000,
    },
    r_continue(order, next, t_merchant_pkh, range),
  )
}

fn r_placed(accept_dl: Int) -> Order {
  Order {
    ..t_base_order(),
    accept_deadline: accept_dl,
    complete_deadline: accept_dl + 20 * r_minute,
  }
}

fn r_honest() {
  interval.between(r_now - 3 * r_minute, r_now + 5 * r_minute)
}

// -- the lock --------------------------------------------------------------

test f01_lock_the_apps_way_passes() {
  r_lock(
    Order {
      ..t_honest_lock(),
      accept_deadline: r_now + 10 * r_minute,
      complete_deadline: r_now + 30 * r_minute,
    },
    r_honest(),
  )
}

test f01_lock_backdated_with_an_expired_accept_deadline_is_refused() fail {
  r_lock(
    Order {
      ..t_honest_lock(),
      accept_deadline: r_now - r_hour,
      complete_deadline: r_now + r_hour,
    },
    interval.between(r_now - 2 * r_hour, r_now + r_minute),
  )
}

test f01_lock_with_an_open_ended_range_is_refused() fail {
  r_lock(
    Order {
      ..t_honest_lock(),
      accept_deadline: r_now + 10 * r_minute,
      complete_deadline: r_now + 30 * r_minute,
    },
    interval.after(r_now - 3 * r_minute),
  )
}

test f01_lock_whose_range_reaches_the_accept_deadline_is_refused() fail {
  r_lock(
    Order {
      ..t_honest_lock(),
      accept_deadline: r_now + 5 * r_minute,
      complete_deadline: r_now + 30 * r_minute,
    },
    r_honest(),
  )
}

test f01_lock_whose_range_ends_just_before_the_accept_deadline_passes() {
  r_lock(
    Order {
      ..t_honest_lock(),
      accept_deadline: r_now + 5 * r_minute + 1,
      complete_deadline: r_now + 30 * r_minute,
    },
    r_honest(),
  )
}

// -- Accept ----------------------------------------------------------------

test f01_accept_the_apps_way_passes() {
  r_accept(
    r_placed(r_now + 10 * r_minute),
    interval.between(r_now - r_minute, r_now + 10 * r_minute - 1_000),
  )
}

test f01_accept_backdated_after_the_deadline_is_refused() fail {
  r_accept(
    r_placed(r_now - r_hour),
    interval.between(r_now - 2 * r_hour, r_now + r_minute),
  )
}

test f01_accept_with_an_open_ended_range_is_refused() fail {
  r_accept(r_placed(r_now + 10 * r_minute), interval.after(r_now - r_minute))
}

test f01_accept_whose_range_ends_at_the_deadline_is_refused() fail {
  r_accept(
    r_placed(r_now + 10 * r_minute),
    interval.between(r_now - r_minute, r_now + 10 * r_minute),
  )
}

// -- MarkPaid --------------------------------------------------------------

test f01_markpaid_the_sdks_way_passes() {
  let order = r_accepted(r_now - 2 * r_hour, r_now + r_hour)
  r_mark(order, r_now + 5 * r_minute + 15 * r_minute, r_honest())
}

test f01_markpaid_backdated_a_day_open_ended_is_refused() fail {
  let order = r_accepted(r_now - 2 * r_hour, r_now + r_hour)
  let backdated = r_now - 24 * r_hour
  r_mark(order, backdated + 15 * r_minute, interval.after(backdated))
}

test f01_markpaid_backdated_a_day_with_a_finite_end_is_refused() fail {
  let order = r_accepted(r_now - 2 * r_hour, r_now + r_hour)
  let backdated = r_now - 24 * r_hour
  r_mark(
    order,
    backdated + 15 * r_minute,
    interval.between(backdated, r_now + r_minute),
  )
}

test f01_markpaid_window_a_millisecond_short_of_15_minutes_is_refused() fail {
  let order = r_accepted(r_now - 2 * r_hour, r_now + r_hour)
  r_mark(order, r_now + 5 * r_minute + 15 * r_minute - 1, r_honest())
}

test f01_markpaid_window_past_30_minutes_from_the_start_is_refused() fail {
  let order = r_accepted(r_now - 2 * r_hour, r_now + r_hour)
  r_mark(order, r_now - 3 * r_minute + 30 * r_minute + 1, r_honest())
}

test f01_markpaid_window_exactly_30_minutes_from_the_start_passes() {
  let order = r_accepted(r_now - 2 * r_hour, r_now + r_hour)
  r_mark(order, r_now - 3 * r_minute + 30 * r_minute, r_honest())
}

/// A range wider than 15 minutes leaves no deadline that is both 15
/// minutes past its end and 30 past its start.
test f01_markpaid_with_a_range_wider_than_15_minutes_is_refused() fail {
  let order = r_accepted(r_now - 2 * r_hour, r_now + r_hour)
  r_mark(
    order,
    r_now + 16 * r_minute + 15 * r_minute,
    interval.between(r_now, r_now + 16 * r_minute),
  )
}

/// The follow-on Complete is legitimate once a real window has passed,
/// and still fails inside it.
test f01_complete_inside_the_window_is_refused() fail {
  let order = r_paid(r_now + 20 * r_minute)
  let input = t_escrow_utxo(order)
  r_spend(
    order,
    Complete,
    Transaction {
      ..placeholder,
      mint: t_burn(order),
      inputs: [input],
      outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
      validity_range: interval.between(r_now, r_now + 5 * r_minute),
    },
  )
}

test f01_complete_after_the_window_passes() {
  let order = r_paid(r_now - r_minute)
  let input = t_escrow_utxo(order)
  r_spend(
    order,
    Complete,
    Transaction {
      ..placeholder,
      mint: t_burn(order),
      inputs: [input],
      outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
      validity_range: interval.after(r_now),
    },
  )
}

// -- RaiseDispute ----------------------------------------------------------

test f01_dispute_from_paid_the_sdks_way_passes() {
  r_dispute(
    r_paid(r_now + 10 * r_minute),
    r_now + 5 * r_minute + 48 * r_hour,
    t_user_pkh,
    r_honest(),
  )
}

test f01_dispute_backdated_50_hours_open_ended_is_refused() fail {
  let backdated = r_now - 50 * r_hour
  r_dispute(
    r_paid(r_now + 10 * r_minute),
    backdated + 48 * r_hour,
    t_user_pkh,
    interval.after(backdated),
  )
}

test f01_dispute_backdated_50_hours_with_a_finite_end_is_refused() fail {
  let backdated = r_now - 50 * r_hour
  r_dispute(
    r_paid(r_now + 10 * r_minute),
    backdated + 48 * r_hour,
    t_user_pkh,
    interval.between(backdated, r_now + r_minute),
  )
}

/// After the dispute window: the merchant may already have been paid.
test f01_dispute_backdated_after_the_window_closed_is_refused() fail {
  let backdated = r_now - 50 * r_hour
  r_dispute(
    r_paid(r_now - r_hour),
    r_now - 50 * r_hour + 48 * r_hour,
    t_user_pkh,
    interval.between(backdated, r_now + r_minute),
  )
}

test f01_dispute_whose_range_reaches_past_the_window_is_refused() fail {
  r_dispute(
    r_paid(r_now + r_minute),
    r_now + 5 * r_minute + 48 * r_hour,
    t_user_pkh,
    r_honest(),
  )
}

test f01_dispute_whose_range_ends_at_the_window_passes() {
  r_dispute(
    r_paid(r_now + 5 * r_minute),
    r_now + 5 * r_minute + 48 * r_hour,
    t_user_pkh,
    r_honest(),
  )
}

test f01_dispute_from_accepted_before_the_complete_deadline_passes() {
  r_dispute(
    r_accepted(r_now - 2 * r_hour, r_now + 5 * r_minute),
    r_now + 5 * r_minute + 48 * r_hour,
    t_merchant_pkh,
    r_honest(),
  )
}

test f01_dispute_from_accepted_backdated_past_the_complete_deadline_is_refused() fail {
  r_dispute(
    r_accepted(r_now - 3 * r_hour, r_now - 2 * r_hour),
    r_now - 50 * r_hour + 48 * r_hour,
    t_user_pkh,
    interval.between(r_now - 50 * r_hour, r_now + r_minute),
  )
}

test f01_dispute_clock_a_millisecond_short_of_48_hours_is_refused() fail {
  r_dispute(
    r_paid(r_now + 10 * r_minute),
    r_now + 5 * r_minute + 48 * r_hour - 1,
    t_user_pkh,
    r_honest(),
  )
}

test f01_dispute_clock_past_49_hours_from_the_start_is_refused() fail {
  r_dispute(
    r_paid(r_now + 10 * r_minute),
    r_now - 3 * r_minute + 49 * r_hour + 1,
    t_merchant_pkh,
    r_honest(),
  )
}

/// The follow-on TimeoutRefund still waits the full clock.
test f01_timeout_refund_before_the_clock_runs_out_is_refused() fail {
  let order = r_disputed(r_now + 47 * r_hour)
  let input = t_escrow_utxo(order)
  r_spend(
    order,
    TimeoutRefund,
    Transaction {
      ..placeholder,
      mint: t_burn(order),
      inputs: [input],
      outputs: [t_payout(t_user_pkh, order.usdc_amount)],
      validity_range: interval.between(r_now, r_now + 5 * r_minute),
    },
  )
}

test f01_timeout_refund_after_the_clock_passes() {
  let order = r_disputed(r_now - r_minute)
  let input = t_escrow_utxo(order)
  r_spend(
    order,
    TimeoutRefund,
    Transaction {
      ..placeholder,
      mint: t_burn(order),
      inputs: [input],
      outputs: [t_payout(t_user_pkh, order.usdc_amount)],
      validity_range: interval.after(r_now),
    },
  )
}

test f01_refund_at_the_complete_deadline_is_refused() fail {
  let order = r_accepted(r_now - 2 * r_hour, r_now)
  let input = t_escrow_utxo(order)
  r_spend(
    order,
    Refund,
    Transaction {
      ..placeholder,
      mint: t_burn(order),
      inputs: [input],
      outputs: [t_payout(t_user_pkh, order.usdc_amount)],
      extra_signatories: [t_user_pkh],
      validity_range: interval.after(r_now),
    },
  )
}

test f01_refund_after_the_complete_deadline_passes() {
  let order = r_accepted(r_now - 2 * r_hour, r_now - 1)
  let input = t_escrow_utxo(order)
  r_spend(
    order,
    Refund,
    Transaction {
      ..placeholder,
      mint: t_burn(order),
      inputs: [input],
      outputs: [t_payout(t_user_pkh, order.usdc_amount)],
      extra_signatories: [t_user_pkh],
      validity_range: interval.after(r_now),
    },
  )
}

// ----------------------------------------------------------------------------
// review-v1 F-02: one escrow input per transaction
// ----------------------------------------------------------------------------
//
// Order ids are chosen by the buyer, so two orders can share one. Every
// branch checks the outputs as if its order were alone; spent together,
// two orders could share one payout or one continuing output while the
// second escrow went to whoever built the transaction.

fn r_twin(order: Order) -> Input {
  Input {
    ..t_escrow_utxo(order),
    output_reference: OutputReference {
      transaction_id: #"cafe",
      output_index: 1,
    },
  }
}

/// The second escrow, with its token, paid to `pkh`.
fn r_loot(order: Order, pkh: ByteArray) -> Output {
  Output {
    address: Address {
      payment_credential: VerificationKey(pkh),
      stake_credential: None,
    },
    value: merge(
      from_asset(order.usdc_policy, order.usdc_name, order.usdc_amount),
      from_asset(t_escrow_hash, order.order_id, 1),
    ),
    datum: NoDatum,
    reference_script: None,
  }
}

/// Both inputs' validators must pass for the transaction to land; refusing
/// either refuses it. Each test runs the first input's.
fn r_both(order: Order, action: Action, tx: Transaction) -> Bool {
  and {
    escrow.spend(
      t_fee_pkh,
      0,
      t_settlement(),
      Some(order),
      action,
      t_escrow_utxo(order).output_reference,
      tx,
    ),
    escrow.spend(
      t_fee_pkh,
      0,
      t_settlement(),
      Some(order),
      action,
      r_twin(order).output_reference,
      tx,
    ),
  }
}

fn r_terminal_pair(
  order: Order,
  payee: ByteArray,
  thief: ByteArray,
  signer: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [t_escrow_utxo(order), r_twin(order)],
    outputs: [t_payout(payee, order.usdc_amount), r_loot(order, thief)],
    extra_signatories: signer,
    validity_range: interval.between(r_now, r_now + 5 * r_minute),
  }
}

fn r_continuing_pair(order: Order, next: Order, thief: ByteArray, signer) {
  Transaction {
    ..placeholder,
    inputs: [t_escrow_utxo(order), r_twin(order)],
    outputs: [t_continuing_output(next), r_loot(order, thief)],
    extra_signatories: [signer],
    validity_range: r_honest(),
  }
}

// -- terminal branches -----------------------------------------------------

/// The buyer releases two same-id orders and pays the merchant for one.
test f02_confirm_two_orders_with_one_payout_is_refused() fail {
  let order = t_accepted_order()
  r_both(
    order,
    ConfirmAndRelease,
    r_terminal_pair(order, t_merchant_pkh, t_user_pkh, [t_user_pkh]),
  )
}

/// Complete needs no signature: anyone could take the second escrow.
test f02_complete_two_orders_with_one_payout_is_refused() fail {
  let order = r_paid(r_now - r_hour)
  r_both(
    order,
    Complete,
    r_terminal_pair(
      order,
      t_merchant_pkh,
      #"77777777777777777777777777777777777777777777777777777777",
      [],
    ),
  )
}

test f02_refund_two_orders_with_one_payout_is_refused() fail {
  let order = r_accepted(r_now - 3 * r_hour, r_now - 2 * r_hour)
  r_both(
    order,
    Refund,
    r_terminal_pair(order, t_user_pkh, t_merchant_pkh, [t_user_pkh]),
  )
}

test f02_timeout_refund_two_orders_with_one_payout_is_refused() fail {
  let order = r_disputed(r_now - r_hour)
  r_both(
    order,
    TimeoutRefund,
    r_terminal_pair(
      order,
      t_user_pkh,
      #"77777777777777777777777777777777777777777777777777777777",
      [],
    ),
  )
}

test f02_cancel_two_orders_with_one_payout_is_refused() fail {
  let order = t_base_order()
  r_both(
    order,
    CancelUnaccepted,
    r_terminal_pair(order, t_user_pkh, t_merchant_pkh, [t_user_pkh]),
  )
}

test f02_resolve_two_orders_with_one_payout_is_refused() fail {
  let order = r_disputed(r_now + r_hour)
  r_both(
    order,
    Resolve { to_merchant: True },
    r_terminal_pair(
      order,
      t_merchant_pkh,
      t_admin_pkh,
      [t_admin_pkh, t_admin2_pkh],
    ),
  )
}

// -- continuing branches ---------------------------------------------------

/// The buyer shares the address on one of two accepted orders and takes
/// the other escrow back.
test f02_setpaymentaddr_two_orders_into_one_output_is_refused() fail {
  let order = t_accepted_order()
  r_both(
    order,
    SetPaymentAddr { encrypted: t_ciphertext },
    r_continuing_pair(
      order,
      Order { ..order, encrypted_payment_addr: t_ciphertext },
      t_user_pkh,
      t_user_pkh,
    ),
  )
}

/// The merchant accepts two same-id orders into one and pockets the other.
test f02_accept_two_orders_into_one_output_is_refused() fail {
  let order = r_placed(r_now + 10 * r_minute)
  let next = Order {
    ..order,
    merchant: Some(t_merchant_pkh),
    merchant_pubkey: t_merchant_pubkey,
    merchant_aid: Some(t_merchant_aid),
    max_order_usdc: Some(1_000_000),
    status: Accepted,
  }
  r_both(
    order,
    Accept {
      merchant: t_merchant_pkh,
      merchant_pubkey: t_merchant_pubkey,
      merchant_aid: t_merchant_aid,
      max_order_usdc: 1_000_000,
    },
    r_continuing_pair(order, next, t_merchant_pkh, t_merchant_pkh),
  )
}

test f02_markpaid_two_orders_into_one_output_is_refused() fail {
  let order = r_accepted(r_now - 2 * r_hour, r_now + r_hour)
  r_both(
    order,
    MarkPaid,
    r_continuing_pair(
      order,
      Order {
        ..order,
        status: Paid,
        dispute_deadline: r_now + 5 * r_minute + 15 * r_minute,
      },
      t_merchant_pkh,
      t_merchant_pkh,
    ),
  )
}

test f02_dispute_two_orders_into_one_output_is_refused() fail {
  let order = r_paid(r_now + 10 * r_minute)
  r_both(
    order,
    RaiseDispute,
    r_continuing_pair(
      order,
      Order {
        ..order,
        status: Disputed,
        resolve_deadline: r_now + 5 * r_minute + 48 * r_hour,
      },
      t_merchant_pkh,
      t_merchant_pkh,
    ),
  )
}

// -- what the rule does and does not count ---------------------------------

/// Two DIFFERENT orders, each paid in full, are refused too: no anyqr
/// transaction spends two orders, and allowing it would need each branch
/// to know which outputs are its own.
test f02_two_different_orders_in_one_transaction_are_refused() fail {
  let order = t_accepted_order()
  let other = Order { ..order, order_id: #"feedface" }
  let tx = Transaction {
    ..placeholder,
    mint: merge(t_burn(order), t_burn(other)),
    inputs: [
      t_escrow_utxo(order),
      Input {
        ..t_escrow_utxo(other),
        output_reference: r_twin(other).output_reference,
      },
    ],
    outputs: [t_payout(t_merchant_pkh, 2 * order.usdc_amount)],
    extra_signatories: [t_user_pkh],
    validity_range: r_honest(),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    ConfirmAndRelease,
    t_escrow_utxo(order).output_reference,
    tx,
  )
}

/// A second order parked under another stake credential is still this
/// script's input.
test f02_second_order_under_another_stake_key_is_refused() fail {
  let order = t_accepted_order()
  let twin = r_twin(order)
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [
      t_escrow_utxo(order),
      Input {
        ..twin,
        output: Output {
          ..twin.output,
          address: Address {
            payment_credential: Script(t_escrow_hash),
            stake_credential: Some(address.Inline(VerificationKey(t_user_pkh))),
          },
        },
      },
    ],
    outputs: [
      t_payout(t_merchant_pkh, order.usdc_amount),
      r_loot(order, t_user_pkh),
    ],
    extra_signatories: [t_user_pkh],
    validity_range: r_honest(),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    ConfirmAndRelease,
    t_escrow_utxo(order).output_reference,
    tx,
  )
}

/// The rule counts only this script's inputs: the wallet inputs that pay
/// a real transaction's fee are untouched.
test f02_one_order_with_wallet_inputs_passes() {
  let order = t_accepted_order()
  let wallet = Input {
    output_reference: OutputReference {
      transaction_id: #"beef",
      output_index: 0,
    },
    output: Output {
      address: Address {
        payment_credential: VerificationKey(t_user_pkh),
        stake_credential: None,
      },
      value: from_lovelace(10_000_000),
      datum: NoDatum,
      reference_script: None,
    },
  }
  let tx = Transaction {
    ..placeholder,
    mint: t_burn(order),
    inputs: [wallet, t_escrow_utxo(order), wallet],
    outputs: [t_payout(t_merchant_pkh, order.usdc_amount)],
    extra_signatories: [t_user_pkh],
    validity_range: r_honest(),
  }
  escrow.spend(
    t_fee_pkh,
    0,
    t_settlement(),
    Some(order),
    ConfirmAndRelease,
    t_escrow_utxo(order).output_reference,
    tx,
  )
}
