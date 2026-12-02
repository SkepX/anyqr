import { NextResponse } from "next/server";
import { registry } from "../../../lib/registry";

export const dynamic = "force-dynamic";

/**
 * Register the one thing about an order that is not on chain.
 *
 * This used to store the shop's payment address, the amounts, the buyer's
 * key hash and the place transaction hash — and the app read that store as
 * the source of truth for all of it. Every one of those is now on chain:
 * the amounts and the buyer are in the datum, the address is ECIES
 * ciphertext in the datum, and the transaction hashes are derived from the
 * CIP-20 tag.
 *
 * What is left is the payee's NAME, read off the QR the buyer scanned. It
 * is cosmetic — it is what the buyer sees on their own screen — and it
 * lets nobody pay anybody. It is not served on the public order book.
 *
 * Losing it loses a label, nothing else.
 */
export async function POST(req: Request) {
  const { orderId, payeeName } = (await req.json()) as {
    orderId?: string;
    payeeName?: string | null;
  };
  if (!orderId)
    return NextResponse.json({ error: "orderId required" }, { status: 400 });

  await registry.put({
    orderId,
    payeeName: payeeName ?? null,
    placedAt: Date.now(),
  });
  return NextResponse.json({ ok: true });
}
