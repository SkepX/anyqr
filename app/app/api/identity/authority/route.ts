import { NextResponse } from "next/server";
import { authorityOf } from "../../../lib/chain";
import { allow, clientIp } from "../../../lib/rate-limit";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Is this identifier authorised to attest?
 *
 * GET /api/identity/authority?aid=E... -> { authorised, txHash? }
 *
 * True when the latest authority event on chain for the AID is an
 * AUTH_BEGIN: the first of CIP-0170's four verification steps. The app
 * asks before an identity's first attestation, so it publishes one
 * AUTH_BEGIN per identity rather than one per device or per visit.
 *
 * A failed read is a 503, not `false`. Treating "could not check" as "not
 * authorised" makes the caller publish a duplicate: harmless, but a fee
 * for nothing.
 */
export async function GET(req: Request) {
  const aid = new URL(req.url).searchParams.get("aid")?.trim();
  if (!aid || !/^[A-Za-z0-9_-]{44}$/.test(aid))
    return NextResponse.json({ error: "bad aid" }, { status: 400 });
  if (!allow(`authority:${clientIp(req)}`, 60, 60_000))
    return NextResponse.json({ error: "too many requests" }, { status: 429, headers: { "retry-after": "60" } });

  try {
    const latest = await authorityOf(aid);
    return NextResponse.json(
      latest?.t === "AUTH_BEGIN"
        ? { authorised: true, txHash: latest.txHash }
        : { authorised: false, ...(latest ? { revokedBy: latest.txHash } : {}) },
    );
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : String(e) },
      { status: 503 },
    );
  }
}
