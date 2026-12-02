import { NextResponse } from "next/server";
import { errorResponse, refreshSession } from "../../../lib/disputes";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Poll a proof session. Fetches and verifies the result itself when the
 * callback has not delivered it, so a missed webhook cannot lose a proof.
 */
export async function GET(req: Request) {
  try {
    const q = new URL(req.url).searchParams;
    return NextResponse.json(await refreshSession(q.get("orderId") ?? "", q.get("sessionId") ?? ""));
  } catch (e) {
    const { status, body } = errorResponse(e);
    return NextResponse.json(body, { status });
  }
}
