"use client";
import { useEffect, useState } from "react";
import { CORRIDORS, accountConfidence } from "@qrpay/sdk";
import { admission, type Admission } from "../lib/admission";
import { anchorMyIdentity } from "../lib/anchor";
import { keriConfig, knownAid, walletAid } from "../lib/keri";
import { PROVIDERS, type ClaimKindName } from "../lib/providers";
import { fetchJson } from "../lib/json-fetch";
import { scanTxUrl } from "../lib/client-sdk";
import { useWalletConnect } from "../lib/wallet";
import {
  DEFAULT_MAX_ORDER_USDC,
  eciesKeys,
  ensureEciesKeys,
  maxOrderUsdc,
  merchantProfile,
  storageWritable,
  setMaxOrderUsdc,
  setMerchantProfile,
  type MerchantProfile,
} from "../lib/identity";

/**
 * A merchant's own setup, so joining does not require us to provision
 * anything.
 *
 * Everything here is this merchant's to declare: who they are, which
 * corridors they can actually settle, and the largest order they want to
 * take. The identity is the signify AID their KERI agent holds, and the
 * encryption key is derived from their wallet; both are shown rather than
 * hidden, because a merchant about to front real money
 * should be able to see what identifies them.
 *
 * Corridors are limited to the rails a buyer can currently pay on. Letting
 * a merchant advertise a corridor nobody can scan would strand orders
 * neither side could complete.
 */
/** What the chain says this merchant has earned. */
/** A claim the server verified for us. */
interface VerifiedClaim {
  kind: ClaimKindName;
  provider: string;
  identifier: string;
  provedAt: number;
  expiresAt?: number;
}

const CLAIM_KINDS: ReadonlyArray<{ value: ClaimKindName; label: string }> = [
  { value: "p2p_history", label: "Trades on another P2P venue" },
  { value: "payment_account", label: "Control of a payment account" },
  { value: "venue_kyc", label: "Identity verified by a venue" },
  { value: "social", label: "A social account" },
  { value: "email", label: "An email address" },
];

interface Standing {
  score: number;
  tier: string;
  orders: number;
  settled: number;
  disputed: number;
  maxOrderUsdc: string;
}

export function DeskSetup({ onReady }: { onReady?: () => void }) {
  const [standing, setStanding] = useState<Standing | null>(null);
  const { conn, getApi } = useWalletConnect();

  /** Whether identity is configured at all. Null hides the affordance. */
  const identityAvailable = keriConfig() !== null;
  const [anchoring, setAnchoring] = useState(false);
  const [anchorTx, setAnchorTx] = useState<string | null>(null);
  /** null while we have not yet been able to ask the chain. */
  const [anchorKnown, setAnchorKnown] = useState(false);
  /** Whether anyqr will route orders to this desk. See lib/admission. */
  const [admissionState, setAdmission] = useState<Admission | null>(null);
  const [anchorAid, setAnchorAid] = useState<string | null>(null);
  const [anchorError, setAnchorError] = useState<string | null>(null);

  /** Claims verified in this session, carried by the next anchor. */
  const [claims, setClaims] = useState<VerifiedClaim[]>([]);
  /** The provider currently being proved, or null. */
  const [claimBusy, setClaimBusy] = useState<string | null>(null);
  /** Proofs are a way to raise limits later, not part of opening a desk. */
  const [proofsOpen, setProofsOpen] = useState(false);
  const [claimError, setClaimError] = useState<string[] | null>(null);

  /**
   * Run a Reclaim proof for one provider, then verify it.
   *
   * The request is built on the server, because the application secret
   * signs it and the context carries the wallet binding and the nonce
   * that keeps the anchored digest unguessable. The browser only runs
   * the flow and hands back what Reclaim produced.
   *
   * The proof is verified server-side afterwards even though Reclaim
   * produced it, because what the browser hands us is not evidence of
   * anything until a signature from an attestor we trust has been
   * checked against it.
   */
  const prove = async (providerId: string) => {
    if (!conn) return;
    setClaimBusy(providerId);
    setClaimError(null);
    try {
      const { paymentCredentialOf } = await import("@lucid-evolution/lucid");
      const pkh = paymentCredentialOf(conn.address).hash;

      const started = await fetchJson<{
        config?: string;
        provider?: { kind: ClaimKindName };
        error?: string;
      }>("/api/claims/request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ providerId, pkh }),
      });
      const startBody = started.data;
      if (!started.ok || !startBody?.config || !startBody.provider) {
        setClaimError([
          started.error ?? startBody?.error ?? `could not start (${started.status})`,
        ]);
        return;
      }

      // Loaded on demand: the Reclaim SDK is large, and most visits to
      // this page never prove anything.
      const { ReclaimProofRequest } = await import("@reclaimprotocol/js-sdk");
      const request = await ReclaimProofRequest.fromJsonString(startBody.config);
      const kind = startBody.provider.kind;

      await request.triggerReclaimFlow();
      await request.startSession({
        onSuccess: async (proofs) => {
          const proof = Array.isArray(proofs) ? proofs[0] : proofs;
          const res = await fetchJson<{
            valid?: boolean;
            claim?: VerifiedClaim;
            reasons?: string[];
            error?: string;
          }>("/api/claims/verify", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ proof, pkh, kind, providerId }),
          });
          const d = res.data;
          if (!res.ok || !d?.valid || !d.claim) {
            setClaimError(
              d?.reasons ?? [res.error ?? d?.error ?? `verification failed (${res.status})`],
            );
            return;
          }
          setClaims((prev) => [
            // One claim per provider and kind; re-proving replaces.
            ...prev.filter(
              (c) => !(c.provider === d.claim!.provider && c.kind === d.claim!.kind),
            ),
            d.claim!,
          ]);
          setClaimError(null);
        },
        onError: (err) => {
          setClaimError([String(err instanceof Error ? err.message : err)]);
        },
      });
    } catch (e) {
      setClaimError([String(e instanceof Error ? e.message : e)]);
    } finally {
      setClaimBusy(null);
    }
  };

  /**
   * Anchor this desk's identity on chain.
   *
   * The AID comes from the agent, keyed to this wallet — so it is the
   * merchant's identity, not ours, and it is recoverable by reconnecting
   * the same wallet anywhere.
   */
  const anchor = async () => {
    if (!profile || !conn) return;
    // Derive the key from the wallet if this desk has none. It must exist
    // before the anchor, because the anchor PUBLISHES the public half and
    // buyers encrypt to whatever it says — a key created afterwards would
    // not match what was published.
    const api = await getApi();
    if (!api) {
      setAnchorError("Wallet unavailable. Reconnect and try again.");
      return;
    }
    const keys = await ensureEciesKeys(api, conn.address);
    if (!keys) {
      setAnchorError("Could not derive an encryption key from this wallet.");
      return;
    }
    setAnchoring(true);
    setAnchorError(null);
    try {
      const { paymentCredentialOf } = await import("@lucid-evolution/lucid");
      const pkh = paymentCredentialOf(conn.address).hash;
      // Resolved against the SDK's own corridor list rather than split
      // out of the string. `"RAIL:CCY".split(":")` yields two plain
      // strings, which the record's schema does not accept — the previous
      // version cast the whole draft to silence that, and the cast also
      // hid every other field. A corridor the SDK does not know is
      // dropped here rather than anchored as a rail nobody can pay.
      const corridors = profile.corridors.flatMap((c) => {
        const found = CORRIDORS.find((x) => `${x.rail}:${x.currency}` === c);
        return found ? [{ rail: found.rail, currency: found.currency }] : [];
      });
      if (corridors.length === 0) {
        setAnchorError("None of the selected corridors are ones a buyer can pay.");
        return;
      }
      const result = await anchorMyIdentity(getApi, conn.address, {
        v: 1,
        pkh,
        claims: claims.map((c) => ({ ...c, provedAt: c.provedAt })),
        role: "merchant",
        displayName: profile.displayName || "merchant",
        corridors,
        eciesPubkey: keys.publicKeyHex,
      });
      setAnchorTx(result.txHash);
      setAnchorAid(result.aid);
      setAid(result.aid);
    } catch (e) {
      setAnchorError(String(e instanceof Error ? e.message : e));
    } finally {
      setAnchoring(false);
    }
  };
  const [profile, setProfile] = useState<MerchantProfile | null>(null);
  const [ceiling, setCeiling] = useState<string>("");
  const [aid, setAid] = useState<string | null>(null);
  const [ecies, setEcies] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [storageBlocked, setStorageBlocked] = useState(false);

  // Reputation, recomputed from the chain rather than read from anywhere.
  // Ask the chain whether this identifier is already anchored. Without
  // this the desk offered "Anchor my identity" after every reload, and a
  // merchant who took it paid a fee to write a record they already had.
  useEffect(() => {
    // Looked up by the SIGNIFY AID, the one anchoring writes. This used to
    // ask about a device key nothing ever anchored, so the answer was
    // always "not anchored".
    if (!aid) return;
    let live = true;
    fetch(`/api/identity/mine?aid=${encodeURIComponent(aid)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then(
        (
          d: {
            anchored?: boolean;
            txHash?: string;
            claimKinds?: string[];
          } | null,
        ) => {
          if (!live || !d) return;
          setAnchorKnown(true);
          if (d.anchored && d.txHash) setAnchorTx(d.txHash);
          // Admission reads what the CHAIN carries, not what was proved
          // in this browser session: a proof is only admission evidence
          // once it is anchored where anyone can see it.
          setAdmission(
            admission({
              anchored: !!d.anchored,
              claimKinds: d.claimKinds,
            }),
          );
        },
      )
      .catch(() => {
        /* a failed read leaves anchorKnown false, so the desk says it
           could not check rather than inviting a duplicate anchor. */
      });
    return () => {
      live = false;
    };
  }, [aid]);

  useEffect(() => {
    let live = true;
    void import("@lucid-evolution/lucid").then(async ({ paymentCredentialOf }) => {
      // The desk's wallet is the subject. Its address comes from the
      // connected wallet, so the pkh is derived rather than stored.
      const conn = localStorage.getItem("qrpay:wallet");
      if (!conn) return;
      let pkh: string;
      try {
        pkh = paymentCredentialOf(JSON.parse(conn).address).hash;
      } catch {
        return;
      }
      const r = await fetch(`/api/reputation?pkh=${pkh}`).catch(() => null);
      if (!r?.ok || !live) return;
      const d = (await r.json()) as { score: Standing };
      if (live) setStanding(d.score);
    });
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    setProfile(merchantProfile());
    setCeiling((Number(maxOrderUsdc()) / 1_000_000).toString());
    setEcies(eciesKeys()?.publicKeyHex ?? null);
    if (!storageWritable()) setStorageBlocked(true);
  }, []);

  // The signify AID, if this browser has seen it: no wallet prompt just to
  // show it. Unknown means the agent has not been asked here yet.
  useEffect(() => {
    if (!conn) {
      setAid(null);
      return;
    }
    let live = true;
    void import("@lucid-evolution/lucid").then(({ paymentCredentialOf }) => {
      try {
        const known = knownAid("merchant", paymentCredentialOf(conn.address).hash);
        if (live) setAid(known);
      } catch {
        /* an unreadable address leaves the identity unknown */
      }
    });
    return () => {
      live = false;
    };
  }, [conn]);

  /** Resolve the signify AID from the agent: one wallet signature, no fee. */
  const [settingUp, setSettingUp] = useState(false);
  const setUpIdentity = async () => {
    if (!conn) return;
    setSettingUp(true);
    setAnchorError(null);
    try {
      const api = await getApi();
      if (!api) throw new Error("Wallet unavailable");
      const { paymentCredentialOf } = await import("@lucid-evolution/lucid");
      setAid(await walletAid(api, conn.address, "merchant", paymentCredentialOf(conn.address).hash));
    } catch (e) {
      setAnchorError(String(e instanceof Error ? e.message : e));
    } finally {
      setSettingUp(false);
    }
  };

  const live = CORRIDORS.filter((c) => accountConfidence[c.rail] === "verified");

  if (!profile) return null;

  /**
   * Every edit is written through to storage, not just held in state.
   *
   * This panel is remounted whenever an ancestor swaps subtrees — the
   * RoleGuard resolving `restoring`, the page re-reading the chain — and
   * a remount resets local state to whatever storage last held. A
   * merchant typing their desk name watched it vanish the moment the
   * balance arrived. Persisting on change makes a remount restore the
   * draft instead of discarding it.
   *
   * Safe to persist a half-filled draft: deskReady() needs a name, a
   * corridor, an identity AND keys, so an incomplete profile can never
   * read as a desk that is ready to take orders.
   */
  const edit = (next: MerchantProfile) => {
    setProfile(next);
    setMerchantProfile(next);
  };

  const toggle = (key: string) =>
    profile &&
    edit({
      ...profile,
      corridors: profile.corridors.includes(key)
        ? profile.corridors.filter((c) => c !== key)
        : [...profile.corridors, key],
    });

  const save = () => {
    const units = BigInt(
      Math.max(1, Math.round((Number(ceiling) || 0) * 1_000_000)),
    );
    setMerchantProfile(profile);
    setMaxOrderUsdc(units);
    setSaved(true);
    onReady?.();
  };

  const complete =
    profile.displayName.trim().length > 0 && profile.corridors.length > 0;

  return (
    <div className="card mb-6">
      <div className="eyebrow mb-2">Your desk</div>

      {storageBlocked && (
        <div className="text-sm text-[color:var(--warning)] mb-3">
          This browser won&rsquo;t let us store your keys — a private window
          blocks it. You can&rsquo;t accept orders without them.
        </div>
      )}

      <label className="block text-sm mb-1" htmlFor="desk-name">
        Display name
      </label>
      <input
        id="desk-name"
        value={profile.displayName}
        onChange={(e) =>
          edit({ ...profile, displayName: e.target.value.slice(0, 64) })
        }
        placeholder="Mumbai desk"
        className="w-full mb-4 px-3 py-2 rounded border border-[color:var(--border-soft)] bg-[color:var(--surface)] text-sm"
      />

      <div className="text-sm mb-1">Corridors you can settle</div>
      <div className="text-xs text-[color:var(--text-muted)] mb-2">
        Only rails a buyer can pay on today are listed.
      </div>
      <div className="flex flex-wrap gap-2 mb-4">
        {live.map((c) => {
          const key = `${c.rail}:${c.currency}`;
          const on = profile.corridors.includes(key);
          return (
            <button
              key={key}
              type="button"
              onClick={() => toggle(key)}
              aria-pressed={on}
              className={`text-xs px-2.5 py-1.5 rounded border ${
                on
                  ? "bg-[color:var(--accent)] text-[color:var(--accent-ink)] border-[color:var(--border)]"
                  : "border-[color:var(--border-soft)] text-[color:var(--text-muted)]"
              }`}
            >
              {c.rail} · {c.currency}
            </button>
          );
        })}
      </div>

      <label className="block text-sm mb-1" htmlFor="desk-ceiling">
        Largest order you&rsquo;ll take (USDC)
      </label>
      <div className="text-xs text-[color:var(--text-muted)] mb-2">
        Recorded on chain when you accept. The validator refuses any order
        above it, so it caps your exposure per trade.
        {standing && (
          <>
            {" "}
            Your reputation currently supports up to{" "}
            <strong>
              {(Number(standing.maxOrderUsdc) / 1_000_000).toFixed(0)}
            </strong>
            . Setting more than that is allowed — the ceiling is your own
            declaration, not a limit the chain derives.
          </>
        )}
      </div>
      <input
        id="desk-ceiling"
        type="number"
        min="1"
        step="1"
        value={ceiling}
        onChange={(e) => setCeiling(e.target.value)}
        placeholder={String(Number(DEFAULT_MAX_ORDER_USDC) / 1_000_000)}
        className="w-full mb-4 px-3 py-2 rounded border border-[color:var(--border-soft)] bg-[color:var(--surface)] text-sm"
      />

      <button
        type="button"
        onClick={save}
        disabled={!complete}
        className="btn btn-primary text-sm px-4 py-2 disabled:opacity-50"
      >
        {saved ? "Saved ✓" : "Save"}
      </button>
      {!complete && (
        <span className="text-xs text-[color:var(--text-muted)] ml-3">
          A name and at least one corridor are needed.
        </span>
      )}

      {standing && (
        <div className="mt-4 pt-4 border-t border-[color:var(--border-soft)]">
          <div className="eyebrow mb-2">Your standing</div>
          <div className="text-sm font-mono">
            {standing.tier} · {standing.score}/1000 · {standing.settled} of{" "}
            {standing.orders} settled
            {standing.disputed > 0 && ` · ${standing.disputed} disputed`}
          </div>
          <div className="text-xs text-[color:var(--text-muted)] mt-1.5 max-w-prose">
            Computed from your counterparties&rsquo; signed attestations, not
            stored anywhere — anyone can recompute it and get the same
            number. A trade arbitration finds against you takes it to zero.
          </div>
        </div>
      )}

      {identityAvailable && (
        <div className="mt-4 pt-4 border-t border-[color:var(--border-soft)]">
          <div className="eyebrow mb-2">Your identity on chain</div>
          <div className="text-xs text-[color:var(--text-muted)] mb-3 max-w-prose">
            Publishes a CIP-0170 attestation: your name, the corridors you
            settle and the key buyers encrypt to, signed by an identifier
            only you control. Your wallet derives it, so reconnecting the
            same wallet anywhere recovers the same identity.
          </div>
          {anchorAid && (
            <div className="text-xs font-mono break-all mb-2">{anchorAid}</div>
          )}
          {anchorTx ? (
            <a
              href={scanTxUrl(anchorTx) ?? undefined}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs underline text-[color:var(--success)]"
            >
              Anchored ✓ — view on chain
            </a>
          ) : !aid ? (
            // The identity has not been resolved in this browser, so we
            // cannot ask the chain about it. Resolving it is free; anchoring
            // before knowing is what produced duplicate anchors.
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={setUpIdentity}
                disabled={settingUp || !conn}
                className="btn btn-ghost text-sm px-4 py-2 disabled:opacity-50"
              >
                {settingUp ? "Setting up…" : "Set up my identity"}
              </button>
              <span className="text-xs text-[color:var(--text-muted)]">
                One wallet signature, no fee. Creates your KERI identity — the one your orders, quotes
                and anchor all carry.
              </span>
            </div>
          ) : !anchorKnown ? (
            // We could not reach the chain to check. Offering the button
            // here is what produced duplicate anchors, so it says what it
            // does not know instead of guessing the cheaper answer.
            <div className="text-xs text-[color:var(--text-muted)]">
              Checking whether this identity is already anchored…
            </div>
          ) : (
            <button
              type="button"
              onClick={anchor}
              disabled={anchoring || !complete || !conn}
              className="btn btn-primary text-sm px-4 py-2 disabled:opacity-50"
            >
              {anchoring ? "Anchoring…" : "Anchor my identity"}
            </button>
          )}
          {!complete && !anchorTx && (
            <span className="text-xs text-[color:var(--text-muted)] ml-3">
              Save your desk details first.
            </span>
          )}
          {anchorError && (
            <div className="text-xs text-[color:var(--warning)] mt-2 break-words">
              {anchorError}
            </div>
          )}

          {/* Verified claims, carried by the anchor above. A claim is a
              hash of a proof, never the proof — anyone holding the proof
              can check it against the hash, and everyone else learns only
              that a claim of this kind was made. */}
          <div className="mt-4">
            {/* Collapsed by default. This is a way to raise your limits
                later, not a step in setting up a desk, and three providers
                asking for bank logins sitting open mid-form read as
                something required. */}
            {admissionState && !admissionState.admitted && (
              <div className="text-xs mb-2 text-[color:var(--warning)]">
                {admissionState.reason} anyqr will not route orders to this
                desk until that is fixed.
              </div>
            )}
            {admissionState && admissionState.admitted && !admissionState.enforced && (
              <div className="text-xs mb-2 text-[color:var(--text-faint)]">
                Admission is advisory on Preprod — a desk with no proof can
                still accept here. It is enforced on Mainnet.
              </div>
            )}
            <button
              type="button"
              onClick={() => setProofsOpen((v) => !v)}
              className="flex items-center gap-2 eyebrow mb-2 hover:opacity-80"
            >
              <span>{proofsOpen ? "▾" : "▸"}</span>
              <span>Proofs</span>
              {claims.length > 0 && (
                <span className="text-[color:var(--success)] normal-case font-normal">
                  {claims.length} held
                </span>
              )}
              {claims.length === 0 && (
                <span className="text-[color:var(--text-faint)] normal-case font-normal">
                  {admissionState?.enforced
                    ? "required to be routed orders"
                    : "raises your limits"}
                </span>
              )}
            </button>
            {proofsOpen && (
            <>
            {claims.length > 0 && (
              <ul className="mb-3 space-y-1">
                {claims.map((c) => (
                  <li key={`${c.kind}:${c.provider}`} className="text-xs">
                    <span className="text-[color:var(--success)]">✓</span>{" "}
                    <span className="font-medium">{c.provider}</span>{" "}
                    <span className="text-[color:var(--text-muted)]">
                      {CLAIM_KINDS.find((k) => k.value === c.kind)?.label ?? c.kind}
                    </span>
                    <div className="font-mono text-[color:var(--text-faint)] break-all">
                      {c.identifier}
                    </div>
                  </li>
                ))}
              </ul>
            )}
            <div className="text-xs text-[color:var(--text-muted)] mb-2 max-w-prose">
              {anchorTx
                ? "Already anchored. New proofs are carried by your next anchor."
                : "Optional. A proof from another venue — trades you have already settled, an account you control — raises what buyers can see about you. Only its hash is published."}
            </div>
            <ul className="space-y-3">
              {PROVIDERS.map((p) => {
                const held = claims.find((c) => c.kind === p.kind);
                return (
                  <li
                    key={p.id}
                    className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-[color:var(--border-soft)] last:border-0"
                  >
                    <div className="min-w-[14rem] flex-1">
                      <div className="text-sm font-medium">{p.name}</div>
                      <div className="text-xs text-[color:var(--text-muted)] max-w-prose">
                        {p.proves}
                      </div>
                      {/* Said before they start, not after. None of this
                          is published — only a digest is — but it does
                          pass through our server while being checked. */}
                      <div className="text-xs text-[color:var(--text-faint)] mt-1 max-w-prose">
                        Shares with this site: {p.discloses.join(", ")}. Only a
                        hash goes on chain.
                      </div>
                    </div>
                    {/* A provider broken at source gets no button. Offering
                        one sends a merchant through a bank login to a
                        failure that is not their fault and that no retry
                        fixes. The reason is named instead. */}
                    {p.broken ? (
                      <span
                        className="text-xs text-[color:var(--text-faint)] shrink-0"
                        title={p.broken}
                      >
                        Unavailable
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => prove(p.id)}
                        disabled={claimBusy !== null || !conn}
                        className="btn text-xs px-3 py-2 disabled:opacity-50 shrink-0"
                      >
                        {claimBusy === p.id
                          ? "Proving…"
                          : held
                            ? "Prove again"
                            : "Prove"}
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
            {claimError && (
              <ul className="text-xs text-[color:var(--warning)] mt-2 space-y-1">
                {claimError.map((r) => (
                  <li key={r} className="break-words">
                    {r}
                  </li>
                ))}
              </ul>
            )}
            </>
            )}
          </div>
        </div>
      )}

      {!identityAvailable && (
        <div className="mt-4 pt-4 border-t border-[color:var(--border-soft)] text-xs text-[color:var(--text-muted)] max-w-prose">
          Publishing an identity on chain needs a KERI agent, which this
          deployment has not been given. Everything else works without one.
        </div>
      )}

      <details className="mt-5">
        <summary className="text-xs text-[color:var(--text-muted)] cursor-pointer">
          Your identity and encryption keys
        </summary>
        <dl className="mt-2 flex flex-col gap-2 text-xs">
          <div>
            <dt className="text-[color:var(--text-muted)]">
              identity (KERI AID, witnessed)
            </dt>
            <dd className="font-mono break-all">{aid ?? "not set up yet"}</dd>
          </div>
          <div>
            <dt className="text-[color:var(--text-muted)]">
              encryption key buyers send the shop QR to
            </dt>
            <dd className="font-mono break-all">{ecies ?? "unavailable"}</dd>
          </div>
        </dl>
        <p className="text-xs text-[color:var(--text-muted)] mt-2 max-w-prose">
          Your identity is a KERI identifier held by your own agent and
          witnessed, so anyone can check its key event log. The same identifier
          goes into every order you accept and onto your anchor, quotes and the
          attestations rating you. The encryption key is derived from your
          wallet, so reconnecting it anywhere recovers the same one.
        </p>
      </details>
    </div>
  );
}
