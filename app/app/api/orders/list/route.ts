import { NextResponse } from "next/server";
import { routeOrders } from "@qrpay/sdk";
import { registry } from "../../../lib/registry";
import { readOrderBook } from "../../../lib/orderbook";
import { scoreFor } from "../../../lib/score";
import { markWatching, otherWatcherKeys } from "../../../lib/presence";
import { claimedByOthers } from "../../../lib/order-lock";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * The public order book — what merchants poll to find work.
 *
 * Read from the chain: the escrow's own UTxO set plus the tagged
 * transaction history. It used to be assembled from a blob store, which
 * meant an order's state was whatever a sequence of lambda writes had left
 * behind, and a clobbered write could lose a live order.
 *
 * NO PAYMENT ADDRESS. This endpoint is polled by every merchant, so
 * including the shop's address handed all of them something that identifies
 * the shop and, on UPI or Pix, is enough to send money to it. The merchant
 * who takes the order reads it from the datum, ECIES-encrypted to the key
 * they published on Accept.
 *
 * The only off-chain field served is `merchantPaid`: a merchant saying they
 * have sent the cash before any transaction exists. It moves the buyer's
 * screen along a few seconds early and is not a source of truth.
 *
 * ROUTED BY REPUTATION, when the caller says who they are (`?pkh=`). A
 * merchant is not offered an order above the ceiling their history has
 * earned, and merchants with more reputation see a new order first. Both
 * rules are a courtesy of this endpoint and not a secret: the escrow's
 * UTxO set is public, and anyone reading the chain directly sees every
 * order, which is what makes the escrow auditable in the first place. The
 * rule that actually binds is in the validator.
 *
 * `pkh` IS OPTIONAL AND HAS TO STAY OPTIONAL. Without it the whole board
 * is served, and two callers depend on that: the buyer's own order
 * tracking on /pay, which must never be filtered by some merchant's
 * reputation, and /admin, where an arbitrator has to see every disputed
 * order regardless of whose ceiling it falls under. Making it required
 * would break both quietly — they would simply stop finding orders. A
 * merchant who omits it is not cheating anyone either; they are declining
 * the help, and the chain constrains them the same way regardless.
 */
/**
 * The board is cached, because every merchant polls it every few seconds
 * and reading it means scanning the chain. Without this, twenty-five
 * desks are twenty-five full scans in flight at once, and none of them
 * returns in time to be useful.
 *
 * Six seconds is shorter than the poll interval, so a merchant still sees
 * a new order within one tick of it being indexed, and concurrent misses
 * collapse into a single scan rather than racing.
 */
const BOARD_TTL_MS = 6_000;
let boardCache: { at: number; orders: Awaited<ReturnType<typeof readOrderBook>> } | null =
  null;
let boardInflight: Promise<Awaited<ReturnType<typeof readOrderBook>>> | null = null;

/**
 * How long a board may be served after a scan failure.
 *
 * Reading the chain goes through Blockfrost, and under the parallel scan
 * it fails now and then — measured at roughly one attempt in three while
 * a test run was hammering it. A merchant polls every few seconds, so
 * surfacing that failure meant their board blinked empty and back, which
 * reads as orders appearing and vanishing rather than as a network hiccup.
 *
 * Two minutes is long enough to ride out a run of failures and short
 * enough that a desk is not acting on a board from another era. Past it,
 * the error is surfaced, because a silently frozen board is worse than a
 * visible failure.
 */
const BOARD_STALE_LIMIT_MS = 120_000;

async function cachedBoard(): Promise<{
  orders: Awaited<ReturnType<typeof readOrderBook>>;
  staleMs: number;
}> {
  if (boardCache && Date.now() - boardCache.at < BOARD_TTL_MS)
    return { orders: boardCache.orders, staleMs: 0 };
  try {
    boardInflight ??= readOrderBook();
    const orders = await boardInflight;
    boardCache = { at: Date.now(), orders };
    return { orders, staleMs: 0 };
  } catch (e) {
    // Serve the last good board rather than an empty one. A desk seeing
    // slightly old work can still act on it; a desk seeing nothing
    // concludes there is no work.
    const age = boardCache ? Date.now() - boardCache.at : Infinity;
    if (boardCache && age < BOARD_STALE_LIMIT_MS)
      return { orders: boardCache.orders, staleMs: age };
    throw e;
  } finally {
    boardInflight = null;
  }
}

export async function GET(req: Request) {
  try {
    const { orders, staleMs } = await cachedBoard();
    const now = Date.now();

    // The board is what a merchant can still act on.
    //
    // Settled orders are excluded: they hold no UTxO, so nothing can be
    // built against them. Before this filter the board served every
    // completed trade as available work, because "not an expired Placed"
    // was true of all of them.
    //
    // An unaccepted order past its accept window is excluded for the
    // related reason: a transaction built against it would expire before
    // it could land.
    const open = orders.filter(
      (o) => !o.settled && !(o.status === "Placed" && o.acceptDeadline < now),
    );

    // Routed, when we know who is asking.
    const pkh = new URL(req.url).searchParams.get("pkh");
    let board = open;
    let routed = false;
    let contention = 0;
    if (pkh && /^[0-9a-f]{56}$/.test(pkh)) {
      try {
        markWatching(pkh);
        // The head start only earns its cost when desks are competing. On
        // an empty board it delays the buyer and buys nothing, so it is
        // switched off rather than served to an empty room.
        const watchers = otherWatcherKeys(pkh);
        const rivals = watchers.length;
        const { score } = await scoreFor(pkh);
        // Only orders still looking for a merchant are routed. An order
        // already accepted belongs to whoever took it, and hiding it from
        // them because of their tier would strand their own work.
        // An order another desk is mid-claim on is about to be theirs.
        // Offering it here only sets this desk up to lose a race and see
        // a rejected transaction for its trouble.
        const beingClaimed = claimedByOthers(pkh);
        const unclaimed = open.filter(
          (o) => o.status === "Placed" && !beingClaimed.has(o.orderId),
        );
        const routable = unclaimed.map((o) => ({
          usdcAmount: BigInt(o.usdcAmount),
          // `placedAt` is the place transaction's block time, so it is
          // null until that transaction is indexed — which means the
          // order is BRAND NEW, not old. Defaulting to 0 would read as
          // ancient and hand the lowest tier immediate access to the
          // freshest orders, exactly inverting the rule.
          placedAt: o.placedAt ?? now,
          order: o,
        }));
        // A rival is a desk that could take the order. The buyer cannot
        // take their own (the escrow refuses it), so a buyer watching the
        // board is no reason to hold their order back from anyone: with
        // only the buyer watching, the one real merchant waited out the
        // head start for an order no other desk could take.
        const contested = (o: (typeof routable)[number]) =>
          watchers.some((w) => w !== o.order.user);
        board = [
          ...routeOrders(routable.filter(contested), score, { now }),
          ...routeOrders(
            routable.filter((o) => !contested(o)),
            score,
            { now, headStartMs: 0 },
          ),
        ]
          .sort((a, b) => b.placedAt - a.placedAt)
          .map((r) => r.order)
          .concat(open.filter((o) => o.status !== "Placed"));
        contention = rivals;
        routed = true;
      } catch {
        // A reputation scan that fails must not take the board down with
        // it. Serving everything is the safe direction to fail: a
        // merchant sees work they might not be first in line for, rather
        // than an empty screen.
        board = open;
      }
    }

    // One registry read for the optimistic nudge, not for state.
    const nudges = new Map(
      (await registry.all()).map((m) => [m.orderId, m.merchantPaid ?? null]),
    );

    return NextResponse.json({
      // Said plainly so the merchant UI can tell "nothing yet" from
      // "nothing for you yet".
      routed,
      // How many other desks were watching when this was answered. Zero
      // means no stagger was applied, which is worth being able to show.
      contention,
      // Non-zero when the chain read failed and this is the last good
      // board. The desk says so rather than presenting it as current.
      ...(staleMs > 0 ? { staleMs } : {}),
      orders: board.map((o) => ({
        ...o,
        payeeName: null,
        merchantPaid: nudges.get(o.orderId) ?? null,
        // Kept for the fields the UI still reads by their old names.
        placeTxHash: o.txs.place ?? null,
        acceptTxHash: o.txs.accept ?? null,
        buyerConfirmedTxHash: o.txs.confirmRelease ?? null,
        completeTxHash: o.txs.complete ?? o.txs.confirmRelease ?? null,
        buyerConfirmed: o.txs.confirmRelease ? 1 : null,
      })),
    });
  } catch (e) {
    return NextResponse.json(
      { error: String(e instanceof Error ? e.message : e) },
      { status: 503 },
    );
  }
}
