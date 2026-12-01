//// Unit tests for the identity thread's rules.
////
//// These exercise the predicates directly, at their edges. The whole
//// transaction paths live beside the validator; these are here because a
//// rule tested only through a transaction is a rule whose boundaries
//// nobody has actually looked at — one byte either side of a length, one
//// character outside an alphabet.

use aiken/primitive/bytearray
use qrpay/identity_rules.{
  advances, is_base64url_byte, is_qb64_aid, is_qb64_digest, mints_exactly_one,
  stamped_now, thread_name,
}

/// 44 characters: code `E` then 43 of base64url.
const good_digest: ByteArray = "EH0FrLKfcbFyjYSOcnSdhjO_g7xN4UvDoDDWXl7dH0Fr"

const good_aid: ByteArray = "EB6PUZfA5yQ7lhML13700ocRefhNb9qTtBEH30jvHaau"

// ---------------------------------------------------------------------------
// the digest alphabet
// ---------------------------------------------------------------------------

test base64url_accepts_its_alphabet() {
  and {
    is_base64url_byte(0x41),
    // A
    is_base64url_byte(0x5a),
    // Z
    is_base64url_byte(0x61),
    // a
    is_base64url_byte(0x7a),
    // z
    is_base64url_byte(0x30),
    // 0
    is_base64url_byte(0x39),
    // 9
    is_base64url_byte(0x2d),
    // -
    is_base64url_byte(0x5f),
  }
}

/// `+` and `/` are standard base64, not base64url. Accepting them would
/// let two spellings of one digest through, and the thread's digest is
/// compared against the envelope's by string equality.
test base64url_rejects_standard_base64_characters() {
  and {
    !is_base64url_byte(0x2b),
    // +
    !is_base64url_byte(0x2f),
  }
}

test base64url_rejects_punctuation_and_space() {
  and {
    !is_base64url_byte(0x20),
    !is_base64url_byte(0x3d),
    !is_base64url_byte(0x0),
  }
}

// ---------------------------------------------------------------------------
// qb64 digest
// ---------------------------------------------------------------------------

test digest_accepts_a_well_formed_one() {
  is_qb64_digest(good_digest)
}

test digest_rejects_one_byte_short() {
  !is_qb64_digest("EH0FrLKfcbFyjYSOcnSdhjO_g7xN4UvDoDDWXl7dH0F")
}

test digest_rejects_one_byte_long() {
  !is_qb64_digest("EH0FrLKfcbFyjYSOcnSdhjO_g7xN4UvDoDDWXl7dH0Frx")
}

/// The code byte IS pinned for a digest: CIP-0170 says `d` is Blake3-256
/// under code `E`, so a `D`-coded value of the right length is a different
/// kind of thing wearing the right shape.
test digest_rejects_a_wrong_derivation_code() {
  !is_qb64_digest("DH0FrLKfcbFyjYSOcnSdhjO_g7xN4UvDoDDWXl7dH0Fr")
}

test digest_rejects_a_character_outside_the_alphabet() {
  !is_qb64_digest("EH0FrLKfcbFyjYSOcnSdhjO+g7xN4UvDoDDWXl7dH0Fr")
}

test digest_rejects_empty() {
  !is_qb64_digest("")
}

// ---------------------------------------------------------------------------
// qb64 aid
// ---------------------------------------------------------------------------

test aid_accepts_a_well_formed_one() {
  is_qb64_aid(good_aid)
}

/// Unlike the digest, an AID's code is NOT pinned: `E`, `B` and `D` are all
/// legitimate derivations under CIP-0170, and pinning one would reject
/// identifiers the spec allows.
test aid_accepts_other_derivation_codes() {
  and {
    is_qb64_aid("BBilc4-L3tFUnfM_wJr4S4OJanAv_VmF_dJNN6vkf2Ha"),
    is_qb64_aid("DB6PUZfA5yQ7lhML13700ocRefhNb9qTtBEH30jvHaau"),
  }
}

test aid_rejects_a_wrong_length() {
  !is_qb64_aid("EB6PUZfA5yQ7lhML13700ocRefhNb9qTtBEH30jvHaa")
}

// ---------------------------------------------------------------------------
// the thread token's name
// ---------------------------------------------------------------------------

/// 28 bytes, so it fits the 32-byte asset-name cap that a 44-byte qb64 AID
/// does not.
test thread_name_is_28_bytes() {
  bytearray.length(thread_name(good_aid)) == 28
}

/// One AID, one name: nobody chooses which thread they open.
test thread_name_is_deterministic() {
  thread_name(good_aid) == thread_name(good_aid)
}

test thread_name_differs_between_aids() {
  thread_name(good_aid) != thread_name(
    "BBilc4-L3tFUnfM_wJr4S4OJanAv_VmF_dJNN6vkf2Ha",
  )
}

// ---------------------------------------------------------------------------
// minting exactly one
// ---------------------------------------------------------------------------

test mint_accepts_exactly_one() {
  mints_exactly_one([(#"aabb", #"ccdd", 1)], #"aabb", #"ccdd")
}

test mint_rejects_two_of_the_token() {
  !mints_exactly_one([(#"aabb", #"ccdd", 2)], #"aabb", #"ccdd")
}

/// A second token alongside would open another AID's thread under cover of
/// opening this one.
test mint_rejects_a_second_token_alongside() {
  !mints_exactly_one(
    [(#"aabb", #"ccdd", 1), (#"aabb", #"eeff", 1)],
    #"aabb",
    #"ccdd",
  )
}

test mint_rejects_a_different_name() {
  !mints_exactly_one([(#"aabb", #"eeff", 1)], #"aabb", #"ccdd")
}

test mint_rejects_burning() {
  !mints_exactly_one([(#"aabb", #"ccdd", -1)], #"aabb", #"ccdd")
}

// ---------------------------------------------------------------------------
// the stamp
// ---------------------------------------------------------------------------

test stamp_accepts_inside_the_range() {
  stamped_now(1_500, 1_000, 2_000)
}

test stamp_accepts_the_bounds_themselves() {
  and {
    stamped_now(1_000, 1_000, 2_000),
    stamped_now(2_000, 1_000, 2_000),
  }
}

/// A stamp outside the window the transaction itself declares is not "now"
/// by any reading a verifier could repeat.
test stamp_rejects_before_and_after() {
  and {
    !stamped_now(999, 1_000, 2_000),
    !stamped_now(2_001, 1_000, 2_000),
  }
}

// ---------------------------------------------------------------------------
// advancing the thread
// ---------------------------------------------------------------------------

test advance_accepts_one_step() {
  advances(good_aid, 4, good_aid, 5, good_digest)
}

/// A thread is one identifier's log. Letting the AID change would let a
/// desk inherit another desk's history.
test advance_rejects_a_changed_aid() {
  !advances(
    good_aid,
    4,
    "BBilc4-L3tFUnfM_wJr4S4OJanAv_VmF_dJNN6vkf2Ha",
    5,
    good_digest,
  )
}

test advance_rejects_standing_still() {
  !advances(good_aid, 4, good_aid, 4, good_digest)
}

test advance_rejects_going_backwards() {
  !advances(good_aid, 4, good_aid, 3, good_digest)
}

/// Skipping ahead would let one transaction claim several anchors, which
/// is the count the floor is measured against.
test advance_rejects_skipping() {
  !advances(good_aid, 4, good_aid, 6, good_digest)
}

test advance_rejects_a_malformed_digest() {
  !advances(good_aid, 4, good_aid, 5, "not-a-digest")
}
