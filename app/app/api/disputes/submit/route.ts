import { NextResponse } from "next/server";
import { errorResponse, resubmit } from "../../../lib/disputes";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Submit a ruling that already carries every signature it needs, after an
 * earlier submit failed. Open to anyone: it grants nothing the signatures
 * did not.
 */
export async function POST(req: Request) {
  try {
    const b = (await req.json()) as { orderId?: string; proposalId?: string };
    return NextResponse.json(await resubmit({ orderId: b.orderId ?? "", proposalId: b.proposalId ?? "" }));
  } catch (e) {
    const { status, body } = errorResponse(e);
    return NextResponse.json(body, { status });
  }
}
