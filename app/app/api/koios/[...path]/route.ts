import { NextResponse } from "next/server";
import { koiosUrl } from "@qrpay/sdk";
import { network } from "../../../lib/server";
import { allow, clientIp } from "../../../lib/rate-limit";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Koios, for the browser, through this server.
 *
 * Koios answers when Demeter is over its quota (sdk chainProvider), but it
 * refuses calls straight from a browser page, so the browser's fallback
 * failed with "Transport error". Only the calls Lucid's Koios provider
 * makes pass. KOIOS_TOKEN, when set, lifts the public rate limit.
 */
const READS = new Set(["epoch_params", "address_info", "address_utxos", "credential_utxos", "asset_utxos", "asset_addresses", "utxo_info", "account_info", "datum_info", "tx_info", "tx_status", "tip"]);
const POSTS = new Set(["submittx", "ogmios", "address_info", "address_utxos", "credential_utxos", "asset_utxos", "utxo_info", "account_info", "datum_info", "tx_info", "tx_status"]);

async function forward(req: Request, path: string[]) {
  const name = path.join("/");
  const ok = req.method === "POST" ? POSTS.has(name) : READS.has(name);
  if (!ok) return NextResponse.json({ error: "not a Koios call this app makes" }, { status: 404 });
  if (!allow(`koios:${clientIp(req)}`, 240, 60_000))
    return NextResponse.json({ error: "too many requests" }, { status: 429, headers: { "retry-after": "60" } });
  const headers: Record<string, string> = {};
  const type = req.headers.get("content-type");
  if (type) headers["content-type"] = type;
  const accept = req.headers.get("accept");
  if (accept) headers.accept = accept;
  const token = process.env.KOIOS_TOKEN?.trim();
  if (token) headers.authorization = `Bearer ${token}`;
  const upstream = await fetch(`${koiosUrl(network())}/${name}${new URL(req.url).search}`, {
    method: req.method,
    headers,
    body: req.method === "POST" ? await req.arrayBuffer() : undefined,
    cache: "no-store",
  });
  return new Response(upstream.body, {
    status: upstream.status,
    headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" },
  });
}

type Ctx = { params: Promise<{ path: string[] }> };
export async function GET(req: Request, ctx: Ctx) {
  return forward(req, (await ctx.params).path);
}
export async function POST(req: Request, ctx: Ctx) {
  return forward(req, (await ctx.params).path);
}
