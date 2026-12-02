import { NextResponse } from "next/server";
import { ResultVerificationError } from "@reclaimprotocol/client";
import { DisputeError, receiveCallback } from "../../../lib/disputes";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Reclaim Builder's result callback.
 *
 * Every terminal delivery is verified against the session id we stored —
 * the JWS signature, the session binding and each proof — before anything
 * is kept. Status codes follow Builder's contract: 503 asks it to retry a
 * temporary failure; a result that failed verification is recorded and
 * acknowledged, because retrying cannot fix it.
 */
export async function POST(req: Request) {
  let body: { sessionId?: string; event?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "expected JSON" }, { status: 400 });
  }
  // No session, nothing to record: Builder's test ping, or a delivery this
  // server could never act on. It gets a 2xx; a 503 here marked the
  // subscription as failing and asked Builder to retry it forever.
  if (!body.sessionId) return NextResponse.json({ ok: true, ignored: "no sessionId" });
  try {
    await receiveCallback(body);
    return NextResponse.json({ ok: true });
  } catch (e) {
    // A session this server never started: acknowledge, so Builder stops.
    if (e instanceof DisputeError && e.status === 404) return NextResponse.json({ ignored: true });
    // A request that can never succeed says so, rather than asking for a retry.
    if (e instanceof DisputeError && e.status >= 400 && e.status < 500)
      return NextResponse.json({ error: e.message }, { status: e.status });
    if (e instanceof ResultVerificationError && e.retryable)
      return NextResponse.json({ error: e.reason }, { status: 503 });
    console.error("[disputes/callback]", e);
    return NextResponse.json({ error: "temporary failure" }, { status: 503 });
  }
}
