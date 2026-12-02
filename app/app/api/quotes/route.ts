import { NextResponse } from "next/server";
import { liveQuotes } from "@qrpay/sdk";
import { quoteTxs } from "../../lib/chain";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Live merchant rate quotes, per corridor.
 *
 * Query: ?corridor=UPI:INR
 *
 * The open book of prices. Read from the chain — a quote is an attestation
 * at the quoting merchant's own address — and narrowed by the SDK's
 * selection rules, which drop expired quotes, altered ones, and a
 * merchant's own stale quote in favour of their latest.
 *
 * Cached briefly: quotes change on the order of hours, and the scan is a
 * fan-out of metadata reads.
 */
const TTL_MS = 60_000;
let cache: { at: number; quotes: Awaited<ReturnType<typeof quoteTxs>> } | null =
  null;
let inflight: Promise<Awaited<ReturnType<typeof quoteTxs>>> | null = null;

export async function GET(req: Request) {
  const corridor = new URL(req.url).searchParams.get("corridor");

  try {
    if (!cache || Date.now() - cache.at > TTL_MS) {
      // Collapse concurrent misses into one scan.
      inflight ??= quoteTxs(100);
      const quotes = await inflight;
      inflight = null;
      cache = { at: Date.now(), quotes };
    }

    const all = cache.quotes;
    if (!corridor)
      return NextResponse.json({ quotes: all, corridor: null, best: null });

    const live = liveQuotes(all, { corridor });
    return NextResponse.json({
      corridor,
      // Cheapest first; the first entry is what a buyer would be offered
      // for an order small enough for it.
      quotes: live,
      best: live[0] ?? null,
    });
  } catch (e) {
    inflight = null;
    return NextResponse.json(
      { error: String(e instanceof Error ? e.message : e) },
      { status: 503 },
    );
  }
}
