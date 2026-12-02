import { NextResponse } from "next/server";
import { errorResponse, propose } from "../../../lib/disputes";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * A resolver proposes a ruling: POST { orderId, txCbor, witness }. The
 * transaction is checked against the order — spends it, pays one side in
 * full, names a valid set of its resolvers, commits to the evidence on
 * record — and the witness must be a valid signature from one of them.
 */
export async function POST(req: Request) {
  try {
    const b = (await req.json()) as { orderId?: string; txCbor?: string; witness?: string };
    return NextResponse.json(
      await propose({ orderId: b.orderId ?? "", txCbor: b.txCbor ?? "", witness: b.witness ?? "" }),
    );
  } catch (e) {
    const { status, body } = errorResponse(e);
    return NextResponse.json(body, { status });
  }
}
