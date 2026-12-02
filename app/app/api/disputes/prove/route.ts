import { NextResponse } from "next/server";
import { errorResponse, startProof, type WalletAuth } from "../../../lib/disputes";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * The merchant starts a payment proof: POST { orderId, bank, disclosure,
 * auth } -> { sessionId, verificationUrl }. Only the order's merchant, by
 * wallet signature, because every session is billed.
 */
export async function POST(req: Request) {
  try {
    const b = (await req.json()) as { orderId?: string; bank?: string; disclosure?: string; auth?: WalletAuth };
    const out = await startProof({
      orderId: b.orderId ?? "",
      bank: b.bank ?? "",
      disclosure: b.disclosure ?? "",
      auth: b.auth as WalletAuth,
    });
    return NextResponse.json(out);
  } catch (e) {
    const { status, body } = errorResponse(e);
    return NextResponse.json(body, { status });
  }
}
