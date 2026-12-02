import { NextResponse } from "next/server";
import { releaseClaim, tryClaim } from "../../../lib/order-lock";
import { allow, clientIp } from "../../../lib/rate-limit";

export const dynamic = "force-dynamic";

/**
 * Take or give up a short claim on an order, just before signing.
 *
 * POST { orderId, pkh, release? } -> { ok } | 409 { ok: false, heldMs }
 *
 * A desk calls this the instant the merchant taps Accept, before the
 * wallet is even opened. If another desk already holds the claim, this
 * one is told immediately rather than discovering it thirty seconds later
 * through a rejected transaction.
 *
 * It decides nothing about who may trade — the chain does that, and
 * anyone reading it directly can still send a competing accept. It only
 * stops two desks using this app from walking into each other.
 */
export async function POST(req: Request) {
  // Unauthenticated, so bounded: a desk claims one order at a time.
  if (!allow(`claim:${clientIp(req)}`, 30, 60_000))
    return NextResponse.json({ error: "too many requests" }, { status: 429, headers: { "retry-after": "60" } });
  let body: { orderId?: unknown; pkh?: unknown; release?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "expected a JSON body" }, { status: 400 });
  }

  const orderId = typeof body.orderId === "string" ? body.orderId : "";
  const pkh = typeof body.pkh === "string" ? body.pkh : "";
  if (!/^[0-9a-f]{8,64}$/.test(orderId))
    return NextResponse.json({ error: "bad orderId" }, { status: 400 });
  if (!/^[0-9a-f]{56}$/.test(pkh))
    return NextResponse.json({ error: "bad pkh" }, { status: 400 });

  if (body.release === true) {
    releaseClaim(orderId, pkh);
    return NextResponse.json({ ok: true, released: true });
  }

  const result = tryClaim(orderId, pkh);
  if (!result.ok && "tooMany" in result)
    return NextResponse.json({ ok: false, error: "this key already holds the most orders it may" }, { status: 429 });
  if (!result.ok)
    // 409: not an error in the request, a conflict with another desk.
    return NextResponse.json({ ok: false, heldMs: result.heldMs }, { status: 409 });

  return NextResponse.json({ ok: true });
}
