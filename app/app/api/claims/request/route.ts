import { NextResponse } from "next/server";
import { ReclaimProofRequest } from "@reclaimprotocol/js-sdk";
import { bindingContext } from "@qrpay/sdk";
import { providerById } from "../../../lib/providers";
import { network } from "../../../lib/server";

export const dynamic = "force-dynamic";

/**
 * Start a Reclaim proof request for a merchant.
 *
 * POST { providerId, pkh } -> { config, sessionId, provider }
 *
 * The application secret never leaves this process. `init` signs the
 * request with it and `toJsonString` carries the SIGNATURE rather than
 * the secret — verified against the live API before this was written —
 * so the browser gets a config it can run and nothing it could reuse.
 *
 * THE CONTEXT IS SET HERE, not in the browser, and that is the security
 * of the whole flow. It carries the merchant's key hash, which binds the
 * proof to one wallet so another merchant cannot present it; and a
 * 128-bit nonce, which keeps the anchored digest from being guessable —
 * see `bindingContext`, since these providers prove low-entropy things
 * like a name and a date of birth. A browser that chose its own context
 * could drop both.
 */
export async function POST(req: Request) {
  const appId = process.env.RECLAIM_APP_ID?.trim();
  const appSecret = process.env.RECLAIM_APP_SECRET?.trim();
  if (!appId || !appSecret)
    return NextResponse.json(
      {
        error:
          "proof requests are not configured: RECLAIM_APP_ID and " +
          "RECLAIM_APP_SECRET must both be set",
      },
      { status: 503 },
    );

  let body: { providerId?: unknown; pkh?: unknown };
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

  // Only providers this deployment offers. Without this check a caller
  // could spend our application's credentials on any provider in
  // Reclaim's catalogue, and we would have published no description of
  // what it discloses.
  const id = typeof body.providerId === "string" ? body.providerId : "";
  const known = providerById(id);

  /**
   * An escape hatch for evaluating providers that are not in the
   * catalogue yet — the bank proofs, above all, since the only
   * payment_account provider we have is broken and its replacement has
   * to be found by trying candidates from Reclaim's dashboard.
   *
   * SERVER-side flag, deliberately not NEXT_PUBLIC: a browser must not
   * be able to turn it on. Off in production, where the allowlist is the
   * whole point, and the response says plainly that an undescribed
   * provider is undescribed rather than inventing a disclosure list.
   */
  // Never on mainnet, whatever the flag says: there the allowlist is the
  // whole point.
  const anyProvider =
    process.env.ALLOW_ANY_RECLAIM_PROVIDER === "true" && network() !== "Mainnet";
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  const provider =
    known ??
    (anyProvider && UUID.test(id)
      ? {
          id,
          name: `Untested provider ${id.slice(0, 8)}`,
          kind: "payment_account" as const,
          proves: "Unknown — this provider is being evaluated.",
          discloses: [
            "unknown: this deployment has not described this provider, so" +
              " read Reclaim's own description before proving anything real",
          ],
        }
      : undefined);

  if (!provider)
    return NextResponse.json(
      {
        error: anyProvider
          ? "providerId must be a UUID"
          : "unknown provider",
      },
      { status: 400 },
    );

  try {
    const request = await ReclaimProofRequest.init(
      appId,
      appSecret,
      provider.id,
    );
    const { contextMessage } = bindingContext(pkh);
    // The address argument is Reclaim's, for on-chain callbacks we do not
    // use; the message is ours and carries the binding.
    request.addContext("0x0", contextMessage);

    return NextResponse.json({
      config: request.toJsonString(),
      sessionId: request.getSessionId(),
      provider: {
        id: provider.id,
        name: provider.name,
        kind: provider.kind,
        proves: provider.proves,
        discloses: provider.discloses,
      },
    });
  } catch (e) {
    return NextResponse.json(
      { error: String(e instanceof Error ? e.message : e) },
      { status: 502 },
    );
  }
}
