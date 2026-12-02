import { NextResponse } from "next/server";
import { claimFromProof, reclaimAttestors, verifyReclaimProof } from "@qrpay/sdk";
import { providerById } from "../../../lib/providers";

export const dynamic = "force-dynamic";

/**
 * Verify a Reclaim zkTLS proof and return the claim it earns.
 *
 * POST { proof, pkh, kind }
 *
 * Server-side for one reason: the trusted attestor set. It comes from
 * `RECLAIM_ATTESTORS` and must not be shipped to the browser, because a
 * client that decides which attestors to trust is a client that can
 * decide to trust itself. The verdict is computed here and the browser is
 * told the outcome.
 *
 * Nothing is written. The claim comes back and the merchant's own anchor
 * transaction carries it, signed and paid for by them, as with every other
 * step. A server that could write claims would be a server that could
 * grant standing.
 *
 * FAILS CLOSED. With `RECLAIM_ATTESTORS` unset there is no trust anchor,
 * and this returns 503 rather than verifying nothing and reporting
 * success — see the SDK's note on empty attestor sets.
 */
const FRESHNESS_MS = 90 * 86_400_000;

export async function POST(req: Request) {
  const attestors = reclaimAttestors(process.env);
  if (attestors.length === 0)
    return NextResponse.json(
      {
        error:
          "claim verification is not configured: RECLAIM_ATTESTORS is unset, " +
          "so there is no attestor set to check a proof against",
      },
      { status: 503 },
    );

  let body: {
    proof?: unknown;
    pkh?: unknown;
    kind?: unknown;
    providerId?: unknown;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "expected a JSON body" }, { status: 400 });
  }

  const pkh = typeof body.pkh === "string" ? body.pkh : "";
  if (!/^[0-9a-f]{56}$/.test(pkh))
    return NextResponse.json(
      { error: "pkh must be a 28-byte payment key hash in hex" },
      { status: 400 },
    );

  // Which provider this proof is being filed as. Required, because the
  // proof cannot answer it: every Reclaim HTTP provider reports
  // `provider: "http"`, so without this the record would say "http" for a
  // bank statement and an email address alike — and nothing would stop
  // one being filed as the other.
  const provider =
    typeof body.providerId === "string" ? providerById(body.providerId) : undefined;
  if (!provider)
    return NextResponse.json({ error: "unknown provider" }, { status: 400 });

  const kind = body.kind;
  if (
    kind !== "payment_account" &&
    kind !== "p2p_history" &&
    kind !== "social" &&
    kind !== "email" &&
    kind !== "venue_kyc"
  )
    return NextResponse.json({ error: "unknown claim kind" }, { status: 400 });
  // The kind is the provider's, not the caller's to choose: without this an
  // email proof could be filed as a payment account and count toward
  // admission as one.
  if (kind !== provider.kind)
    return NextResponse.json(
      { error: `this provider proves ${provider.kind}, not ${kind}` },
      { status: 400 },
    );

  const opts = {
    attestors,
    boundTo: pkh,
    maxAgeMs: FRESHNESS_MS,
    expectUrlHost: provider.urlHost,
  } as const;

  const verdict = verifyReclaimProof(body.proof, opts);
  if (!verdict.valid)
    // 422 rather than 400: the request was well formed, the proof was not.
    // The reasons are returned because a merchant whose proof is rejected
    // deserves to know whether it is stale, unbound, or from an attestor
    // we do not carry.
    return NextResponse.json(
      { valid: false, reasons: verdict.reasons },
      { status: 422 },
    );

  try {
    const claim = claimFromProof(body.proof, kind, {
      ...opts,
      boundTo: pkh,
      // The Reclaim provider id: canonical, and a reader of the chain can
      // resolve it against Reclaim's public provider API.
      providerLabel: provider.id,
    });
    return NextResponse.json({ valid: true, claim, signers: verdict.trustedSigners });
  } catch (e) {
    return NextResponse.json(
      { valid: false, reasons: [String(e instanceof Error ? e.message : e)] },
      { status: 422 },
    );
  }
}
