use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval.{Finite, Interval, IntervalBound}
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{Value, quantity_of}
use cardano/transaction.{Input, Output}
use qrpay/types.{Order}

/// True if the transaction is signed by `pkh`.
pub fn signed_by(
  signatories: List<VerificationKeyHash>,
  pkh: VerificationKeyHash,
) -> Bool {
  list.has(signatories, pkh)
}

/// Lower bound of the tx validity range in POSIX ms: the EARLIEST the
/// transaction can land. Fails if the range has no finite lower bound.
///
/// WHICH BOUND, AND WHY IT MATTERS. The ledger accepts a transaction
/// whenever the current slot lies inside its range, and the builder picks
/// the range, so either bound can sit far from the real time. All that is
/// certain is `lower <= now < upper`. So:
///
///   "a deadline has passed"      reads `lower`  (lower > d means now > d)
///   "a deadline has not passed"  reads `upper`  (upper <= d means now < d)
///   a deadline written as now+N  is at least `upper` + N and at most
///                                `lower` + N_max
///
/// Reading `lower` for "not passed" let a signer backdate the range and
/// act after any deadline, or write one already in the past (review-v1,
/// F-01).
pub fn lower_bound(range: Interval) -> Int {
  when range.lower_bound is {
    IntervalBound { bound_type: Finite(t), .. } -> t
    _ -> fail @"tx validity range must have a finite lower bound"
  }
}

/// Upper bound of the tx validity range in POSIX ms: the LATEST the
/// transaction can land. Fails if the range is open-ended. See
/// `lower_bound` for which checks read which bound.
pub fn upper_bound(range: Interval) -> Int {
  when range.upper_bound is {
    IntervalBound { bound_type: Finite(t), .. } -> t
    _ -> fail @"tx validity range must have a finite upper bound"
  }
}

/// Find exactly one continuing output paying to `own_address`. Returns its
/// datum-inline order and value. Fails if there is 0 or >1 continuing output.
pub fn find_continuing_output(
  outputs: List<Output>,
  own_address: Address,
) -> Output {
  let matches = list.filter(outputs, fn(o) { o.address == own_address })
  when matches is {
    [only] -> only
    _ -> fail @"expected exactly one continuing output"
  }
}

/// True if exactly one input of the transaction sits at this script.
///
/// Every check a branch makes reads the outputs as if its order were the
/// only one in the transaction: "the merchant received at least the
/// amount", "exactly one continuing output". Two orders spent together
/// can then be satisfied by ONE payout or ONE continuing output, and the
/// second escrow leaves to whoever built the transaction (review-v1,
/// F-02). Order ids are chosen by the buyer, so two orders can share one.
/// Counted by payment credential, so the stake part of an address cannot
/// hide a second input.
pub fn sole_script_input(inputs: List<Input>, script: ByteArray) -> Bool {
  list.count(
    inputs,
    fn(i) { i.output.address.payment_credential == Script(script) },
  ) == 1
}

/// Value of a specific asset held in `val`.
pub fn asset_qty(val: Value, policy: ByteArray, name: ByteArray) -> Int {
  quantity_of(val, policy, name)
}

/// Common invariant check on a continuing output: escrow value preserved,
/// order id unchanged, participants unchanged (unless explicitly updated).
pub fn preserves_escrow(
  new_out: Output,
  old_order: Order,
  new_order: Order,
) -> Bool {
  and {
    // USDC value preserved
    asset_qty(new_out.value, old_order.usdc_policy, old_order.usdc_name) == old_order.usdc_amount,
    // order id immutable
    new_order.order_id == old_order.order_id,
    // asset descriptor immutable
    new_order.usdc_policy == old_order.usdc_policy,
    new_order.usdc_name == old_order.usdc_name,
    new_order.usdc_amount == old_order.usdc_amount,
    // fiat leg immutable
    new_order.fiat_currency == old_order.fiat_currency,
    new_order.fiat_amount == old_order.fiat_amount,
    // participants immutable
    new_order.user == old_order.user,
    new_order.admin == old_order.admin,
    // deadlines immutable (they're set at placement)
    new_order.accept_deadline == old_order.accept_deadline,
    new_order.complete_deadline == old_order.complete_deadline,
    // the fee the user agreed to at placement cannot be edited afterwards
    // by anyone, which is the whole point of fixing it there
    new_order.fee_bps == old_order.fee_bps,
    new_order.fee_addr == old_order.fee_addr,
  }
}

/// Every branch that produces a continuing output must say what happens
/// to `resolve_deadline`. It is NOT in preserves_escrow because exactly
/// one branch is allowed to change it — RaiseDispute, which sets the
/// clock — and folding it in here would silently permit that branch to
/// leave it at zero, which is a dispute that never times out.
pub fn keeps_resolve_deadline(old_order: Order, new_order: Order) -> Bool {
  new_order.resolve_deadline == old_order.resolve_deadline
}

/// The fee owed on an order, in USDC units.
///
/// Truncating division, deliberately: the remainder stays with the
/// merchant rather than the fee address, so rounding can never leave the
/// merchant short of what they were quoted.
pub fn fee_of(order: Order) -> Int {
  order.usdc_amount * order.fee_bps / 10_000
}

/// What the merchant is owed once the fee is taken out.
pub fn merchant_share(order: Order) -> Int {
  order.usdc_amount - fee_of(order)
}

/// True if a release transaction pays both the merchant and the fee
/// address what they are owed.
///
/// Both legs are checked together because either one alone is satisfiable
/// by a transaction that shorts the other.
pub fn pays_out(
  outputs: List<Output>,
  order: Order,
  merchant: VerificationKeyHash,
) -> Bool {
  let fee = fee_of(order)
  let to_merchant = value_paid_to_pkh(
    outputs,
    merchant,
    order.usdc_policy,
    order.usdc_name,
  )
  and {
    to_merchant >= merchant_share(order),
    // A zero fee needs no output, and requiring one would force every
    // release to carry a dust UTXO.
    fee == 0 || value_paid_to_pkh(
      outputs,
      order.fee_addr,
      order.usdc_policy,
      order.usdc_name,
    ) >= fee,
  }
}

/// Sum of a specific asset paid to a given verification key address.
pub fn value_paid_to_pkh(
  outputs: List<Output>,
  pkh: VerificationKeyHash,
  policy: ByteArray,
  name: ByteArray,
) -> Int {
  list.foldr(
    outputs,
    0,
    fn(o, acc) {
      when o.address.payment_credential is {
        VerificationKey(h) ->
          if h == pkh {
            acc + asset_qty(o.value, policy, name)
          } else {
            acc
          }
        _ -> acc
      }
    },
  )
}

/// How many DISTINCT keys from `required` signed this transaction.
///
/// WHY DISTINCT. A resolver list holding the same key twice would let one
/// signature satisfy a threshold of two — a 1-of-N wearing an N-of-M's
/// clothes, and invisible to anyone reading the threshold alone.
/// `opens_honestly` also refuses duplicates when the order is created, so
/// this is the second of two locks rather than the only one.
pub fn count_signed(
  signatories: List<VerificationKeyHash>,
  required: List<VerificationKeyHash>,
) -> Int {
  required
    |> list.unique()
    |> list.filter(fn(k) { list.has(signatories, k) })
    |> list.length()
}
