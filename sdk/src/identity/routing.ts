/**
 * Which open orders a merchant is shown, and when.
 *
 * Until now the board was identical for everyone: every merchant polled
 * the same list and the fastest poller won. That is not a market, it is a
 * race, and it rewards whoever runs the tightest loop rather than whoever
 * has settled the most trades honestly.
 *
 * Two rules, and both are deliberately modest about what they can
 * enforce.
 *
 *   ELIGIBILITY. A merchant is not shown an order larger than the ceiling
 *   their reputation has earned. This is the same ceiling the escrow
 *   enforces per order, so showing them work they could only take by
 *   declaring a ceiling their history does not support is showing them a
 *   trade we would rather they did not make.
 *
 *   HEAD START. Among merchants who could take it, the ones with more
 *   reputation see a new order first. Every step down the tiers adds a
 *   delay, and after the top tier's delay has elapsed the order is
 *   visible to everyone eligible. Nothing is hidden permanently: an order
 *   that the best merchants ignore reaches the rest within minutes, so a
 *   new desk still gets work and a buyer is never stranded because the
 *   people who could serve them were busy.
 *
 * WHAT THIS IS NOT. It is a server-side courtesy, not a chain-enforced
 * rule. A merchant who talks to the chain directly sees every order,
 * because the escrow's UTxO set is public and must be — that is what
 * makes the escrow auditable. The real guard is the validator: it will
 * not let an order settle outside the ceiling written into its datum.
 * Routing decides who is OFFERED work, and the chain decides what may
 * actually happen.
 */
import { maxOrderFor, type Tier } from "./reputation.js";
import type { ReputationScore } from "./schema.js";

/** Best first. A merchant's index here is how long they wait. */
const TIERS: readonly Tier[] = ["gold", "silver", "bronze", "new"];

/**
 * How much longer each step down the tiers waits for a new order.
 *
 * 90 seconds, and the number is measured rather than chosen. An order is
 * not observable the instant it is placed: its `placedAt` is the block
 * time, and on Preprod the board first showed a freshly placed order
 * **55 seconds** after that (measured against a live board — block
 * production plus the provider indexing the address). Every one of those
 * seconds is delay the rule has already spent before anyone could have
 * acted on the order.
 *
 * The first version used 45 seconds a step, which meant a silver desk's
 * delay had fully elapsed before the order could be seen at all: gold and
 * silver were indistinguishable, and only the bottom two tiers were
 * actually staged. A step has to exceed observability latency or it is
 * not a step.
 *
 * 90 seconds leaves every tier a real interval and keeps the slowest at
 * 4.5 minutes, well inside a 20-minute accept window. It is deliberately
 * not larger: the cost of this rule is paid by the BUYER, who waits for
 * someone to take their order, and no amount of merchant fairness is
 * worth making them wait long.
 */
export const HEAD_START_MS = 90_000;

/**
 * How long after its block time an order can first be observed, measured
 * on Preprod. Exported so a caller can tell a delay that has really
 * elapsed from one that was merely scheduled.
 */
export const OBSERVABILITY_FLOOR_MS = 55_000;

export interface RoutableOrder {
  /** Stablecoin units the order is for. */
  usdcAmount: bigint;
  /** When the order was placed, POSIX ms. */
  placedAt: number;
}

export interface RoutingOptions {
  now?: number;
  /** Override the per-step delay; 0 disables the head start entirely. */
  headStartMs?: number;
}

/** The delay a tier waits before a newly placed order becomes visible. */
export function headStartFor(tier: Tier, headStartMs = HEAD_START_MS): number {
  const rank = TIERS.indexOf(tier);
  // An unknown tier is treated as the slowest rather than the fastest:
  // the failure mode of a typo should not be a privilege.
  return (rank < 0 ? TIERS.length - 1 : rank) * headStartMs;
}

/**
 * Whether one order is visible to a merchant with this score yet.
 *
 * Split out so a caller can explain a decision rather than just apply it
 * — the merchant UI says why a board is empty, and "nothing yet" and
 * "nothing you can take" are different answers.
 */
export function orderVisibility(
  order: RoutableOrder,
  score: ReputationScore,
  opts: RoutingOptions = {},
): { visible: boolean; reason: "ok" | "above_ceiling" | "waiting"; waitMs: number } {
  if (order.usdcAmount > maxOrderFor(score))
    return { visible: false, reason: "above_ceiling", waitMs: 0 };

  const now = opts.now ?? Date.now();
  const delay = headStartFor(score.tier, opts.headStartMs);
  const waited = now - order.placedAt;
  // A clock skewed into the future must not grant early access, so the
  // comparison is on elapsed time and a negative elapsed time waits.
  if (waited < delay)
    return { visible: false, reason: "waiting", waitMs: delay - waited };

  return { visible: true, reason: "ok", waitMs: 0 };
}

/**
 * The board this merchant should see, newest first among what they can
 * actually take.
 */
export function routeOrders<T extends RoutableOrder>(
  orders: readonly T[],
  score: ReputationScore,
  opts: RoutingOptions = {},
): T[] {
  return orders
    .filter((o) => orderVisibility(o, score, opts).visible)
    .slice()
    .sort((a, b) => b.placedAt - a.placedAt);
}
