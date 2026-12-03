import "server-only";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { list, put } from "@vercel/blob";
import { CML, verifyData } from "@lucid-evolution/lucid";
import { ReclaimVerification, ResultVerificationError } from "@reclaimprotocol/client";
import {
  BANKS,
  alertFromProof,
  alertProviderById,
  checkPaymentFields,
  inspectResolve,
  missingSigners,
  openWithDisclosure,
  signerSetProblem,
  txBodyHash,
  withWitnesses,
  witnessSigners,
  type ParsedAlert,
} from "@qrpay/sdk";
import { readOrderBook, type ChainOrder } from "./orderbook";
import { registry } from "./registry";
import { readOnly } from "./server";

/**
 * Disputes: the merchant's payment proof, and the resolvers' ruling.
 *
 * THE FLOW. A buyer disputes an order. The merchant proves they paid the
 * shop by running a Reclaim session against their bank's UPI alert; the
 * server verifies the result and checks it against the order — right
 * payee, right amount, right day, a payment not already used — and keeps
 * that as the evidence. Resolvers read it, one proposes a ruling as a
 * partially signed Resolve that commits to the evidence's hash, and the
 * others co-sign until the order's threshold is met.
 *
 * WHAT THE SERVER IS TRUSTED WITH. Nothing that moves funds. It cannot
 * sign a Resolve: only resolvers' wallets can. It checks what it relays —
 * a witness counts only if it verifies over the exact transaction under a
 * required resolver's key — so it cannot forge agreement either. What it
 * holds is the evidence, sealed at rest because it names the shop.
 */

export class DisputeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/* ------------------------------------------------------------------ */
/* Storage: append-only events, sealed at rest                        */
/* ------------------------------------------------------------------ */

/**
 * Events are written once and never overwritten, as the order registry's
 * are: a public blob URL is cached, so an overwritten record could be read
 * back stale. The state of a dispute is the fold of its events.
 */
export type DisputeEvent =
  | { kind: "disclosure"; at: number; payeeVpa: string }
  | {
      kind: "session";
      at: number;
      sessionId: string;
      providerId: string;
      verificationUrl: string;
    }
  | { kind: "session-ended"; at: number; sessionId: string; status: string; reason: string }
  | { kind: "evidence"; at: number; sessionId: string; record: EvidenceRecord; hash: string; proof: unknown }
  | {
      kind: "proposal";
      at: number;
      id: string;
      txCbor: string;
      by: string;
      witness: string;
      toMerchant: boolean;
      evidenceLine: string;
    }
  | { kind: "cosign"; at: number; proposalId: string; by: string; witness: string }
  | { kind: "submitted"; at: number; proposalId: string; txHash: string }
  | { kind: "submit-failed"; at: number; proposalId: string; error: string };

const PREFIX = "qrpay-disputes/";
const useBlob = !!process.env.BLOB_READ_WRITE_TOKEN;
const DIR = join(process.cwd(), ".disputes");

function recordKey(): Buffer {
  const hex = process.env.DISPUTE_RECORD_KEY?.trim();
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex))
    throw new DisputeError(
      503,
      "DISPUTE_RECORD_KEY (32 bytes, hex) must be set: dispute evidence names the shop and is sealed at rest",
    );
  return Buffer.from(hex, "hex");
}

/** AES-256-GCM, with the record's path as associated data so a sealed
 *  record cannot be moved to stand in for another. */
function seal(path: string, value: unknown): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", recordKey(), iv);
  c.setAAD(Buffer.from(path));
  const body = Buffer.concat([c.update(JSON.stringify(value), "utf8"), c.final()]);
  return `v1.${Buffer.concat([iv, c.getAuthTag(), body]).toString("base64url")}`;
}

function unseal(path: string, text: string): unknown {
  if (!text.startsWith("v1.")) throw new Error("not a sealed record");
  const raw = Buffer.from(text.slice(3), "base64url");
  const d = createDecipheriv("aes-256-gcm", recordKey(), raw.subarray(0, 12));
  d.setAAD(Buffer.from(path));
  d.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8"));
}

async function writeOnce(path: string, value: unknown): Promise<"written" | "exists"> {
  if (!useBlob) {
    const file = join(DIR, path);
    if (existsSync(file)) return "exists";
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
    return "written";
  }
  try {
    await put(PREFIX + path, seal(path, value), {
      access: "public",
      addRandomSuffix: false,
      allowOverwrite: false,
      contentType: "text/plain",
    });
    return "written";
  } catch (e) {
    if (/already exists/i.test(String(e))) return "exists";
    throw e;
  }
}

async function readAll<T>(folder: string): Promise<T[]> {
  if (!useBlob) {
    const dir = join(DIR, folder);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .sort()
      .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as T);
  }
  const { blobs } = await list({ prefix: `${PREFIX}${folder}/` });
  blobs.sort((a, b) => a.pathname.localeCompare(b.pathname));
  const out: T[] = [];
  for (const b of blobs) {
    const r = await fetch(b.url, { cache: "no-store" });
    if (!r.ok) continue;
    out.push(unseal(b.pathname.slice(PREFIX.length), await r.text()) as T);
  }
  return out;
}

async function append(orderId: string, ev: DisputeEvent): Promise<void> {
  const name = `${orderId}/${String(ev.at).padStart(15, "0")}-${randomBytes(4).toString("hex")}-${ev.kind}.json`;
  await writeOnce(name, ev);
}

export const readEvents = (orderId: string) => readAll<DisputeEvent>(orderId);

async function readOnce<T>(path: string): Promise<T | null> {
  if (!useBlob) {
    const file = join(DIR, path);
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : null;
  }
  const { blobs } = await list({ prefix: PREFIX + path });
  const hit = blobs.find((b) => b.pathname === PREFIX + path);
  const r = hit ? await fetch(hit.url, { cache: "no-store" }) : null;
  return r?.ok ? (unseal(path, await r.text()) as T) : null;
}

const sessionPath = (sessionId: string) =>
  `_sessions/${createHash("sha256").update(sessionId).digest("hex")}.json`;

/**
 * Claim a bank reference for one order, first come first served.
 *
 * Written once and never overwritten, so the first order to prove a
 * payment keeps it: a second order presenting the same UPI reference —
 * through a fresh Reclaim proof with a fresh identifier — finds it taken.
 */
async function claimReference(reference: string, orderId: string): Promise<string> {
  const path = `_refs/${createHash("sha256").update(reference).digest("hex")}.json`;
  if ((await writeOnce(path, { orderId })) === "written") return orderId;
  return (await readOnce<{ orderId: string }>(path))?.orderId ?? "unknown";
}

/* ------------------------------------------------------------------ */
/* Who is asking                                                      */
/* ------------------------------------------------------------------ */

/** A CIP-30 `signData` over `anyqr:<purpose>:<orderId>:<ms>`, hex. */
export interface WalletAuth {
  address: string;
  payload: string;
  signature: string;
  key: string;
}

const AUTH_WINDOW_MS = 10 * 60_000;

/**
 * The payment key hash that signed this request, or a 401.
 *
 * The signed text names the purpose, the order and the time, so a
 * signature for one thing cannot be replayed as another, and goes stale.
 */
export function verifyAuth(auth: WalletAuth | undefined, purpose: string, orderId: string): string {
  if (!auth?.address || !auth.payload || !auth.signature || !auth.key)
    throw new DisputeError(401, "sign the request with your wallet");
  const text = Buffer.from(auth.payload, "hex").toString("utf8");
  const m = /^anyqr:([a-z-]+):([0-9a-f]+):(\d{13})$/.exec(text);
  if (!m || m[1] !== purpose || m[2] !== orderId)
    throw new DisputeError(401, "that signature is for something else");
  if (Math.abs(Date.now() - Number(m[3])) > AUTH_WINDOW_MS)
    throw new DisputeError(401, "that signature has expired; sign again");
  let addr: CML.Address;
  try {
    addr = /^[0-9a-f]+$/i.test(auth.address)
      ? CML.Address.from_hex(auth.address)
      : CML.Address.from_bech32(auth.address);
  } catch {
    throw new DisputeError(401, "unreadable wallet address");
  }
  const pkh = addr.payment_cred()?.as_pub_key()?.to_hex();
  if (!pkh) throw new DisputeError(401, "sign with a key address");
  if (!verifyData(addr.to_hex(), pkh, auth.payload, { signature: auth.signature, key: auth.key }))
    throw new DisputeError(401, "the wallet signature does not verify");
  return pkh;
}

/* ------------------------------------------------------------------ */
/* The order                                                          */
/* ------------------------------------------------------------------ */

export async function findOrder(orderId: string): Promise<ChainOrder> {
  if (!/^[0-9a-f]{2,64}$/.test(orderId)) throw new DisputeError(400, "orderId must be hex");
  const o = (await readOrderBook()).find((x) => x.orderId === orderId);
  if (!o) throw new DisputeError(404, "no such order");
  return o;
}

function requireDisputed(o: ChainOrder) {
  if (o.status !== "Disputed") throw new DisputeError(409, "this order is not disputed");
}

/* ------------------------------------------------------------------ */
/* The merchant's proof                                               */
/* ------------------------------------------------------------------ */

function reclaim() {
  const orgSecret = process.env.RECLAIM_ORG_SECRET?.trim();
  if (!orgSecret) {
    // The setting's name is for whoever runs the server, not the merchant
    // reading the message.
    console.error("[disputes] RECLAIM_ORG_SECRET is not set; bank proofs are off");
    throw new DisputeError(503, "Bank proofs aren't switched on yet. The resolvers will decide without one.");
  }
  return ReclaimVerification.create({ orgSecret });
}

/** Banks a merchant can prove a payment from today. */
export const provableBanks = () =>
  BANKS.filter((b) => b.providerId && alertProviderById(b.providerId)).map((b) => ({
    id: b.id,
    name: b.name,
  }));

/** A session older than this is treated as abandoned and a new one made. */
const SESSION_REUSE_MS = 20 * 60_000;

/**
 * Start a payment proof for a disputed order.
 *
 * `disclosure` is the shared secret of the order's encrypted payment
 * address (see `discloseForCiphertext`). It opens that one ciphertext to
 * the shop's VPA — the thing a proof is checked against — and Poly1305
 * refuses any value that would open it to some other shop.
 */
export async function startProof(input: {
  orderId: string;
  bank: string;
  disclosure: string;
  auth: WalletAuth;
}): Promise<{ sessionId: string; verificationUrl: string }> {
  const order = await findOrder(input.orderId);
  requireDisputed(order);
  const pkh = verifyAuth(input.auth, "prove", order.orderId);
  if (!order.merchant || pkh !== order.merchant.toLowerCase())
    throw new DisputeError(403, "only the order's merchant can prove its payment");

  // The proof reads an Indian bank's UPI alert and compares it to a VPA.
  // An order paid in another currency has neither, and its "address" is
  // the shop's whole QR code, so a session would be billed for nothing.
  if (order.fiatCurrency !== "INR")
    throw new DisputeError(400, "bank-alert proofs cover Indian UPI payments only");

  const bank = BANKS.find((b) => b.id === input.bank);
  const provider = bank?.providerId ? alertProviderById(bank.providerId) : undefined;
  if (!bank || !provider)
    throw new DisputeError(400, `payments from ${bank?.name ?? input.bank} cannot be proven yet`);

  let payeeVpa: string;
  try {
    payeeVpa = openWithDisclosure(order.encryptedPaymentAddr, input.disclosure).trim();
  } catch {
    throw new DisputeError(400, "that disclosure does not open this order's payment address");
  }

  const events = await readEvents(order.orderId);
  if (!events.some((e) => e.kind === "disclosure"))
    await append(order.orderId, { kind: "disclosure", at: Date.now(), payeeVpa });

  // One live session at a time: reopening the same link rather than
  // minting new ones, which Reclaim bills for.
  const ended = new Set(events.filter((e) => e.kind === "session-ended").map((e) => e.sessionId));
  const proven = new Set(events.filter((e) => e.kind === "evidence").map((e) => e.sessionId));
  const live = [...events]
    .reverse()
    .find(
      (e): e is Extract<DisputeEvent, { kind: "session" }> =>
        e.kind === "session" &&
        !ended.has(e.sessionId) &&
        !proven.has(e.sessionId) &&
        Date.now() - e.at < SESSION_REUSE_MS,
    );
  if (live) return { sessionId: live.sessionId, verificationUrl: live.verificationUrl };

  const session = await reclaim().sessions.create({
    // Pinned to the version whose matchers alert-providers.ts carries, so
    // a proof made under any other recipe fails verification.
    providers: [{ providerId: provider.providerId, version: provider.version }],
    context: { orderId: order.orderId },
  });
  const verificationUrl = (session as unknown as { verificationUrl: string }).verificationUrl;
  // Builder's callback names only the session; this is how it finds the order.
  await writeOnce(sessionPath(session.id), { orderId: order.orderId });
  await append(order.orderId, {
    kind: "session",
    at: Date.now(),
    sessionId: session.id,
    providerId: provider.providerId,
    verificationUrl,
  });
  return { sessionId: session.id, verificationUrl };
}

/** Everything resolvers rule on. Its SHA-256 rides on chain in the Resolve. */
export interface EvidenceRecord {
  v: 1;
  orderId: string;
  sessionId: string;
  providerId: string;
  providerVersion: string | null;
  proofIdentifier: string | null;
  alert: ParsedAlert;
  expectation: {
    payeeVpa: string;
    payeeName: string | null;
    fiatAmount: string;
    notBefore: number;
    notAfter: number;
  };
  match: { ok: boolean; reasons: string[]; strength: "decisive" | "supporting" };
  verifiedAt: number;
}

/** JSON with sorted keys, so the hash does not depend on property order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}

export const evidenceHash = (r: EvidenceRecord) =>
  createHash("sha256").update(canonical(r)).digest("hex");

type ProofOutcome = {
  providerId?: string;
  resolvedVersion?: string;
  proofValid: boolean;
  reason?: string;
  proof?: { identifier?: string };
  data?: { extractedParameters?: Record<string, string> };
};

/** Check a verified Reclaim result against the order, and keep it. */
async function recordResult(order: ChainOrder, sessionId: string, proofs: ProofOutcome[]) {
  const events = await readEvents(order.orderId);
  if (events.some((e) => e.kind === "evidence" && e.sessionId === sessionId)) return;
  const disclosure = events.find(
    (e): e is Extract<DisputeEvent, { kind: "disclosure" }> => e.kind === "disclosure",
  );
  if (!disclosure) throw new DisputeError(409, "no payment address was disclosed for this order");

  const proof = proofs.find((p) => p.proofValid && p.providerId && alertProviderById(p.providerId));
  if (!proof) {
    const reason = proofs.find((p) => !p.proofValid)?.reason ?? "the result held no bank alert proof";
    await append(order.orderId, { kind: "session-ended", at: Date.now(), sessionId, status: "invalid", reason });
    return;
  }

  const alert = alertFromProof(proof.providerId!, proof.data?.extractedParameters ?? {});
  const meta = await registry.get(order.orderId).catch(() => null);
  const expectation = {
    orderId: order.orderId,
    payeeVpa: disclosure.payeeVpa,
    payeeName: meta?.payeeName ?? undefined,
    fiatAmount: BigInt(order.fiatAmount),
    notBefore: order.placedAt ?? 0,
    notAfter: order.resolveDeadline || Date.now(),
  };

  let match: EvidenceRecord["match"];
  if (!alert.ok) match = { ok: false, reasons: [alert.reason], strength: "supporting" };
  else {
    const owner = await claimReference(alert.reference, order.orderId);
    const checked = checkPaymentFields(
      { amount: alert.amount, reference: alert.reference, payee: alert.payee, paidAt: String(alert.paidAt) },
      expectation,
      {
        proofId: proof.proof?.identifier ?? null,
        usedProofIds: new Set(),
        usedReferences: owner === order.orderId ? new Set() : new Set([alert.reference]),
        source: { payeeKind: alert.payeeKind, precision: alert.precision, strength: alert.strength },
      },
    );
    match = { ok: checked.ok, reasons: checked.reasons, strength: checked.strength };
  }

  const record: EvidenceRecord = {
    v: 1,
    orderId: order.orderId,
    sessionId,
    providerId: proof.providerId!,
    providerVersion: proof.resolvedVersion ?? null,
    proofIdentifier: proof.proof?.identifier ?? null,
    alert,
    expectation: {
      payeeVpa: expectation.payeeVpa,
      payeeName: expectation.payeeName ?? null,
      fiatAmount: expectation.fiatAmount.toString(),
      notBefore: expectation.notBefore,
      notAfter: expectation.notAfter,
    },
    match,
    verifiedAt: Date.now(),
  };
  await append(order.orderId, {
    kind: "evidence",
    at: Date.now(),
    sessionId,
    record,
    hash: evidenceHash(record),
    proof: proof.proof ?? null,
  });
}

/** Verify one result delivery for a session this server started. */
async function acceptResult(order: ChainOrder, sessionId: string, body: unknown) {
  try {
    const delivered = await reclaim().results.receive(body as Parameters<
      ReturnType<typeof reclaim>["results"]["receive"]
    >[0], { reclaimSessionId: sessionId });
    if (delivered.kind !== "result") return;
    await recordResult(order, sessionId, (delivered.result.proofs ?? []) as ProofOutcome[]);
  } catch (e) {
    if (e instanceof ResultVerificationError && !e.retryable) {
      await append(order.orderId, {
        kind: "session-ended",
        at: Date.now(),
        sessionId,
        status: "invalid",
        reason: e.reason,
      });
      return;
    }
    throw e;
  }
}

/** Which order a session belongs to, from our own records. */
async function orderOfSession(sessionId: string, expectOrderId?: string): Promise<ChainOrder> {
  const owner = (await readOnce<{ orderId: string }>(sessionPath(sessionId)))?.orderId;
  if (!owner || (expectOrderId && owner !== expectOrderId))
    throw new DisputeError(404, "this session was not started here");
  return findOrder(owner);
}

/**
 * Builder's callback. Verified with the session id we stored, never the
 * one the body claims; a delivery for a session we did not start is
 * refused.
 */
export async function receiveCallback(body: { sessionId?: string; event?: string }) {
  const sessionId = body.sessionId;
  if (!sessionId) throw new DisputeError(400, "no sessionId");
  const order = await orderOfSession(sessionId);
  await acceptResult(order, sessionId, body);
}

const TERMINAL_FAILURES = new Set(["rejected", "error", "cancelled", "expired"]);

/**
 * Bring a session's state up to date and return it.
 *
 * Polled by the merchant's page. It does not rely on the callback having
 * arrived: a finished session's result is fetched and verified here when
 * no evidence is on record yet, so a missed or slow webhook only delays a
 * proof, never loses it.
 */
export async function refreshSession(orderId: string, sessionId: string) {
  const order = await orderOfSession(sessionId, orderId);
  const events = await readEvents(orderId);
  const done =
    events.some((e) => e.kind === "evidence" && e.sessionId === sessionId) ||
    events.some((e) => e.kind === "session-ended" && e.sessionId === sessionId);
  if (!done) {
    const r = reclaim();
    const s = (await r.sessions.get(sessionId)) as unknown as { status: string; outcome?: string };
    if (s.status === "success") {
      // One entry per callback subscription; any that still holds the
      // signed result will do, since it is verified the same way.
      const { data } = await r.api("GetVerificationResult", { params: { sessionId } });
      const payload = data.items.find((i) => i.payload)?.payload;
      if (payload) await acceptResult(order, sessionId, payload);
    } else if (TERMINAL_FAILURES.has(s.status)) {
      await append(orderId, {
        kind: "session-ended",
        at: Date.now(),
        sessionId,
        status: s.status,
        reason: s.outcome ?? s.status,
      });
    }
  }
  return summarise(order, await readEvents(orderId));
}

/* ------------------------------------------------------------------ */
/* The ruling                                                         */
/* ------------------------------------------------------------------ */

function latestEvidence(events: DisputeEvent[]) {
  return [...events]
    .reverse()
    .find((e): e is Extract<DisputeEvent, { kind: "evidence" }> => e.kind === "evidence");
}

function latestProposal(events: DisputeEvent[]) {
  return [...events]
    .reverse()
    .find((e): e is Extract<DisputeEvent, { kind: "proposal" }> => e.kind === "proposal");
}

/** Check a proposed Resolve against the order it claims to settle. */
function checkResolveTx(order: ChainOrder, events: DisputeEvent[], txCbor: string) {
  // The order's own coin: a USDCx order is settled in USDCx.
  const seen = inspectResolve(txCbor, order, order.stablecoin);
  if (!seen.spendsOrder) throw new DisputeError(400, "that transaction does not spend this order");
  const problem = signerSetProblem(seen.requiredSigners, order.resolvers, order.resolverThreshold);
  if (problem) throw new DisputeError(400, problem);
  const amount = BigInt(order.usdcAmount);
  const toMerchant = !!order.merchant && (seen.paidTo[order.merchant] ?? 0n) >= amount;
  const toBuyer = (seen.paidTo[order.user] ?? 0n) >= amount;
  if (toMerchant === toBuyer)
    throw new DisputeError(400, "a Resolve pays the full amount to exactly one of the buyer or the merchant");
  const evidence = latestEvidence(events);
  const expected = evidence?.hash ?? "no-evidence";
  if (seen.evidenceLine !== expected)
    throw new DisputeError(
      400,
      evidence
        ? "the ruling must commit to the evidence on record; rebuild it"
        : "with no evidence on record the ruling must say no-evidence",
    );
  return { toMerchant, required: seen.requiredSigners, evidenceLine: expected };
}

/** Signatures in `witness` that count: valid, and from a required signer. */
function countedSigners(txCbor: string, witness: string, required: string[]) {
  return witnessSigners(txCbor, witness)
    .filter((s) => s.valid && required.includes(s.pkh))
    .map((s) => s.pkh);
}

/** A resolver proposes a ruling, signed by themselves. */
export async function propose(input: { orderId: string; txCbor: string; witness: string }) {
  const order = await findOrder(input.orderId);
  requireDisputed(order);
  const events = await readEvents(order.orderId);
  if (events.some((e) => e.kind === "submitted"))
    throw new DisputeError(409, "this dispute has already been ruled on");
  const { toMerchant, required, evidenceLine } = checkResolveTx(order, events, input.txCbor);
  const by = countedSigners(input.txCbor, input.witness, required);
  if (by.length === 0)
    throw new DisputeError(403, "the proposal must carry a valid signature from one of its resolvers");
  await append(order.orderId, {
    kind: "proposal",
    at: Date.now(),
    id: txBodyHash(input.txCbor),
    txCbor: input.txCbor,
    by: by[0],
    witness: input.witness,
    toMerchant,
    evidenceLine,
  });
  return summarise(order, await readEvents(order.orderId));
}

/**
 * A resolver adds their signature. When none is missing, the server joins
 * the witnesses and submits — it adds no signature of its own, and the
 * chain checks every one it was given.
 */
export async function cosign(input: { orderId: string; proposalId: string; witness: string }) {
  const order = await findOrder(input.orderId);
  requireDisputed(order);
  const events = await readEvents(order.orderId);
  const proposal = latestProposal(events);
  if (!proposal || proposal.id !== input.proposalId)
    throw new DisputeError(409, "that proposal has been replaced; review the current one");
  const { required } = checkResolveTx(order, events, proposal.txCbor);
  const by = countedSigners(proposal.txCbor, input.witness, required);
  if (by.length === 0) throw new DisputeError(403, "that is not a valid signature from one of this ruling's resolvers");

  await append(order.orderId, { kind: "cosign", at: Date.now(), proposalId: proposal.id, by: by[0], witness: input.witness });
  await submitIfSigned(order.orderId, proposal);
  return summarise(order, await readEvents(order.orderId));
}

/**
 * Submit a ruling every required resolver has signed.
 *
 * The signatures are recorded before this runs, so a submit that fails —
 * the node refusing it, a provider outage, a dropped connection — used to
 * leave a ruling with nobody missing and no way forward: "Waiting on:
 * nobody", and no button. A failure is now recorded with the node's reason,
 * and `resubmit` tries again.
 */
async function submitIfSigned(
  orderId: string,
  proposal: Extract<DisputeEvent, { kind: "proposal" }>,
): Promise<void> {
  const witnesses = witnessesFor(await readEvents(orderId), proposal);
  if (missingSigners(proposal.txCbor, witnesses).length > 0) return;
  const client = await readOnly();
  const provider = client.cfg.lucid.config().provider;
  if (!provider) throw new DisputeError(503, "no chain provider configured");
  try {
    const txHash = await provider.submitTx(withWitnesses(proposal.txCbor, witnesses));
    await append(orderId, { kind: "submitted", at: Date.now(), proposalId: proposal.id, txHash });
  } catch (e) {
    const error = String(e instanceof Error ? e.message : e).slice(0, 600);
    await append(orderId, { kind: "submit-failed", at: Date.now(), proposalId: proposal.id, error });
  }
}

/**
 * Try a fully signed ruling again. Anyone may ask: the transaction already
 * carries every signature it needs, so submitting it grants nothing.
 */
export async function resubmit(input: { orderId: string; proposalId: string }) {
  const order = await findOrder(input.orderId);
  requireDisputed(order);
  const events = await readEvents(order.orderId);
  const proposal = latestProposal(events);
  if (!proposal || proposal.id !== input.proposalId)
    throw new DisputeError(409, "that proposal has been replaced; review the current one");
  if (events.some((e) => e.kind === "submitted" && e.proposalId === proposal.id))
    return summarise(order, events);
  if (missingSigners(proposal.txCbor, witnessesFor(events, proposal)).length > 0)
    throw new DisputeError(409, "this ruling still needs signatures");
  await submitIfSigned(order.orderId, proposal);
  return summarise(order, await readEvents(order.orderId));
}

function witnessesFor(events: DisputeEvent[], proposal: Extract<DisputeEvent, { kind: "proposal" }>): string[] {
  return [
    proposal.witness,
    ...events
      .filter((e): e is Extract<DisputeEvent, { kind: "cosign" }> => e.kind === "cosign" && e.proposalId === proposal.id)
      .map((e) => e.witness),
  ];
}

/* ------------------------------------------------------------------ */
/* What each audience sees                                            */
/* ------------------------------------------------------------------ */

/**
 * The public state of a dispute: no shop, no alert text — only whether a
 * proof exists, whether it matched, and where the ruling stands.
 */
export function summarise(order: ChainOrder, events: DisputeEvent[]) {
  const sessions = events.filter((e): e is Extract<DisputeEvent, { kind: "session" }> => e.kind === "session");
  const lastSession = sessions.at(-1);
  const ended = lastSession
    ? events.find(
        (e): e is Extract<DisputeEvent, { kind: "session-ended" }> =>
          e.kind === "session-ended" && e.sessionId === lastSession.sessionId,
      )
    : undefined;
  const evidence = latestEvidence(events);
  const proposal = latestProposal(events);
  const submitted = proposal
    ? events.find(
        (e): e is Extract<DisputeEvent, { kind: "submitted" }> =>
          e.kind === "submitted" && e.proposalId === proposal.id,
      )
    : undefined;
  const witnesses = proposal ? witnessesFor(events, proposal) : [];
  const missing = proposal ? missingSigners(proposal.txCbor, witnesses) : [];
  const failed = proposal
    ? events
        .filter((e): e is Extract<DisputeEvent, { kind: "submit-failed" }> => e.kind === "submit-failed" && e.proposalId === proposal.id)
        .at(-1)
    : undefined;

  return {
    orderId: order.orderId,
    status: order.status,
    resolveDeadline: order.resolveDeadline,
    resolvers: order.resolvers,
    threshold: order.resolverThreshold,
    banks: provableBanks(),
    proof: evidence
      ? {
          state: "verified" as const,
          matches: evidence.record.match.ok,
          strength: evidence.record.match.strength,
          hash: evidence.hash,
          at: evidence.at,
        }
      : ended && lastSession && ended.sessionId === lastSession.sessionId
        ? { state: "failed" as const, reason: ended.reason, at: ended.at }
        : lastSession
          ? { state: "pending" as const, sessionId: lastSession.sessionId, verificationUrl: lastSession.verificationUrl, at: lastSession.at }
          : { state: "none" as const },
    proposal: proposal
      ? {
          id: proposal.id,
          txCbor: proposal.txCbor,
          toMerchant: proposal.toMerchant,
          by: proposal.by,
          evidenceLine: proposal.evidenceLine,
          missing,
          submittedTxHash: submitted?.txHash ?? null,
          submitError: !submitted && failed ? { error: failed.error, at: failed.at } : null,
        }
      : null,
  };
}

export type DisputeState = ReturnType<typeof summarise>;

/**
 * The full evidence, for the people the dispute is about: the buyer, the
 * merchant, and the order's resolvers.
 */
export async function evidenceFor(orderId: string, auth: WalletAuth) {
  const order = await findOrder(orderId);
  const pkh = verifyAuth(auth, "evidence", order.orderId);
  const allowed = new Set([order.user, order.merchant ?? "", ...order.resolvers].map((k) => k.toLowerCase()));
  if (!allowed.has(pkh)) throw new DisputeError(403, "only the buyer, the merchant and the order's resolvers can read its evidence");
  const events = await readEvents(order.orderId);
  const evidence = latestEvidence(events);
  return {
    record: evidence?.record ?? null,
    hash: evidence?.hash ?? null,
    disclosedPayee: events.find((e): e is Extract<DisputeEvent, { kind: "disclosure" }> => e.kind === "disclosure")?.payeeVpa ?? null,
  };
}

/** Turn a thrown error into a response body and status. */
export function errorResponse(e: unknown): { status: number; body: { error: string } } {
  if (e instanceof DisputeError) return { status: e.status, body: { error: e.message } };
  const msg = String(e instanceof Error ? e.message : e).slice(0, 300);
  return { status: 500, body: { error: msg } };
}
