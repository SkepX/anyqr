import { NextResponse } from "next/server";
import { bf } from "../../../lib/chain";

export const dynamic = "force-dynamic";

/**
 * When a transaction made it into a block, in milliseconds.
 *
 * The pay page measures a trade's accept-to-release time for the
 * merchant's reputation stamp. It used to know the accept time only if it
 * had watched the accept happen, so a buyer whose phone reloaded the tab
 * mid-trade published no stamp at all. The block time is the chain's own
 * record of it.
 */
export async function GET(req: Request) {
  const hash = new URL(req.url).searchParams.get("hash") ?? "";
  if (!/^[0-9a-f]{64}$/.test(hash))
    return NextResponse.json({ error: "hash (64 hex) required" }, { status: 400 });
  const tx = await bf<{ block_time: number }>(`/txs/${hash}`);
  if (!tx) return NextResponse.json({ error: "not on chain yet" }, { status: 404 });
  return NextResponse.json(
    { blockTime: tx.block_time * 1000 },
    // A confirmed transaction's block never changes.
    { headers: { "cache-control": "public, max-age=31536000, immutable" } },
  );
}
