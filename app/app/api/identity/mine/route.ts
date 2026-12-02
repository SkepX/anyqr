import { NextResponse } from "next/server";
import { findThread } from "@qrpay/sdk";
import { validatorToAddress, validatorToScriptHash } from "@lucid-evolution/lucid";
import { identityScript, network, readOnly } from "../../../lib/server";
import { claimKindsOfTx } from "../../../lib/chain";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Has this identifier published an identity record?
 *
 * GET /api/identity/mine?aid=E... -> { anchored, txHash?, at?, anchors?, digest? }
 *
 * WHY A THREAD BEATS A SCAN. This used to answer by fetching the last
 * hundred transactions at metadata label 1170 and parsing every one of
 * them. That is O(history) for a question with a one-word answer, it costs
 * a hundred-odd Blockfrost calls each time the desk loads, and it is
 * simply WRONG past the window: the hundred-and-first anchor makes an
 * older one invisible, and the desk would offer to anchor an identity that
 * already exists — which on mainnet is a fee paid for a duplicate record.
 *
 * Now it is one lookup. Each AID has a state thread at the identity
 * validator's address, carrying a token whose name is derived from the AID,
 * so "does this AID have a thread?" is a UTxO query by asset — constant
 * work, correct at any history length, and it returns the anchor count and
 * the digest of the most recent attestation as well as the bare fact.
 *
 * FAIL CLOSED, unchanged. "Could not check" must never read as "not
 * anchored", because the caller acts on a false negative by anchoring
 * again. `findThread` throws rather than resolving empty when the chain
 * cannot be read, and that becomes a 503 here — the same contract the scan
 * had, for the same reason.
 */
export async function GET(req: Request) {
  const aid = new URL(req.url).searchParams.get("aid")?.trim();
  if (!aid || !/^[A-Za-z0-9_-]{44}$/.test(aid))
    return NextResponse.json({ error: "bad aid" }, { status: 400 });

  try {
    const client = await readOnly();
    const where = {
      address: validatorToAddress(network(), identityScript),
      policyId: validatorToScriptHash(identityScript),
      validator: identityScript,
    };
    const thread = await findThread(client, where, aid);
    if (!thread) return NextResponse.json({ anchored: false });

    // Claims for the admission gate. The thread's datum does not carry
    // them — it holds aid, anchors, lastAt and digest and nothing else —
    // so they come from the ONE transaction the thread currently points
    // at. That is a single metadata fetch, not the hundred-transaction
    // scan this route used to do.
    //
    // LIMIT, and it is a real one: a thread advances on quotes as well as
    // identity anchors, so when the latest attestation is a quote this
    // returns `undefined` rather than `[]`. Undefined means "not read",
    // and admission must not treat it as "no claims" — see the note in
    // lib/admission.
    const claimKinds = await claimKindsOfTx(thread.utxo.txHash);
    return NextResponse.json({
      anchored: true,
      txHash: thread.utxo.txHash,
      at: thread.at,
      anchors: thread.anchors,
      digest: thread.digest,
      ...(claimKinds ? { claimKinds } : {}),
    });
  } catch (e) {
    // Not knowing is not the same as not anchored, and answering "false"
    // on a failed read is what causes the duplicate. Say so instead.
    return NextResponse.json(
      { error: e instanceof Error ? e.message : String(e) },
      { status: 503 },
    );
  }
}
