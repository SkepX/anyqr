/**
 * Who is currently claiming an order.
 *
 * An order is a single UTxO, so exactly one transaction can ever spend
 * it. Two desks tapping Accept at the same moment is not a tie that needs
 * breaking — it is one winner and one rejected transaction, decided by
 * which reached a block first. That part is physics.
 *
 * What was unacceptable is what the loser saw: a spent-input rejection
 * looks like the stale coin set this app retries for, so they waited 30
 * seconds for a rebuild that could never succeed, watched the row sit
 * there optimistically marked as theirs, and were finally handed a raw
 * node error. A merchant cannot tell that apart from the software being
 * broken.
 *
 * So two changes. The loser is told plainly and immediately (see the
 * accept path). And collisions are made rare in the first place: a desk
 * about to sign takes a short claim, and the board stops offering that
 * order to anyone else while it holds.
 *
 * THIS IS A COURTESY, NOT A LOCK. The escrow's UTxO set is public, and
 * anyone reading the chain directly can still send a competing accept —
 * which is correct, because a server that could actually stop them would
 * be a server that decides who trades. It removes the collisions between
 * desks using this app, which is all of them, and nothing more.
 *
 * In memory, so it resets on deploy and does not span instances. Both
 * failures end in a collision that the accept path already explains
 * properly, which is the same place we started.
 */

/** Long enough for a signed accept to reach a block, short enough that a
 *  desk which closes its laptop mid-claim frees the order quickly. */
const CLAIM_TTL_MS = 45_000;

interface Claim {
  pkh: string;
  at: number;
}

const claims = new Map<string, Claim>();

function live(c: Claim | undefined, now: number): c is Claim {
  return !!c && now - c.at < CLAIM_TTL_MS;
}

/**
 * Take the claim, or report who already holds it.
 *
 * Re-claiming your own is allowed and refreshes the timer: a desk that
 * retries after a wallet hiccup should not be locked out by itself.
 */
/**
 * How many orders one key may hold at once. A desk accepts one order at a
 * time; without a cap, one key could hold every order on the board away
 * from every other merchant, 45 seconds at a time, for as long as it kept
 * asking.
 */
export const MAX_CLAIMS_PER_KEY = 2;

export function tryClaim(
  orderId: string,
  pkh: string,
): { ok: true } | { ok: false; heldMs: number } | { ok: false; tooMany: true } {
  const now = Date.now();
  const held = claims.get(orderId);
  if (live(held, now) && held.pkh !== pkh)
    return { ok: false, heldMs: CLAIM_TTL_MS - (now - held.at) };
  let mine = 0;
  for (const [id, c] of claims) if (id !== orderId && c.pkh === pkh && live(c, now)) mine++;
  if (mine >= MAX_CLAIMS_PER_KEY) return { ok: false, tooMany: true };
  claims.set(orderId, { pkh, at: now });
  return { ok: true };
}

/** Give it up — the accept failed, or it landed and the order has moved on. */
export function releaseClaim(orderId: string, pkh: string): void {
  const held = claims.get(orderId);
  if (held?.pkh === pkh) claims.delete(orderId);
}

/** Orders another desk is mid-claim on, so the board can stop offering them. */
export function claimedByOthers(pkh: string): Set<string> {
  const now = Date.now();
  const out = new Set<string>();
  for (const [orderId, c] of claims) {
    if (!live(c, now)) {
      claims.delete(orderId);
      continue;
    }
    if (c.pkh !== pkh) out.add(orderId);
  }
  return out;
}
