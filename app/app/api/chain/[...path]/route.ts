import { NextResponse } from "next/server";
import { blockfrostBase } from "../../../lib/server";
import { primaryResting, restPrimary } from "../../../lib/chain";
import { allow, clientIp } from "../../../lib/rate-limit";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * The browser's chain API, through this server.
 *
 * The browser builds transactions with Lucid and reads balances, which
 * needs a Blockfrost-compatible API. Giving it its own key put that key in
 * the page for anyone to take and spend the quota with. It calls here
 * instead, and the server adds its own key.
 *
 * Only what the app uses is let through: reads under these roots, and the
 * two POSTs Lucid makes, script evaluation and submission. Bounded per
 * caller here and by the /api firewall rule.
 */
const READ_ROOTS = new Set(["epochs", "blocks", "addresses", "txs", "scripts", "datums", "assets", "network", "genesis", "accounts"]);
const POSTS = [/^utils\/txs\/evaluate(\/utxos)?$/, /^tx\/submit$/];

async function forward(req: Request, path: string[]) {
  const joined = path.join("/");
  const isPost = req.method === "POST";
  const allowed = isPost ? POSTS.some((re) => re.test(joined)) : READ_ROOTS.has(path[0] ?? "");
  if (!allowed || joined.includes("..")) return NextResponse.json({ error: "not a chain call this app makes" }, { status: 404 });
  if (!allow(`chain:${clientIp(req)}`, 240, 60_000))
    return NextResponse.json({ error: "too many requests" }, { status: 429, headers: { "retry-after": "60" } });

  // While Demeter is resting (lib/chain), say so at once: the page's Lucid
  // then asks Koios through /api/koios instead of waiting out retries here
  // on every call of a transaction it is building.
  if (primaryResting()) return overLimit(429);

  const url = `${blockfrostBase()}/${joined}${new URL(req.url).search}`;
  const headers: Record<string, string> = { project_id: process.env.BLOCKFROST_PROJECT_ID ?? "" };
  const type = req.headers.get("content-type");
  if (type) headers["content-type"] = type;
  // Demeter answers a burst over its quota with an empty 429, which Lucid
  // then fails to parse ("Unexpected end of JSON input") and the buyer sees
  // "Something went wrong". Wait it out, as the server's own reads do.
  const body = isPost ? await req.arrayBuffer() : undefined;
  let upstream: Response | null;
  for (let attempt = 0; ; attempt++) {
    upstream = await fetch(url, { method: req.method, headers, body, cache: "no-store" }).catch(() => null);
    if (upstream && ![429, 502, 503, 504].includes(upstream.status)) break;
    if (attempt >= 2) {
      restPrimary(`/${joined}`);
      return overLimit(upstream?.status ?? 503);
    }
    const after = Number(upstream?.headers.get("retry-after"));
    await new Promise((ok) => setTimeout(ok, after > 0 ? Math.min(after, 5) * 1000 : 500 * 2 ** attempt));
  }
  // Demeter's 429 has an empty body. Blockfrost's errors are JSON, and
  // Lucid parses every answer: an empty one threw "Unexpected end of JSON
  // input" from places the Koios fallback could not catch (background
  // polls on the home page). Answer in Blockfrost's shape instead.
  const text = await upstream.text();
  if (!upstream.ok && !text.trim()) return overLimit(upstream.status);
  return new Response(text, {
    status: upstream.status,
    headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" },
  });
}

const overLimit = (status: number) =>
  NextResponse.json(
    { status_code: status, error: status === 429 ? "Project Over Limit" : "Upstream Error", message: "chain provider unavailable" },
    { status },
  );

type Ctx = { params: Promise<{ path: string[] }> };
export async function GET(req: Request, ctx: Ctx) {
  return forward(req, (await ctx.params).path);
}
export async function POST(req: Request, ctx: Ctx) {
  return forward(req, (await ctx.params).path);
}
