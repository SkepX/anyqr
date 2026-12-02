import { NextResponse } from "next/server";
import { errorResponse, cosign } from "../../../lib/disputes";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * A resolver adds their signature to the current proposal. The last
 * missing signature submits it.
 */
export async function POST(req: Request) {
  try {
    const b = (await req.json()) as { orderId?: string; proposalId?: string; witness?: string };
    return NextResponse.json(
      await cosign({ orderId: b.orderId ?? "", proposalId: b.proposalId ?? "", witness: b.witness ?? "" }),
    );
  } catch (e) {
    const { status, body } = errorResponse(e);
    return NextResponse.json(body, { status });
  }
}
