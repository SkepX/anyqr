//// The identity state thread.
////
//// One UTxO per AID, carrying that identifier's anchor count, the time of
//// its most recent anchor, and the digest that anchor attested. Publishing
//// an anchor spends the thread and recreates it one step on.
////
//// WHY A THREAD RATHER THAN NOTHING. Three things were missing, and only
//// two of them are fully fixable on chain.
////
////   - There was no identity state at all, so "has this AID anchored?"
////     meant scanning the last hundred transactions at label 1170 and
////     parsing each one. That is O(history), it cannot answer past the
////     window, and it is a large part of why this project kept meeting
////     Blockfrost's rate limits. A thread makes it one UTxO lookup.
////
////   - Nothing ordered anchors. A record meant to sit beside a key event
////     log was a pile, not a log. `anchors` advances by exactly one and
////     only upward, so the thread is ordered by construction.
////
////   - Nothing bound an anchor to enforced state. This one is only PARTLY
////     fixed, and the limit is the ledger's rather than ours: a Plutus V3
////     script context carries no transaction metadata, so no validator on
////     Cardano can read the CIP-0170 envelope at label 170, the anyqr
////     record at 1170, or the CIP-20 tag at 674. What this validator does
////     instead is enforce the digest and AID in a datum, and the SDK
////     derives the envelope from that same datum so our builder cannot
////     produce two different answers. A verifier comparing the thread's
////     digest against the envelope's catches the remaining case, which is
////     somebody bypassing the builder.
////
//// It is NOT custodial. The thread holds min-ADA and its own token and
//// never a user's stablecoin. There is no admin key, no oracle and no
//// server signature anywhere below — an anchor is authorised by holding
//// the thread, and the thread is opened by whoever first anchors the AID.

use aiken/collection/list
use aiken/interval
use cardano/address.{Address, Script}
use cardano/assets.{
  PolicyId, flatten, from_asset, from_lovelace, merge, quantity_of,
}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
// Read from the escrow's helpers, not modified: invariant 1 freezes that
// file's CONTENTS, and both bounds already exist there.
use qrpay/helpers.{lower_bound, upper_bound}
use qrpay/identity_rules.{
  advances, is_qb64_aid, is_qb64_digest, mints_exactly_one, stamped_now,
  thread_name,
}

/// One AID's anchor log.
///
/// Four fields and no more. The record itself is deliberately NOT here: it
/// would bloat the output and charge for the same bytes twice, once in the
/// datum and once in the metadata. The digest is what makes this a record
/// rather than a counter, because it says WHAT was anchored, not merely
/// that something was.
pub type IdentityState {
  /// The AID this thread belongs to, CESR qb64 as ASCII bytes. Immutable.
  aid: ByteArray,
  /// Anchors published under this AID. Advances by exactly one.
  anchors: Int,
  /// POSIX ms of this anchor, inside the transaction's validity range.
  last_at: Int,
  /// The CESR qb64 digest this anchor attested, code `E`.
  digest: ByteArray,
}

/// Actions on a thread.
///
/// APPEND ONLY from this, its first commit. Aiken encodes a constructor by
/// its position in the declaration, so a constructor's index is its on-chain
/// tag: inserting above `Anchor` would renumber a redeemer the SDK already
/// speaks. New actions go at the end, always.
pub type IdentityAction {
  /// Publish an anchor: advance the thread and recreate it.
  Anchor
}

validator identity {
  /// Open a thread by minting its token.
  ///
  /// WHY A MINT, AND NOT A PLAIN PAY TO THE SCRIPT. Paying to a script
  /// address does not run the script — only spending does. So with a plain
  /// pay, anyone could create a second UTxO at this address claiming the
  /// same AID with any anchor count they liked, and a reader asking "what
  /// is this AID's thread?" would find several and have no way to choose.
  /// The whole point of the thread is that the answer is unambiguous.
  ///
  /// A mint is the only moment the chain can enforce uniqueness, because
  /// the policy runs at creation. The token name is blake2b_224 of the AID,
  /// so exactly one name exists per identifier and nobody chooses which
  /// thread they open. The policy id is this validator's own hash, which
  /// means the token can only ever live at this address.
  mint(_redeemer: IdentityAction, policy: PolicyId, tx: Transaction) {
    let own = Address {
      payment_credential: Script(policy),
      stake_credential: None,
    }
    expect [out] = list.filter(tx.outputs, fn(o) { o.address == own })
    expect InlineDatum(data) = out.datum
    expect state: IdentityState = data
    let lower = lower_bound(tx.validity_range)
    let upper = upper_bound(tx.validity_range)
    and {
      // Exactly one token, named for the AID the datum claims. Minting two,
      // or one under another name, would reopen the ambiguity a mint exists
      // to close.
      mints_exactly_one(flatten(tx.mint), policy, thread_name(state.aid))?,
      quantity_of(out.value, policy, thread_name(state.aid)) == 1,
      // A thread opens AT its first anchor, not empty: a thread that exists
      // but attests nothing is state with no record in it.
      (state.anchors == 1)?,
      is_qb64_aid(state.aid)?,
      is_qb64_digest(state.digest)?,
      stamped_now(state.last_at, lower, upper)?,
    }
  }

  /// Publish an anchor against an existing thread.
  spend(
    datum_opt: Option<IdentityState>,
    _redeemer: IdentityAction,
    utxo_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(old) = datum_opt
    expect Some(own_input): Option<Input> = list.find(
      tx.inputs,
      fn(i) { i.output_reference == utxo_ref },
    )
    let own_address = own_input.output.address
    expect Script(policy) = own_address.payment_credential

    // Exactly one continuing output. Two would fork the thread and leave a
    // reader to guess which is current, which is the condition this design
    // exists to remove.
    expect [cont] = list.filter(tx.outputs, fn(o) { o.address == own_address })
    expect InlineDatum(data) = cont.datum
    expect new: IdentityState = data
    let lower = lower_bound(tx.validity_range)
    let upper = upper_bound(tx.validity_range)
    let name = thread_name(old.aid)

    and {
      // Nothing is minted here. The token already exists; a spend that also
      // minted could open a second thread for another AID under cover of
      // advancing this one.
      (flatten(tx.mint) == [])?,
      // The token moves with the thread, or the thread is not this thread.
      (quantity_of(own_input.output.value, policy, name) == 1)?,
      (quantity_of(cont.value, policy, name) == 1)?,
      advances(old.aid, old.anchors, new.aid, new.anchors, new.digest)?,
      stamped_now(new.last_at, lower, upper)?,
    }
  }

  else(_ctx) {
    fail @"identity validator does not accept other script purposes"
  }
}

// ============================================================================
// Tests — one permit per on-chain rule, and one violation of each
// ============================================================================
//
// The predicates have their own tests in lib/qrpay/identity_tests.ak. These
// drive them through a whole transaction, because a rule can be correct in
// isolation and still be wired to the wrong field.

const t_policy: ByteArray =
  #"12f27fa8961630caddf6b22914d4cfadb62889e4366e946797199ba0"

const t_aid: ByteArray = "EB6PUZfA5yQ7lhML13700ocRefhNb9qTtBEH30jvHaau"

const t_digest: ByteArray = "EH0FrLKfcbFyjYSOcnSdhjO_g7xN4UvDoDDWXl7dH0Fr"

const t_digest2: ByteArray = "EJyL5RSc1Yb5OqXiyngoXnSKyeD12fRgpAqT1stBmW7R"

fn t_addr() -> Address {
  Address { payment_credential: Script(t_policy), stake_credential: None }
}

fn t_state(anchors: Int, at: Int, digest: ByteArray) -> IdentityState {
  IdentityState { aid: t_aid, anchors, last_at: at, digest }
}

/// An output at the thread's address carrying its token.
fn t_out(state: IdentityState, token_qty: Int) -> Output {
  Output {
    address: t_addr(),
    value: merge(
      from_lovelace(2_000_000),
      from_asset(t_policy, thread_name(state.aid), token_qty),
    ),
    datum: InlineDatum(state),
    reference_script: None,
  }
}

fn t_input(state: IdentityState) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: #"beef",
      output_index: 0,
    },
    output: t_out(state, 1),
  }
}

// --- opening a thread -------------------------------------------------------

test mint_opens_a_thread() {
  let state = t_state(1, 1_500, t_digest)
  let tx = Transaction {
    ..placeholder,
    mint: from_asset(t_policy, thread_name(t_aid), 1),
    outputs: [t_out(state, 1)],
    validity_range: interval.between(1_000, 2_000),
  }
  identity.mint(Anchor, t_policy, tx)
}

/// Two tokens would be two threads for one AID, and a reader asking which
/// is current would have no way to answer.
test mint_rejects_two_tokens() fail {
  let state = t_state(1, 1_500, t_digest)
  let tx = Transaction {
    ..placeholder,
    mint: from_asset(t_policy, thread_name(t_aid), 2),
    outputs: [t_out(state, 2)],
    validity_range: interval.between(1_000, 2_000),
  }
  identity.mint(Anchor, t_policy, tx)
}

/// A token not named for the datum's AID would let someone open a thread
/// under a name they chose rather than one the AID determines.
test mint_rejects_a_mismatched_token_name() fail {
  let state = t_state(1, 1_500, t_digest)
  let tx = Transaction {
    ..placeholder,
    mint: from_asset(t_policy, #"00112233445566778899aabbccddeeff00112233", 1),
    outputs: [t_out(state, 1)],
    validity_range: interval.between(1_000, 2_000),
  }
  identity.mint(Anchor, t_policy, tx)
}

/// A thread opens AT its first anchor. One opening at zero is state with
/// no record in it, which is the write-only case this design must not have.
test mint_rejects_opening_empty() fail {
  let state = t_state(0, 1_500, t_digest)
  let tx = Transaction {
    ..placeholder,
    mint: from_asset(t_policy, thread_name(t_aid), 1),
    outputs: [t_out(state, 1)],
    validity_range: interval.between(1_000, 2_000),
  }
  identity.mint(Anchor, t_policy, tx)
}

test mint_rejects_a_malformed_digest() fail {
  let state = t_state(1, 1_500, "not-a-cesr-digest")
  let tx = Transaction {
    ..placeholder,
    mint: from_asset(t_policy, thread_name(t_aid), 1),
    outputs: [t_out(state, 1)],
    validity_range: interval.between(1_000, 2_000),
  }
  identity.mint(Anchor, t_policy, tx)
}

test mint_rejects_a_stamp_outside_the_range() fail {
  let state = t_state(1, 9_999, t_digest)
  let tx = Transaction {
    ..placeholder,
    mint: from_asset(t_policy, thread_name(t_aid), 1),
    outputs: [t_out(state, 1)],
    validity_range: interval.between(1_000, 2_000),
  }
  identity.mint(Anchor, t_policy, tx)
}

// --- advancing a thread -----------------------------------------------------

fn t_spend_tx(old: IdentityState, new: IdentityState) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [t_input(old)],
    outputs: [t_out(new, 1)],
    validity_range: interval.between(1_000, 2_000),
  }
}

test spend_advances_a_thread() {
  let old = t_state(4, 500, t_digest)
  let new = t_state(5, 1_500, t_digest2)
  let input = t_input(old)
  identity.spend(
    Some(old),
    Anchor,
    input.output_reference,
    t_spend_tx(old, new),
  )
}

test spend_rejects_standing_still() fail {
  let old = t_state(4, 500, t_digest)
  let new = t_state(4, 1_500, t_digest2)
  let input = t_input(old)
  identity.spend(
    Some(old),
    Anchor,
    input.output_reference,
    t_spend_tx(old, new),
  )
}

test spend_rejects_skipping_ahead() fail {
  let old = t_state(4, 500, t_digest)
  let new = t_state(6, 1_500, t_digest2)
  let input = t_input(old)
  identity.spend(
    Some(old),
    Anchor,
    input.output_reference,
    t_spend_tx(old, new),
  )
}

/// A thread is one identifier's log, so the AID cannot be rewritten into
/// someone else's and inherit their count.
test spend_rejects_a_rewritten_aid() fail {
  let old = t_state(4, 500, t_digest)
  let new = IdentityState {
    aid: "BBilc4-L3tFUnfM_wJr4S4OJanAv_VmF_dJNN6vkf2Ha",
    anchors: 5,
    last_at: 1_500,
    digest: t_digest2,
  }
  let input = t_input(old)
  identity.spend(
    Some(old),
    Anchor,
    input.output_reference,
    t_spend_tx(old, new),
  )
}

test spend_rejects_a_malformed_digest() fail {
  let old = t_state(4, 500, t_digest)
  let new = t_state(5, 1_500, "nope")
  let input = t_input(old)
  identity.spend(
    Some(old),
    Anchor,
    input.output_reference,
    t_spend_tx(old, new),
  )
}

test spend_rejects_a_stamp_outside_the_range() fail {
  let old = t_state(4, 500, t_digest)
  let new = t_state(5, 9_999, t_digest2)
  let input = t_input(old)
  identity.spend(
    Some(old),
    Anchor,
    input.output_reference,
    t_spend_tx(old, new),
  )
}

/// Dropping the token detaches the thread from its identity: the UTxO
/// would still be at this address, but nothing would mark it as THE thread.
test spend_rejects_dropping_the_token() fail {
  let old = t_state(4, 500, t_digest)
  let new = t_state(5, 1_500, t_digest2)
  let input = t_input(old)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_out(new, 0)],
    validity_range: interval.between(1_000, 2_000),
  }
  identity.spend(Some(old), Anchor, input.output_reference, tx)
}

/// A spend that also mints could open a second AID's thread under cover of
/// advancing this one, with only one script invocation to pay for.
test spend_rejects_minting_alongside() fail {
  let old = t_state(4, 500, t_digest)
  let new = t_state(5, 1_500, t_digest2)
  let input = t_input(old)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    mint: from_asset(t_policy, #"00112233445566778899aabbccddeeff00112233", 1),
    outputs: [t_out(new, 1)],
    validity_range: interval.between(1_000, 2_000),
  }
  identity.spend(Some(old), Anchor, input.output_reference, tx)
}

/// Two continuing outputs would fork the thread and leave a reader to
/// guess which one is current.
test spend_rejects_forking_the_thread() fail {
  let old = t_state(4, 500, t_digest)
  let new = t_state(5, 1_500, t_digest2)
  let input = t_input(old)
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [t_out(new, 1), t_out(new, 1)],
    validity_range: interval.between(1_000, 2_000),
  }
  identity.spend(Some(old), Anchor, input.output_reference, tx)
}
