"use client";
import { useEffect, useState } from "react";
import { PROVIDERS, type ClaimKindName } from "../lib/providers";
import { fetchJson } from "../lib/json-fetch";

/**
 * A standalone page for testing the Reclaim proof flow.
 *
 * The real affordance lives on the merchant desk, behind three things a
 * tester should not have to arrange: a configured KERIA agent, a
 * connected Cardano wallet, and a saved desk profile. None of them have
 * anything to do with whether a proof can be obtained and verified, so
 * this page strips them away and tests only that.
 *
 * The wallet key hash a proof is bound to is generated here rather than
 * taken from a wallet. Binding is still exercised end to end — the
 * context carries it, and verification checks it — it simply is not
 * anyone's real wallet.
 *
 * Gated behind NEXT_PUBLIC_ENABLE_CLAIMS_TEST because every run spends
 * our Reclaim application's quota, and a page that does that should not
 * be reachable by accident.
 */
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Verified {
  kind: ClaimKindName;
  provider: string;
  identifier: string;
  provedAt: number;
}

export default function ClaimsTestPage() {
  const enabled = process.env.NEXT_PUBLIC_ENABLE_CLAIMS_TEST === "true";
  const [pkh, setPkh] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [claims, setClaims] = useState<Verified[]>([]);
  /** A provider id typed in rather than chosen — see "Try another". */
  const [customId, setCustomId] = useState("");

  useEffect(() => {
    // A stand-in for a wallet's key hash: 28 bytes of hex.
    const b = new Uint8Array(28);
    crypto.getRandomValues(b);
    setPkh([...b].map((x) => x.toString(16).padStart(2, "0")).join(""));
  }, []);

  const say = (line: string) =>
    setLog((l) => [...l, `${new Date().toLocaleTimeString()}  ${line}`]);

  const prove = async (providerId: string, name: string) => {
    setBusy(providerId);
    say(`starting a proof for ${name}…`);
    try {
      const started = await fetchJson<{
        config?: string;
        provider?: { kind: ClaimKindName };
        error?: string;
      }>("/api/claims/request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ providerId, pkh }),
      });
      const sb = started.data;
      if (!started.ok || !sb?.config || !sb.provider) {
        say(`could not start: ${started.error ?? sb?.error ?? started.status}`);
        return;
      }
      say("session created, opening the Reclaim flow");

      const { ReclaimProofRequest } = await import("@reclaimprotocol/js-sdk");
      const request = await ReclaimProofRequest.fromJsonString(sb.config);
      const kind = sb.provider.kind;

      await request.triggerReclaimFlow();
      await request.startSession({
        onSuccess: async (proofs) => {
          say("a proof came back, verifying it");
          const proof = Array.isArray(proofs) ? proofs[0] : proofs;
          const res = await fetchJson<{
            valid?: boolean;
            claim?: Verified;
            reasons?: string[];
            error?: string;
          }>("/api/claims/verify", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ proof, pkh, kind, providerId }),
          });
          const d = res.data;
          if (!res.ok || !d?.valid || !d.claim) {
            say(
              `REJECTED: ${(d?.reasons ?? [res.error ?? d?.error ?? res.status]).join("; ")}`,
            );
            return;
          }
          // The claim records the Reclaim provider id; show the name.
          const label = PROVIDERS.find((x) => x.id === d.claim!.provider)?.name ?? d.claim!.provider;
          say(`VERIFIED — ${label}, hash ${d.claim.identifier.slice(0, 18)}…`);
          setClaims((c) => [...c.filter((x) => x.kind !== d.claim!.kind), d.claim!]);
        },
        onError: (err) => say(`failed: ${String(err instanceof Error ? err.message : err)}`),
      });
    } catch (e) {
      say(`error: ${String(e instanceof Error ? e.message : e)}`);
    } finally {
      setBusy(null);
    }
  };

  if (!enabled)
    return (
      <main className="max-w-2xl mx-auto p-10">
        <h1 className="display text-3xl mb-3">Claims test</h1>
        <p className="text-sm text-[color:var(--text-muted)] max-w-prose">
          Disabled. Set <code>NEXT_PUBLIC_ENABLE_CLAIMS_TEST=true</code> to
          turn this page on. It spends the Reclaim application&rsquo;s quota
          every time it runs, so it is off unless someone asks for it.
        </p>
      </main>
    );

  return (
    <main className="max-w-2xl mx-auto p-6 sm:p-10">
      <div className="eyebrow mb-2">Test page</div>
      <h1 className="display text-3xl mb-3">Prove something</h1>
      <p className="text-sm text-[color:var(--text-muted)] mb-6 max-w-prose">
        Pick a provider and follow the Reclaim flow. You will sign in to that
        service in a Reclaim window — anyqr never sees your password. When it
        finishes, the proof is checked here and the result appears below.
        Nothing is saved and nothing is published; this page is for testing
        that the flow works.
      </p>

      <div className="text-xs font-mono text-[color:var(--text-faint)] mb-6 break-all">
        test wallet id: {pkh || "…"}
      </div>

      <ul className="space-y-4 mb-8">
        {PROVIDERS.map((p) => (
          <li key={p.id} className="card flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-[14rem] flex-1">
              <div className="text-sm font-medium">{p.name}</div>
              <div className="text-xs text-[color:var(--text-muted)] max-w-prose">
                {p.proves}
              </div>
              <div className="text-xs text-[color:var(--text-faint)] mt-1 max-w-prose">
                Shares with this site: {p.discloses.join(", ")}. Only a hash is
                ever published.
              </div>
              {p.broken && (
                <div className="text-xs text-[color:var(--warning)] mt-1 max-w-prose">
                  Last known to fail: {p.broken}. Test it anyway — this page
                  exists to find out whether that is still true, and the
                  merchant desk is where it stays disabled.
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => prove(p.id, p.name)}
              disabled={busy !== null || !pkh}
              className="btn btn-primary text-sm px-4 py-2 disabled:opacity-50 shrink-0"
            >
              {busy === p.id
                ? "Proving…"
                : p.broken
                  ? "Test anyway"
                  : "Prove"}
            </button>
          </li>
        ))}
      </ul>

      <div className="card mb-8">
        <div className="eyebrow mb-2">Try another provider</div>
        <p className="text-xs text-[color:var(--text-muted)] mb-3 max-w-prose">
          Paste a provider ID from the Reclaim dashboard — an SBI or UPI one,
          for instance. This deployment has no description of what such a
          provider discloses, so read Reclaim&rsquo;s own description before
          proving anything with a real account.
        </p>
        <div className="flex flex-wrap gap-2">
          <input
            value={customId}
            onChange={(e) => setCustomId(e.target.value.trim())}
            placeholder="00000000-0000-0000-0000-000000000000"
            className="flex-1 min-w-[18rem] px-3 py-2 rounded border border-[color:var(--border-soft)] bg-[color:var(--surface)] text-sm font-mono"
          />
          <button
            type="button"
            onClick={() => prove(customId, `provider ${customId.slice(0, 8)}`)}
            disabled={busy !== null || !pkh || !UUID.test(customId)}
            className="btn btn-primary text-sm px-4 py-2 disabled:opacity-50"
          >
            {busy === customId ? "Proving…" : "Test it"}
          </button>
        </div>
      </div>

      {claims.length > 0 && (
        <>
          <div className="eyebrow mb-2">Verified</div>
          <ul className="mb-8 space-y-2">
            {claims.map((c) => (
              <li key={c.kind} className="text-sm">
                <span className="text-[color:var(--success)]">✓</span>{" "}
                {PROVIDERS.find((x) => x.id === c.provider)?.name ?? c.provider}
                <div className="font-mono text-xs text-[color:var(--text-faint)] break-all">
                  {c.identifier}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}

      <div className="eyebrow mb-2">What happened</div>
      <pre className="text-xs font-mono whitespace-pre-wrap text-[color:var(--text-muted)] bg-[color:var(--surface-alt)] p-4 rounded max-h-80 overflow-auto">
        {log.length ? log.join("\n") : "nothing yet"}
      </pre>
    </main>
  );
}
