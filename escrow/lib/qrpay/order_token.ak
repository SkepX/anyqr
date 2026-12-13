//// The order token: one NFT per order, minted when the escrow is locked.
////
//// WHY IT EXISTS. Paying INTO a script address does not run the script —
//// only spending does. So before this, the buyer wrote the whole datum
//// themselves at placeOrder and the validator later enforced whatever
//// they had written. A buyer who built their own transaction set
//// `fee_bps` to zero and anyqr earned nothing; the deadlines were theirs
//// to choose too.
////
//// Minting is the one moment the chain can inspect a datum being created,
//// because a minting policy runs then. So the token is minted at lock,
//// its policy checks the datum, and every spend branch requires the token
//// to be present — which is what makes the policy's checks bind for the
//// whole life of the order rather than only at the start.
////
//// The token is burned when the order terminates. An order token that
//// outlived its order would be a name with nothing behind it.

use aiken/collection/list
use cardano/assets.{PolicyId, Value, flatten, quantity_of}
use cardano/transaction.{Input, Output}
use qrpay/types.{Order, Placed, Settlement, Stablecoin}

/// The token's asset name is the order id, so one order has exactly one
/// token and nobody can choose which order they are minting for.
pub fn token_name(order: Order) -> ByteArray {
  order.order_id
}

/// Exactly one token of `name`, minted (+1) under `policy`.
pub fn mints_one(minted: Value, policy: PolicyId, name: ByteArray) -> Bool {
  flatten(minted) == [(policy, name, 1)]
}

/// Exactly one token of `name`, burned (-1) under `policy`.
pub fn burns_one(minted: Value, policy: PolicyId, name: ByteArray) -> Bool {
  flatten(minted) == [(policy, name, -1)]
}

/// Nothing minted or burned at all.
pub fn mints_nothing(minted: Value) -> Bool {
  flatten(minted) == []
}

/// Does this output carry exactly one of the order's token?
pub fn holds_token(out: Output, policy: PolicyId, name: ByteArray) -> Bool {
  quantity_of(out.value, policy, name) == 1
}

/// Does the input being spent carry the order's token?
///
/// Checked on EVERY branch. Without it the policy's checks would bind only
/// at placement: a buyer could lock funds at this address with a datum of
/// their choosing and no token, then spend it under rules the policy never
/// saw.
pub fn input_holds_token(
  input: Input,
  policy: PolicyId,
  name: ByteArray,
) -> Bool {
  holds_token(input.output, policy, name)
}

/// Is a freshly minted order's datum one the policy will stand behind?
///
/// `fee_addr` and `min_fee_bps` are the validator's PARAMETERS, supplied
/// when the script is deployed rather than compiled into the source — so
/// the same code serves Preprod and mainnet, and choosing the fee address
/// does not mean editing and re-auditing the validator.
///
/// `latest_now` is the UPPER bound of the lock's validity range: the
/// latest the transaction can land. See `helpers.lower_bound`.
pub fn opens_honestly(
  order: Order,
  fee_addr: ByteArray,
  min_fee_bps: Int,
  settlement: Settlement,
  latest_now: Int,
  locked: Value,
) -> Bool {
  and {
    // A new order has no history and no merchant.
    (order.status == Placed)?,
    (order.merchant == None)?,
    (order.merchant_pubkey == #"")?,
    (order.merchant_aid == None)?,
    (order.max_order_usdc == None)?,
    (order.encrypted_payment_addr == #"")?,
    (order.dispute_deadline == 0)?,
    (order.resolve_deadline == 0)?,
    // THE RESOLVER SET IS CHECKED HERE, where the datum is created, and
    // nowhere else it could be. A threshold of 0 would let an unsigned
    // Resolve pass; a threshold above the number of resolvers would make
    // Resolve impossible, leaving a disputed order with only the timeout
    // and so always refunding the buyer however clearly the merchant
    // paid. Duplicates are the subtle one: [A, A, B] with a threshold of
    // 2 is satisfied by A alone, which is a 1-of-3 that reads as a 2-of-3.
    (order.resolver_threshold >= 1)?,
    (order.resolver_threshold <= list.length(order.resolvers))?,
    (list.length(list.unique(order.resolvers)) == list.length(order.resolvers))?,
    // AND WHICH resolvers, and which stablecoin. The shape checks above
    // keep a deployment's own parameters sane; these stop a buyer choosing
    // the people who will judge their dispute, or the coin they pay in.
    // See `Settlement`.
    (order.resolvers == settlement.resolvers)?,
    (order.resolver_threshold == settlement.resolver_threshold)?,
    list.has(
      settlement.stablecoins,
      Stablecoin { policy: order.usdc_policy, name: order.usdc_name },
    )?,
    // THE FEE IS NOT THE BUYER'S TO CHOOSE. Both the rate and the
    // destination are fixed by the deployed parameters.
    (order.fee_addr == fee_addr)?,
    (order.fee_bps >= min_fee_bps)?,
    // The merchant must be able to accept: the deadline is still ahead
    // however late this transaction lands. Checked against the lower
    // bound, a backdated range locked an order that had already expired
    // (review-v1, F-01). Neither deadline is capped, and a buyer may
    // cancel a Placed order at any time whatever its accept deadline.
    (order.accept_deadline > latest_now)?,
    (order.complete_deadline > order.accept_deadline)?,
    // The escrow has to actually contain what the datum claims.
    (quantity_of(locked, order.usdc_policy, order.usdc_name) == order.usdc_amount)?,
    (order.usdc_amount > 0)?,
  }
}

/// The single output at `address` — refuses a transaction that creates two
/// and leaves a reader to guess which is the order.
pub fn sole_output_at(
  outputs: List<Output>,
  same: fn(Output) -> Bool,
) -> Option<Output> {
  when list.filter(outputs, same) is {
    [only] -> Some(only)
    _ -> None
  }
}
