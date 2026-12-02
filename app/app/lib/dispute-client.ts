"use client";
import type { DisputeState, EvidenceRecord, WalletAuth } from "./disputes";
import type { WireOrder } from "./wire";
import { buildClient, unsignedCborOf } from "./client-sdk";
import type { Cip30Api } from "./wallet";

export type { DisputeState, EvidenceRecord };

const toHex = (s: string) =>
  Array.from(new TextEncoder().encode(s))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

/**
 * Sign a request with the wallet, so the server knows who is asking.
 *
 * The text names the purpose, the order and the time, so the signature
 * cannot be replayed for anything else and goes stale in minutes. Nothing
 * is spent: CIP-30 `signData` signs a message, not a transaction.
 */
export async function signRequest(
  api: Cip30Api,
  address: string,
  purpose: "prove" | "evidence",
  orderId: string,
): Promise<WalletAuth> {
  const payload = toHex(`anyqr:${purpose}:${orderId}:${Date.now()}`);
  const { signature, key } = await api.signData(address, payload);
  return { address, payload, signature, key };
}

async function call<T>(url: string, body?: unknown): Promise<T> {
  const r = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    cache: "no-store",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await r.json().catch(() => ({}))) as { error?: string };
  if (!r.ok) throw new Error(json.error ?? `request failed (${r.status})`);
  return json as T;
}

export const disputeState = (orderId: string) =>
  call<DisputeState>(`/api/disputes/state?orderId=${orderId}`);

export const pollSession = (orderId: string, sessionId: string) =>
  call<DisputeState>(`/api/disputes/session?orderId=${orderId}&sessionId=${sessionId}`);

export const readEvidence = (orderId: string, auth: WalletAuth) =>
  call<{ record: EvidenceRecord | null; hash: string | null; disclosedPayee: string | null }>(
    "/api/disputes/evidence",
    { orderId, auth },
  );

/**
 * The merchant starts a payment proof.
 *
 * The disclosure opens this one order's encrypted payment address to the
 * server — the shop's VPA, which the proof is checked against — and no
 * other: it is the shared secret of this ciphertext, not the merchant's
 * key.
 */
export async function startProof(
  api: Cip30Api,
  address: string,
  order: WireOrder,
  bank: string,
  eciesSecretHex: string,
): Promise<{ sessionId: string; verificationUrl: string }> {
  const { discloseForCiphertext } = await import("@qrpay/sdk");
  const disclosure = discloseForCiphertext(order.encryptedPaymentAddr, eciesSecretHex);
  const auth = await signRequest(api, address, "prove", order.orderId);
  return call("/api/disputes/prove", { orderId: order.orderId, bank, disclosure, auth });
}

/**
 * A resolver proposes a ruling: build the Resolve naming every resolver who
 * will sign, sign it partially, and hand it to the others.
 *
 * Partial signing (`signTx(cbor, true)`) returns this wallet's witnesses
 * without requiring the rest, which is what lets the transaction travel.
 */
export async function proposeRuling(
  api: Cip30Api,
  order: WireOrder & { merchantAddress: string | null; userAddress: string | null },
  toMerchant: boolean,
  signers: string[],
  evidenceHash: string | null,
): Promise<DisputeState> {
  const targetAddress = toMerchant ? order.merchantAddress : order.userAddress;
  if (!targetAddress)
    throw new Error(`Can't find the ${toMerchant ? "merchant" : "buyer"}'s payout address yet.`);
  const { resolveDispute } = await import("@qrpay/sdk");
  const client = await buildClient(api, 8);
  const prepared = await resolveDispute(client).prepare({
    orderId: order.orderId,
    toMerchant,
    targetAddress,
    signers,
    evidenceHash: evidenceHash ?? undefined,
  });
  if (prepared.isErr()) throw new Error(String(prepared.error.message).slice(0, 400));
  const txCbor = await unsignedCborOf(client, prepared.value);
  const witness = await api.signTx(txCbor, true);
  return call("/api/disputes/propose", { orderId: order.orderId, txCbor, witness });
}

/** A resolver co-signs the current proposal. The last signature submits it. */
export async function cosignRuling(
  api: Cip30Api,
  orderId: string,
  proposal: { id: string; txCbor: string },
): Promise<DisputeState> {
  const witness = await api.signTx(proposal.txCbor, true);
  return call("/api/disputes/cosign", { orderId, proposalId: proposal.id, witness });
}

/** Submit a fully signed ruling again, after the chain refused it once. */
export async function resubmitRuling(orderId: string, proposalId: string): Promise<DisputeState> {
  return call("/api/disputes/submit", { orderId, proposalId });
}
