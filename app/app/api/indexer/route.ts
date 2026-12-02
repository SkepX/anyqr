import { NextResponse } from "next/server";
import { indexFootprint, type IndexerResult } from "../../lib/indexer";

export const dynamic = "force-dynamic";
// A full scan makes many Blockfrost calls; the cache below keeps that off
// the request path for everyone but the first caller after it expires.
export const maxDuration = 120;

const TTL_MS = 60_000;
let cache: { at: number; value: IndexerResult } | null = null;
let inflight: Promise<IndexerResult> | null = null;

export async function GET(req: Request) {
  // Bounds one scan, not the count: what earlier scans read is
  // remembered (lib/scan-store), so this only limits a first run.
  const max = Math.min(
    Number(new URL(req.url).searchParams.get("max") ?? 20_000) || 20_000,
    20_000,
  );
  if (cache && Date.now() - cache.at < TTL_MS)
    return NextResponse.json({ ...cache.value, cached: true });
  try {
    // Collapse concurrent misses into one scan rather than letting every
    // dashboard tab start its own walk of the chain.
    inflight ??= indexFootprint(max);
    const value = await inflight;
    cache = { at: Date.now(), value };
    return NextResponse.json({ ...value, cached: false });
  } catch (e) {
    if (cache)
      return NextResponse.json({
        ...cache.value,
        cached: true,
        warning: "serving a cached scan — the chain could not be read",
      });
    return NextResponse.json(
      { error: String(e instanceof Error ? e.message : e) },
      { status: 503 },
    );
  } finally {
    inflight = null;
  }
}
