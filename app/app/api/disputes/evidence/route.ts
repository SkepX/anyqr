import { NextResponse } from "next/server";
import { errorResponse, evidenceFor, type WalletAuth } from "../../../lib/disputes";

export const dynamic = "force-dynamic";

/**
 * The full evidence — the shop's VPA and the bank alert — for the buyer,
 * the merchant and the order's resolvers, each proven by wallet signature.
 */
export async function POST(req: Request) {
  try {
    const b = (await req.json()) as { orderId?: string; auth?: WalletAuth };
    return NextResponse.json(await evidenceFor(b.orderId ?? "", b.auth as WalletAuth));
  } catch (e) {
    const { status, body } = errorResponse(e);
    return NextResponse.json(body, { status });
  }
}
