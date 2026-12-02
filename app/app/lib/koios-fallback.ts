import "server-only";
import { CML, validatorToAddress } from "@lucid-evolution/lucid";
import { koiosUrl } from "@qrpay/sdk";
import { identityScript, network } from "./server";

/**
 * The server's chain reads, answered by Koios when Demeter cannot.
 *
 * Lucid's calls already fall back (sdk chainProvider), but the scans in
 * lib/chain.ts read Blockfrost's REST API directly: order history, quotes,
 * identity anchors, the adoption count. With Demeter's quota spent they
 * came back empty, and a buyer's history read "No payments yet".
 *
 * Each Blockfrost path those scans use is answered here in Blockfrost's
 * own shape, so nothing above changes. Koios has no "transactions carrying
 * this metadata label" query; it is rebuilt from the identity thread's
 * address, where the app has made every anchor, quote and reputation stamp
 * since 1 Dec 2026. Older anchors and any made outside the thread (the
 * scripts) are not seen while Demeter is down; the label scan stops only
 * at a page it already knows in full, so the next scan Demeter answers
 * adds them. KOIOS_TOKEN, when set, lifts the public rate limit.
 */

interface KoiosUtxo {
  payment_addr: { bech32: string };
  value: string;
  inline_datum: { bytes: string | null; value?: unknown } | null;
  asset_list: Array<{ policy_id: string; asset_name: string | null; quantity: string }> | null;
}
interface KoiosTx {
  tx_hash: string;
  block_height: number;
  tx_timestamp: number;
  epoch_no: number;
  fee: string;
  inputs: KoiosUtxo[];
  outputs: KoiosUtxo[];
  reference_inputs: KoiosUtxo[] | null;
  metadata: Record<string, unknown> | null;
}

const RETRYABLE = [429, 500, 502, 503, 504];

async function koios<T>(path: string, body?: unknown): Promise<T | null> {
  const headers: Record<string, string> = { accept: "application/json", "content-type": "application/json" };
  const token = process.env.KOIOS_TOKEN?.trim();
  if (token) headers.authorization = `Bearer ${token}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(`${koiosUrl(network())}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
    }).catch(() => null);
    if (r?.ok) return (await r.json()) as T;
    if (r && !RETRYABLE.includes(r.status)) return null;
    await new Promise((ok) => setTimeout(ok, 500 * 2 ** attempt));
  }
  return null;
}

/* One tx_info call per batch of up to 50 hashes, whoever asks. */
const TX_CACHE_MAX = 20_000;
const txCache = new Map<string, KoiosTx>();
let pending = new Map<string, Array<(t: KoiosTx | null) => void>>();
let timer: ReturnType<typeof setTimeout> | null = null;

function txInfo(hash: string): Promise<KoiosTx | null> {
  const hit = txCache.get(hash);
  if (hit) return Promise.resolve(hit);
  return new Promise((resolve) => {
    const waiting = pending.get(hash) ?? [];
    waiting.push(resolve);
    pending.set(hash, waiting);
    timer ??= setTimeout(() => void flush(), 25);
  });
}

async function flush() {
  timer = null;
  const batch = pending;
  pending = new Map();
  const hashes = [...batch.keys()];
  for (let i = 0; i < hashes.length; i += 50) {
    const chunk = hashes.slice(i, i + 50);
    const rows = await koios<KoiosTx[]>("/tx_info", {
      _tx_hashes: chunk,
      _inputs: true,
      _metadata: true,
      _assets: true,
      _withdrawals: false,
      _certs: false,
      // Inline datums come with the script details: without them a settled
      // order's amounts, read from its place transaction, came back as 0.
      _scripts: true,
      _bytecode: false,
    });
    const byHash = new Map((rows ?? []).map((t) => [t.tx_hash, t]));
    for (const h of chunk) {
      const t = byHash.get(h) ?? null;
      if (t) {
        if (txCache.size >= TX_CACHE_MAX) txCache.delete(txCache.keys().next().value!);
        txCache.set(h, t);
      }
      for (const resolve of batch.get(h)!) resolve(t);
    }
  }
}

/* Address histories change, so they are kept only briefly. */
const LIST_TTL_MS = 15_000;
const lists = new Map<string, { at: number; rows: Array<{ tx_hash: string; block_height: number }> }>();

async function addressHistory(address: string) {
  const hit = lists.get(address);
  if (hit && Date.now() - hit.at < LIST_TTL_MS) return hit.rows;
  const rows = await koios<Array<{ tx_hash: string; block_height: number }>>("/address_txs", { _addresses: [address] });
  if (!rows) return null;
  rows.sort((a, b) => b.block_height - a.block_height);
  lists.set(address, { at: Date.now(), rows });
  return rows;
}

async function labelHistory(label: string) {
  const key = `label:${label}`;
  const hit = lists.get(key);
  if (hit && Date.now() - hit.at < LIST_TTL_MS) return hit.rows;
  const all = await addressHistory(validatorToAddress(network(), identityScript));
  if (!all) return null;
  const txs = await Promise.all(all.map((r) => txInfo(r.tx_hash)));
  const rows = all.filter((_, i) => txs[i]?.metadata && label in txs[i]!.metadata!);
  lists.set(key, { at: Date.now(), rows });
  return rows;
}

/**
 * An inline datum as CBOR. Koios gives the decoded form (cardano-node's
 * detailed JSON schema) and leaves `bytes` empty; re-encoding it is enough
 * for anything that decodes the datum, which is all the order book does.
 */
function datumCbor(d: KoiosUtxo["inline_datum"]): string | null {
  if (!d) return null;
  if (d.bytes) return d.bytes;
  if (d.value === undefined || d.value === null) return null;
  try {
    return CML.encode_json_str_to_plutus_datum(
      JSON.stringify(d.value),
      CML.CardanoNodePlutusDatumSchema.DetailedSchema,
    ).to_cbor_hex();
  } catch (e) {
    console.warn("[koios] could not re-encode an inline datum:", String(e).slice(0, 160));
    return null;
  }
}

const utxoOf = (u: KoiosUtxo, reference = false) => ({
  address: u.payment_addr.bech32,
  ...(reference ? { reference: true } : {}),
  inline_datum: datumCbor(u.inline_datum),
  amount: [
    { unit: "lovelace", quantity: u.value },
    ...(u.asset_list ?? []).map((a) => ({ unit: a.policy_id + (a.asset_name ?? ""), quantity: a.quantity })),
  ],
});

/** A Blockfrost read, answered by Koios in Blockfrost's shape; null if unanswerable. */
export async function koiosRead<T>(path: string): Promise<T | null> {
  const url = new URL(path, "http://local");
  const p = url.pathname;
  const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
  const count = Math.max(1, Number(url.searchParams.get("count") ?? 100));
  const slice = <R>(rows: R[] | null) => (rows ? (rows.slice((page - 1) * count, page * count) as R[]) : null);
  let m: RegExpExecArray | null;

  if (p === "/epochs/latest") {
    const tip = await koios<Array<{ epoch_no: number }>>("/tip");
    return (tip?.[0] ? { epoch: tip[0].epoch_no } : null) as T | null;
  }
  if ((m = /^\/blocks\/(\d+)$/.exec(p))) {
    const b = await koios<Array<{ epoch_no: number }>>(`/blocks?block_height=eq.${m[1]}&select=epoch_no`);
    return (b?.[0] ? { epoch: b[0].epoch_no } : null) as T | null;
  }
  if ((m = /^\/txs\/([0-9a-f]{64})(\/utxos|\/metadata)?$/.exec(p))) {
    const t = await txInfo(m[1]);
    if (!t) return null;
    if (m[2] === "/metadata")
      return Object.entries(t.metadata ?? {}).map(([label, json_metadata]) => ({ label, json_metadata })) as T;
    if (m[2] === "/utxos")
      return {
        inputs: [...t.inputs.map((u) => utxoOf(u)), ...(t.reference_inputs ?? []).map((u) => utxoOf(u, true))],
        outputs: t.outputs.map((u) => utxoOf(u)),
      } as T;
    return { fees: t.fee, block_time: t.tx_timestamp, block_height: t.block_height } as T;
  }
  if ((m = /^\/addresses\/([^/]+)\/transactions$/.exec(p)))
    return slice(await addressHistory(decodeURIComponent(m[1]))) as T | null;
  if ((m = /^\/metadata\/txs\/labels\/(\d+)$/.exec(p))) return slice(await labelHistory(m[1])) as T | null;
  return null;
}
