import { NextResponse } from "next/server";
import { scoreFor } from "../../lib/score";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * A subject's reputation, recomputed from the chain.
 *
 * Query: ?pkh=<payment key hash>  [&stakeLovelace=<n>]
 *
 * The score is NOT read from anywhere — it is derived here from the
 * counterparties' signed attestations, every time. That is the only way it
 * can be trusted: a score somebody published about themselves is a claim,
 * while one computed from signed statements about them is a measurement.
 * Anyone can run the same computation and get the same number, which is
 * the point of `computeScore` being pure and in the SDK.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const pkh = url.searchParams.get("pkh");
  if (!pkh || !/^[0-9a-f]{56}$/.test(pkh))
    return NextResponse.json(
      { error: "pkh must be a 28-byte payment key hash in hex" },
      { status: 400 },
    );

  const stakeRaw = url.searchParams.get("stakeLovelace");
  const stakeLovelace =
    stakeRaw && /^\d+$/.test(stakeRaw) ? BigInt(stakeRaw) : 0n;

  try {
    const { score, scanned } = await scoreFor(pkh, stakeLovelace);
    return NextResponse.json({
      score,
      // What was considered, so the number can be checked rather than
      // taken on faith.
      attestationsScanned: scanned,
    });
  } catch (e) {
    return NextResponse.json(
      { error: String(e instanceof Error ? e.message : e) },
      { status: 503 },
    );
  }
}
