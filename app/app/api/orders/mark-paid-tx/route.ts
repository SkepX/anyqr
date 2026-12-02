import { NextResponse } from "next/server";
import { registry } from "../../../lib/registry";

export const dynamic = "force-dynamic";

/**
 * The buyer's optimistic confirmation.
 *
 * This route used to record transaction hashes too — the confirmation tx,
 * the release tx — and the merchant's desk read them as the record of what
 * had happened. Those are now derived from the chain's CIP-20 tagged
 * history, so the only thing left here is the nudge: the buyer has TAPPED
 * confirm, and their wallet has not finished signing yet.
 *
 * It exists so the merchant's screen moves at the moment of the tap instead
 * of ~10s later when the transaction pipeline finishes. Two phases:
 *
 *   { confirming: true }  set the flag at the tap
 *   { revert: true }      clear it if the signature failed or was cancelled
 *
 * Nothing here is authoritative. If it is lost, the order still completes
 * on chain and both screens catch up on the next poll.
 */
export async function POST(req: Request) {
  const { orderId, confirming, revert } = (await req.json()) as {
    orderId?: string;
    confirming?: boolean;
    revert?: boolean;
  };
  if (!orderId || (!confirming && !revert))
    return NextResponse.json({ error: "missing fields" }, { status: 400 });

  if (revert) {
    // null clears the field in the append-only event log.
    await registry.patch(orderId, {
      buyerConfirmed: null,
    } as Partial<import("../../../lib/registry").OrderMeta>);
    return NextResponse.json({ ok: true });
  }

  // put, not patch: an order has no registry entry until something
  // off-chain needs recording, and a patch to a missing entry is a no-op.
  await registry.put({ orderId, buyerConfirmed: Date.now() });
  return NextResponse.json({ ok: true });
}
