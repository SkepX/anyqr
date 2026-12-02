use aiken/crypto.{VerificationKeyHash}
use cardano/assets.{AssetName, PolicyId}

/// What every order at one deployment settles in, and who settles its
/// disputes. A validator PARAMETER, like the fee address.
///
/// WHY PINNED. The order datum carries the stablecoin and the resolver set,
/// and the buyer writes the datum. Checking only their SHAPE let a buyer
/// lock a worthless token under the right quantity, or name themselves the
/// sole resolver — then, once a merchant had paid the shop in real money,
/// raise a dispute and resolve it to themselves. Pinned here, every order
/// at this address settles in one of the listed stablecoins under one
/// resolver set, and changing either is a new deployment at a new address.
pub type Settlement {
  /// The coins an order may lock. Each order names ONE of these in its
  /// datum, and every payout reads the order's own coin, so a USDM order
  /// settles in USDM and a USDCx order in USDCx.
  stablecoins: List<Stablecoin>,
  resolvers: List<VerificationKeyHash>,
  resolver_threshold: Int,
}

/// A fungible token, named by its policy and asset name.
pub type Stablecoin {
  policy: PolicyId,
  name: AssetName,
}

/// Lifecycle of a single escrow order.
///
/// Placed    -> user locked USDC; awaiting a merchant to accept.
/// Accepted  -> a merchant took the order; user should push encrypted UPI id.
/// Paid      -> merchant signalled the fiat leg completed without the user
///              confirming. Merchant can claim the USDC once the dispute
///              window elapses, unless a dispute is raised. A user who is
///              present skips this state entirely via ConfirmAndRelease.
/// Disputed  -> either party escalated; admin resolves.
pub type Status {
  Placed
  Accepted
  Paid
  Disputed
}

/// A single order lives as a UTXO at the escrow validator address.
/// The `usdc_amount` of asset `(usdc_policy, usdc_name)` is locked alongside.
pub type Order {
  /// Unique id. In practice = tx hash of the placeOrder tx, set off-chain
  /// so the SDK can reference it before the tx confirms.
  order_id: ByteArray,
  /// Pkh of the user who placed the order.
  user: VerificationKeyHash,
  /// Pkh of the merchant who accepted. `None` until Accepted.
  merchant: Option<VerificationKeyHash>,
  /// Merchant's secp256k1 pubkey (uncompressed, no 0x04 prefix) for ECIES
  /// encryption of the payment address. Empty until Accepted.
  merchant_pubkey: ByteArray,
  /// Which asset is escrowed.
  usdc_policy: PolicyId,
  usdc_name: AssetName,
  /// Amount of USDC (6dp).
  usdc_amount: Int,
  /// Fiat currency code, e.g. "INR".
  fiat_currency: ByteArray,
  /// Fiat amount in the smallest unit (paise, cents, etc).
  fiat_amount: Int,
  /// ECIES ciphertext of the target UPI/PIX/etc address, encrypted for the
  /// merchant. Empty until user pushes it via SetPaymentAddr.
  encrypted_payment_addr: ByteArray,
  /// Current lifecycle status.
  status: Status,
  /// POSIX ms after which the user can cancel if no merchant accepted.
  accept_deadline: Int,
  /// POSIX ms after which the user can force-refund if the merchant
  /// accepted but never called Complete.
  complete_deadline: Int,
  /// POSIX ms until which the user can dispute after MarkPaid.
  dispute_deadline: Int,
  /// Admin (resolver) pkh. Only used on Resolve.
  admin: VerificationKeyHash,
  /// The merchant's CIP-0170 AID, CESR qb64 as ASCII bytes. `None` until
  /// Accepted. Recorded so an order can be tied to a verifiable identity
  /// rather than to a bare key hash.
  merchant_aid: Option<ByteArray>,
  /// Per-order ceiling the merchant declared when accepting, in USDC
  /// units. `None` until Accepted. SELF-DECLARED: it protects a merchant
  /// from taking an order larger than they meant to, and is not a
  /// reputation check — enforcing a reputation-derived limit needs the
  /// identity record as a reference input, which is still to come.
  max_order_usdc: Option<Int>,
  /// anyqr's fee on this order, in basis points of `usdc_amount`. Agreed
  /// by the user at placement, since they are the one paying it. Zero is
  /// valid and means no fee.
  fee_bps: Int,
  /// Where the fee is paid. Fixed at placement alongside `fee_bps` so the
  /// user can see both before signing.
  fee_addr: VerificationKeyHash,
  /// POSIX ms after which an unresolved dispute refunds the buyer.
  ///
  /// Zero until RaiseDispute sets it. Before this existed, a Disputed
  /// order could only ever move if the admin signed Resolve — Refund and
  /// ConfirmAndRelease both exclude Disputed — so a lost or unavailable
  /// admin key meant the escrow was locked permanently. "Worst case is
  /// delay, not loss" was not true of the one branch that most needed it.
  ///
  /// Appended last for the same reason the Action constructors are: field
  /// position is the encoding, so adding above would renumber a datum the
  /// SDK already speaks.
  resolve_deadline: Int,
  /// Keys that may settle a dispute, and how many of them must sign.
  ///
  /// Replaces the single `admin` pkh, which is retained above only so
  /// that field order stays append-only. `admin` is NO LONGER consulted:
  /// one key deciding where disputed funds go was a single point for a
  /// wrong decision — error, coercion, or a compromised key favouring a
  /// colluding merchant. It was never a theft risk, since the validator
  /// only ever lets funds reach `user` or `merchant`.
  ///
  /// `opens_honestly` requires a threshold of at least 1, no more than
  /// the number of resolvers, and no duplicates among them.
  resolvers: List<VerificationKeyHash>,
  /// How many distinct resolvers must sign a `Resolve`.
  resolver_threshold: Int,
}

/// Actions on an escrow UTXO.
pub type Action {
  /// Merchant claims the order, publishing their ECIES pubkey, their AID
  /// and the largest order they are willing to take.
  Accept {
    merchant: VerificationKeyHash,
    merchant_pubkey: ByteArray,
    merchant_aid: ByteArray,
    max_order_usdc: Int,
  }
  /// User attaches the encrypted payment address after seeing merchant pubkey.
  SetPaymentAddr { encrypted: ByteArray }
  /// User (or fast-path merchant) marks the fiat leg as sent. Starts dispute
  /// window.
  MarkPaid
  /// Merchant claims the locked USDC. Only valid after dispute_deadline
  /// and while status is Paid.
  Complete
  /// User cancels an unaccepted order and reclaims USDC.
  CancelUnaccepted
  /// User force-refunds after the merchant accepted but never completed.
  Refund
  /// Either party escalates to admin.
  RaiseDispute
  /// Admin decides winner. `to_merchant: True` -> USDC to merchant.
  Resolve { to_merchant: Bool }
  /// User confirms the fiat arrived and the escrow pays the merchant in the
  /// same transaction. The happy path: three transactions per order, no
  /// dispute window, and no third party pushing the release.
  ///
  /// Appended last on purpose. Aiken encodes a constructor by its position
  /// in this declaration, so inserting above would renumber every redeemer
  /// the SDK already speaks.
  ConfirmAndRelease
  /// An unresolved dispute times out and the buyer is refunded.
  ///
  /// Needs no signature, for the reason Complete needs none: the escrow
  /// can only go to one party, and only after a deadline, so anyone may
  /// push it. That is what makes the refund automatic rather than a
  /// favour the buyer has to ask someone for.
  TimeoutRefund
}
