//// Rules for the identity state thread, as pure functions.
////
//// Kept out of the validator so each rule can be tested on its own —
//// `identity_tests.ak` exercises these directly, and the validator file
//// exercises them through a whole transaction. A rule that is only ever
//// tested through a transaction is a rule whose edges nobody has looked at.
////
//// WHAT THESE RULES CAN AND CANNOT SEE. A Plutus V3 script context carries
//// no transaction metadata — the stdlib says so itself: "on-chain scripts
//// can't see ... just transaction metadata". So nothing here can check the
//// CIP-0170 envelope at label 170, the anyqr record at 1170, or the CIP-20
//// tag at 674. What the thread does instead is carry the digest and the
//// AID in a datum these rules DO check, and the SDK derives the envelope
//// from that same datum, so the two cannot diverge through our builder. A
//// verifier comparing the thread's digest to the envelope's catches the
//// one case left, which is someone bypassing the builder entirely.

use aiken/collection/list
use aiken/crypto
use aiken/primitive/bytearray

/// CESR qb64 for a Blake3-256 digest: derivation code `E` then 43
/// base64url characters, 44 in all.
pub const qb64_digest_len: Int = 44

/// ASCII `E`, the CESR derivation code for Blake3-256.
pub const cesr_code_e: Int = 0x45

/// Is this byte a base64url character?
///
/// `A-Z a-z 0-9 - _`. The URL alphabet, so `+` and `/` are NOT accepted:
/// a digest written in standard base64 is a different string from the one
/// signify produces, and accepting both would let two spellings of the
/// same digest through.
pub fn is_base64url_byte(b: Int) -> Bool {
  or {
    b >= 0x41 && b <= 0x5a,
    b >= 0x61 && b <= 0x7a,
    b >= 0x30 && b <= 0x39,
    b == 0x2d,
    b == 0x5f,
  }
}

/// A well-formed CESR qb64 digest under code `E`.
///
/// Checked on-chain because the digest is the field that makes the thread
/// a record rather than a counter. An unparseable digest in enforced state
/// would be worse than none: it would look like evidence.
pub fn is_qb64_digest(value: ByteArray) -> Bool {
  and {
    bytearray.length(value) == qb64_digest_len,
    bytearray.at(value, 0) == cesr_code_e,
    bytearray.foldr(value, True, fn(b, acc) { acc && is_base64url_byte(b) }),
  }
}

/// A CESR qb64 identifier: 44 characters of base64url.
///
/// The code byte is NOT pinned the way the digest's is. AIDs come in
/// several derivations — `E` for self-addressing, `B` for a non-transferable
/// basic identifier, `D` for a transferable one — and pinning one here
/// would reject identifiers CIP-0170 permits.
pub fn is_qb64_aid(value: ByteArray) -> Bool {
  and {
    bytearray.length(value) == qb64_digest_len,
    bytearray.foldr(value, True, fn(b, acc) { acc && is_base64url_byte(b) }),
  }
}

/// The asset name of an AID's thread token.
///
/// A hash, not the AID itself: an asset name is capped at 32 bytes and a
/// qb64 AID is 44. Blake2b-224 gives 28, and the derivation is one-way and
/// total, so exactly one token name exists per AID and nobody can choose
/// which thread they open.
pub fn thread_name(aid: ByteArray) -> ByteArray {
  crypto.blake2b_224(aid)
}

/// Does exactly one token of `name` under `policy` appear in `minted`?
pub fn mints_exactly_one(
  minted: List<(ByteArray, ByteArray, Int)>,
  policy: ByteArray,
  name: ByteArray,
) -> Bool {
  minted == [(policy, name, 1)]
}

/// Is `at` inside the transaction's validity range?
///
/// "lastAt = now" cannot mean equality: a builder does not know the slot
/// its transaction will land in. It means the stamp falls inside the window
/// the transaction itself declares, which is the tightest honest reading
/// and the one a verifier can repeat.
pub fn stamped_now(at: Int, lower: Int, upper: Int) -> Bool {
  and {
    at >= lower,
    at <= upper,
  }
}

/// Does `new` advance `old` by exactly one anchor, keeping the AID?
///
/// The AID is immutable: a thread is one identifier's log, and letting it
/// change would let a desk inherit another's history. The counter moves by
/// one and only up, so the thread is a log rather than a scratch pad.
pub fn advances(
  old_aid: ByteArray,
  old_anchors: Int,
  new_aid: ByteArray,
  new_anchors: Int,
  new_digest: ByteArray,
) -> Bool {
  and {
    new_aid == old_aid,
    new_anchors == old_anchors + 1,
    is_qb64_digest(new_digest),
  }
}

/// How many of `outputs` sit at `address` — used to refuse a transaction
/// that produces two threads and leaves a reader to guess.
pub fn count_at(outputs: List<a>, predicate: fn(a) -> Bool) -> Int {
  list.length(list.filter(outputs, predicate))
}
