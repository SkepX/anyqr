import { NextResponse } from "next/server";
import { signifyAgent } from "@qrpay/sdk";
import { allow, clientIp } from "../../../lib/rate-limit";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Issue anyqr's credential for an identity, and return the chain.
 *
 * POST { aid, pkh, role, corridors? } -> { credentialSaid, chain, schemaSaid }
 *
 * The chain is what an AUTH_BEGIN publishes: the credential, the issuer's
 * key event log and the registry events, so a verifier can check who
 * vouched for this identity without asking us for anything afterwards.
 *
 * Buyers get one as well as desks. A buyer's anchor and the reputation
 * stamps they sign are CIP-0170 attestations, and without an AUTH_BEGIN
 * behind them they fail the first verification step.
 *
 * WHY THE SERVER HOLDS THIS KEY. The assertion is ours — "this is an
 * identity anyqr recognises" — so the key that makes it has to be ours too. It is
 * a narrow key: it can issue and revoke credentials and nothing else. It
 * cannot seal a merchant's attestations, spend an escrow, or resolve a
 * dispute. The merchant's own passcode is derived in their browser from a
 * signature by their wallet and never reaches us, so we cannot act as
 * them. That asymmetry is the design, not an accident of deployment.
 *
 * WHAT THIS DOES NOT ESTABLISH. It does not verify that the caller
 * controls the AID they are asking about. It does not need to: a
 * credential about someone else's AID is useless to the requester,
 * because publishing attestations under it requires seals in that AID's
 * key event log, which only its controller can write. What a caller could
 * do is make us issue credentials about arbitrary identifiers, which is a
 * noise problem rather than an authority one — so it is rate limited, per
 * caller and per key, and worth revisiting if the credential ever carries
 * a claim stronger than "we recognise this desk".
 */
const ISSUER_NAME = process.env.ANYQR_ISSUER_NAME ?? "anyqr-issuer";
const REGISTRY_NAME = process.env.ANYQR_ISSUER_REGISTRY_NAME ?? "anyqr-desks";

export async function POST(req: Request) {
  const bran = process.env.ANYQR_ISSUER_BRAN?.trim();
  const url = process.env.KERIA_URL?.trim();
  const bootUrl = process.env.KERIA_BOOT_URL?.trim();
  const schemaSaid = process.env.ANYQR_SCHEMA_SAID?.trim();
  const schemaOobi = process.env.ANYQR_SCHEMA_OOBI?.trim();
  const witnesses = (process.env.KERI_WITNESSES ?? "")
    .split(",")
    .map((w) => w.trim())
    .filter(Boolean);

  if (!bran || !url || !bootUrl || !schemaSaid)
    return NextResponse.json(
      {
        error:
          "credential issuance is not configured: ANYQR_ISSUER_BRAN, " +
          "KERIA_URL, KERIA_BOOT_URL and ANYQR_SCHEMA_SAID are all required. " +
          "Run scripts/issuer-bootstrap.mjs first.",
      },
      { status: 503 },
    );

  // An identity needs this once, before its first attestation.
  if (!allow(`credential:${clientIp(req)}`, 5, 10 * 60_000))
    return NextResponse.json({ error: "too many requests" }, { status: 429, headers: { "retry-after": "600" } });
  let body: { aid?: unknown; pkh?: unknown; role?: unknown; corridors?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "expected a JSON body" }, { status: 400 });
  }

  const aid = typeof body.aid === "string" ? body.aid.trim() : "";
  // CESR qb64 for a self-addressing or transferable prefix: 44 characters.
  // A basic B-prefix has no key event log, so no seal can ever exist for
  // it and a credential about one would vouch for something unusable.
  if (!/^[DE][A-Za-z0-9_-]{43}$/.test(aid))
    return NextResponse.json(
      {
        error:
          "aid must be a transferable or self-addressing CESR identifier; " +
          "a basic prefix has no key event log and cannot carry a seal",
      },
      { status: 400 },
    );

  const pkh = typeof body.pkh === "string" ? body.pkh : "";
  if (!/^[0-9a-f]{56}$/.test(pkh))
    return NextResponse.json(
      { error: "pkh must be a 28-byte payment key hash in hex" },
      { status: 400 },
    );

  const role = body.role === "buyer" || body.role === "merchant" ? body.role : null;
  if (!role)
    return NextResponse.json({ error: 'role must be "buyer" or "merchant"' }, { status: 400 });

  if (!allow(`credential:${pkh}`, 3, 60 * 60_000))
    return NextResponse.json({ error: "too many requests for this key" }, { status: 429, headers: { "retry-after": "3600" } });

  // Corridors describe a desk; a buyer's credential carries none.
  const corridors = role === "merchant" && Array.isArray(body.corridors)
    ? body.corridors.filter((c): c is string => typeof c === "string").join(",")
    : "";

  try {
    const agent = await signifyAgent({
      url,
      bootUrl,
      bran,
      witnesses,
      witnessOobis: (process.env.KERI_WITNESS_OOBIS ?? "")
        .split(",")
        .map((w) => w.trim())
        .filter(Boolean),
      toad: process.env.KERI_TOAD ? Number(process.env.KERI_TOAD) : undefined,
    });

    // Resolving is idempotent and cheap; issuing against a schema the
    // agent has never seen fails with an error that does not say so.
    if (schemaOobi) await agent.resolveSchema(schemaOobi);

    const issuerAid = await agent.aidFor(ISSUER_NAME);
    const registry = await agent.registryFor(ISSUER_NAME, REGISTRY_NAME);

    const credentialSaid = await agent.issueCredential(ISSUER_NAME, {
      registry,
      schema: schemaSaid,
      holder: aid,
      attributes: { pkh, role, ...(corridors ? { corridors } : {}) },
    });

    const chain = await agent.credentialChain(credentialSaid);

    return NextResponse.json({
      credentialSaid,
      chain,
      schemaSaid,
      issuerAid,
      registry,
    });
  } catch (e) {
    return NextResponse.json(
      { error: String(e instanceof Error ? e.message : e).slice(0, 400) },
      { status: 502 },
    );
  }
}
