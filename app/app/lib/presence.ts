/**
 * Which desks are actually watching the board right now.
 *
 * The reputation head start staggers a new order so desks with more
 * settled trades see it first. That is only worth anything when desks are
 * competing for the same order. When nobody else is looking, the delay
 * buys fairness over an empty room and charges the BUYER for it — and the
 * buyer is standing at a shop counter. Measured on a live run, a bronze
 * desk waited 196 seconds before it could see an order that no other desk
 * was contesting.
 *
 * So contention is measured rather than assumed. A desk polling the board
 * announces itself by passing its key hash; if nobody else has polled
 * recently, the head start collapses to nothing.
 *
 * IN MEMORY, AND THAT IS A REAL LIMIT. It resets on deploy and does not
 * span instances, so on several servers each sees only its own share of
 * desks and under-counts contention. Under-counting fails toward showing
 * orders sooner, which is the safe direction: the worst case is the
 * staggering we would have had anyway without this file. If the pilot
 * ever runs more than one instance this belongs in shared storage.
 */

/** How long a desk counts as watching after its last poll. */
const PRESENCE_TTL_MS = 45_000;

/** Key hash -> when it last polled. */
const seen = new Map<string, number>();

/** Record that a desk is watching, and prune anyone who has stopped. */
export function markWatching(pkh: string): void {
  const now = Date.now();
  seen.set(pkh, now);
  // Cheap enough to sweep on every poll: this map is bounded by the
  // number of merchants, not by traffic.
  for (const [key, at] of seen)
    if (now - at > PRESENCE_TTL_MS) seen.delete(key);
}

/**
 * How many OTHER desks are watching.
 *
 * Deliberately not filtered by whether each of them could actually take
 * the order: that needs a reputation lookup per desk, on a path a
 * merchant hits every few seconds. Counting watchers over-states
 * contention slightly, which keeps some staggering when a crowd is
 * present — the case the head start was written for.
 */
export function otherWatchers(pkh: string): number {
  const now = Date.now();
  let n = 0;
  for (const [key, at] of seen)
    if (key !== pkh && now - at <= PRESENCE_TTL_MS) n++;
  return n;
}
