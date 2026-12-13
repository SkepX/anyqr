import "server-only";
import { paymentCredentialOf, validatorToAddress } from "@lucid-evolution/lucid";
import {
  ANYQR_LABEL,
  CIP170_LABEL,
  MESSAGE_LABEL,
  checkAnchorConformance,
  checkAttestationConformance,
  isAnyqrMessage,
  orderIdOfMessage,
  parseIdentityMetadata,
  parseQuoteMetadata,
  parseReputationMetadata,
  stepOfMessage,
  type FlowStep,
  type PublishedQuote,
  type PublishedReputation,
} from "@qrpay/sdk";
import { blockfrostBase, identityScript, network } from "./server";
import { koiosRead } from "./koios-fallback";

/**
 * Reading the chain.
 *
 * Shared by the indexer and the order book, which need the same three
 * things: what transactions touched the escrow, what each one's metadata
 * says it was, and who paid for it. Both were going to grow their own copy
 * of this, and two copies of a paginated Blockfrost walk is two places for
 * the pagination to be subtly wrong.
 *
 * Blockfrost directly rather than through Lucid: this needs metadata, fees,
 * epochs and input addresses, none of which the wallet-shaped API exposes.
 */

const PAGE = 100;

export interface TaggedTx {
  txHash: string;
  /** Which step of the flow the tag says this is. */
  step: FlowStep | null;
  /** The order it belongs to, when it belongs to one. */
  orderId: string | null;
  epoch: number;
  blockTime: number;
  feeLovelace: string;
  /** Addresses that funded it — the script input is not one of them. */
  payers: string[];
  /** Whether it also carries a CIP-0170 identity envelope. */
  identity: boolean;
}

const headers = () => ({
  project_id: process.env.BLOCKFROST_PROJECT_ID ?? "",
});

/** After a 429 or an outage, how long to leave Demeter alone. */
const PRIMARY_REST_MS = 60_000;
let primaryRestingUntil = 0;

/** Whether Demeter is being left alone; the browser's proxy asks too. */
export const primaryResting = () => Date.now() < primaryRestingUntil;

export function restPrimary(path: string) {
  if (!primaryResting())
    console.warn(`[chain] primary unavailable on ${path.split("?")[0]}; reading from Koios for a minute`);
  primaryRestingUntil = Date.now() + PRIMARY_REST_MS;
}

export async function bf<T>(path: string): Promise<T | null> {
  // Demeter first. A 429 or gateway error is the provider asking for
  // patience: wait briefly and ask again. If it keeps saying so, or cannot
  // be reached, Koios answers (lib/koios-fallback) and Demeter is left
  // alone for a minute, rather than every read waiting out its retries.
  // A 404 is an answer and comes back at once.
  if (!primaryResting()) {
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(`${blockfrostBase()}${path}`, {
        headers: headers(),
        cache: "no-store",
      }).catch(() => null);
      if (r?.ok) return (await r.json()) as T;
      if (r && ![429, 500, 502, 503, 504].includes(r.status)) return null;
      if (attempt >= 2) break;
      const after = Number(r?.headers.get("retry-after"));
      await new Promise((ok) => setTimeout(ok, after > 0 ? Math.min(after, 5) * 1000 : 500 * 2 ** attempt));
    }
    restPrimary(path);
  }
  return koiosRead<T>(path);
}

/**
 * A read whose answer never changes once it exists: a confirmed
 * transaction's details, metadata and inputs, a block's epoch.
 *
 * Every scan used to fetch these afresh. The quote lookup made up to 100
 * metadata calls on each refresh and took 30–37 seconds, sometimes failing
 * outright; /stats took 94. A failure (null) is not kept, so a transaction
 * not yet indexed is asked about again next time.
 */
const IMMUTABLE_MAX = 20_000;
const immutable = new Map<string, unknown>();
async function bfImmutable<T>(path: string): Promise<T | null> {
  if (immutable.has(path)) return immutable.get(path) as T;
  const v = await bf<T>(path);
  if (v === null) return null;
  if (immutable.size >= IMMUTABLE_MAX) immutable.delete(immutable.keys().next().value!);
  immutable.set(path, v);
  return v;
}

/**
 * Transactions carrying anyqr's application label, newest first, across
 * pages.
 *
 * Blockfrost pages this list a hundred at a time, and every caller read
 * only the first page: past a hundred labelled transactions the identity
 * count would have stopped growing, and older quotes and anchors would have
 * vanished from view. Null when the first page cannot be read, so a caller
 * can tell "nothing there" from "could not look".
 */
async function labelTxs(
  max: number,
  known?: ReadonlySet<string>,
): Promise<Array<{ tx_hash: string }> | null> {
  const out: Array<{ tx_hash: string }> = [];
  for (let page = 1; out.length < max; page++) {
    const rows = await bf<Array<{ tx_hash: string }>>(
      `/metadata/txs/labels/${ANYQR_LABEL}?order=desc&count=100&page=${page}`,
    );
    if (!rows) return page === 1 ? null : out;
    out.push(...rows);
    if (rows.length < 100) break;
    if (known && rows.every((r) => known.has(r.tx_hash))) break;
  }
  return out.slice(0, max);
}

/** Transaction hashes at an address, newest first, across pages. */
export async function addressTxs(
  address: string,
  max: number,
  /** Stop at the first page made up entirely of these: older is known. */
  known?: ReadonlySet<string>,
): Promise<string[]> {
  const out: string[] = [];
  for (let page = 1; out.length < max; page++) {
    const rows = await bf<Array<{ tx_hash: string }>>(
      `/addresses/${address}/transactions?order=desc&count=${PAGE}&page=${page}`,
    );
    if (!rows || rows.length === 0) break;
    out.push(...rows.map((r) => r.tx_hash));
    if (rows.length < PAGE) break;
    if (known && rows.every((r) => known.has(r.tx_hash))) break;
  }
  return out.slice(0, max);
}

/** Label-keyed metadata for a transaction. */
export async function metadataOf(
  txHash: string,
): Promise<Record<string, unknown> | null> {
  const rows = await bfImmutable<Array<{ label: string; json_metadata: unknown }>>(
    `/txs/${txHash}/metadata`,
  );
  if (!rows) return null;
  const out: Record<string, unknown> = {};
  for (const row of rows) out[String(row.label)] = row.json_metadata;
  return out;
}

/**
 * Which addresses funded a transaction.
 *
 * A script input is the escrow being spent, not a payer, so it is filtered
 * out — otherwise every release would look as though the contract paid for
 * itself. Reference inputs are not payers either.
 */
export async function payersOf(
  txHash: string,
  scriptAddress: string,
): Promise<string[]> {
  const u = await bfImmutable<{
    inputs: Array<{ address: string; reference?: boolean }>;
  }>(`/txs/${txHash}/utxos`);
  if (!u) return [];
  return [
    ...new Set(
      u.inputs
        .filter((i) => !i.reference && i.address !== scriptAddress)
        .map((i) => i.address),
    ),
  ];
}

/**
 * The inline datum a transaction left at an address, as CBOR hex: for a
 * place transaction, the order as the buyer created it. Null when the
 * transaction left none there, or cannot be read yet.
 */
export async function datumLeftAt(txHash: string, address: string): Promise<string | null> {
  const u = await bfImmutable<{
    outputs: Array<{ address: string; inline_datum: string | null }>;
  }>(`/txs/${txHash}/utxos`);
  return u?.outputs.find((o) => o.address === address && o.inline_datum)?.inline_datum ?? null;
}

export const pkhOf = (addr: string): string | null => {
  try {
    return paymentCredentialOf(addr).hash;
  } catch {
    return null;
  }
};

/**
 * Every anyqr transaction at the escrow address, newest first.
 *
 * Untagged transactions are dropped. That is deliberate in both directions:
 * pre-tag history is not ours to claim, and neither is anyone else's spend
 * of the same script.
 */
/**
 * How many transactions to inspect at once.
 *
 * This loop used to be sequential, which made the order board take 46
 * SECONDS: up to 300 transactions, four Blockfrost calls each, one after
 * another. A merchant polling that every few seconds never sees a fresh
 * board, and twenty-five of them would not get one at all. Twelve is
 * chosen to be well inside Blockfrost's burst allowance while still
 * cutting the wall time by an order of magnitude.
 */
const SCAN_CONCURRENCY = 12;

/** Map over `items` with a bounded number of in-flight requests. */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

export async function taggedTxs(
  scriptAddress: string,
  max: number,
  opts: { withEpoch?: boolean } = {},
): Promise<TaggedTx[]> {
  return (await scanEscrowTxs(scriptAddress, max, opts)).rows;
}

/**
 * taggedTxs, for a caller that remembers what it has already read: `known`
 * transactions are neither listed past nor fetched again, and `examined`
 * says which of the rest were read to a conclusion (tagged or not), so the
 * caller can remember those too. One that could not be read yet is in
 * neither, and is tried again next time.
 */
export async function scanEscrowTxs(
  scriptAddress: string,
  max: number,
  opts: { withEpoch?: boolean; known?: ReadonlySet<string> } = {},
): Promise<{ rows: TaggedTx[]; examined: string[] }> {
  const listed = await addressTxs(scriptAddress, max, opts.known);
  const hashes = opts.known ? listed.filter((h) => !opts.known!.has(h)) : listed;
  const examined: string[] = [];

  const rows = await mapLimit(hashes, SCAN_CONCURRENCY, async (txHash) => {
    const [detail, meta] = await Promise.all([
      bfImmutable<{ fees: string; block_time: number; block_height: number }>(
        `/txs/${txHash}`,
      ),
      metadataOf(txHash),
    ]);
    if (!detail || !meta) return null;

    const msg = meta[String(MESSAGE_LABEL)];
    if (!isAnyqrMessage(msg)) {
      examined.push(txHash);
      return null;
    }

    // The epoch costs an extra round trip per transaction and only the
    // adoption indexer reports per-epoch totals. The order board does not,
    // so it does not pay for it.
    const [block, payers] = await Promise.all([
      opts.withEpoch
        ? bfImmutable<{ epoch: number }>(`/blocks/${detail.block_height}`)
        : Promise.resolve(null),
      payersOf(txHash, scriptAddress),
    ]);
    // A block the provider could not answer for is read again next scan.
    // Marked examined with epoch -1, it was cached that way for good and
    // left out of every per-epoch total (Preprod /stats, 3 Dec 2026).
    if (opts.withEpoch && !block) return null;
    examined.push(txHash);

    return {
      txHash,
      step: stepOfMessage(msg),
      orderId: orderIdOfMessage(msg),
      epoch: block?.epoch ?? -1,
      blockTime: detail.block_time,
      feeLovelace: detail.fees,
      payers,
      identity:
        !!meta?.[String(CIP170_LABEL)] || !!meta?.[String(ANYQR_LABEL)],
    };
  });

  const out: TaggedTx[] = [];
  for (const row of rows) {
    if (!row) continue;
    out.push(row);
  }
  return { rows: out, examined };
}

/**
 * Identity anchors, found by metadata label rather than by address.
 *
 * These do NOT live at the escrow address. An anchor is a self-payment
 * carrying metadata, so it sits at the anchorer's own address — which means
 * walking the escrow address finds none of them, and the identity
 * integration measured as exactly zero until this existed. Half the
 * declared adoption target.
 *
 * Found instead by asking the chain for transactions carrying our
 * application label, then kept only if the anchor is conformant. The two
 * things that filter are worth stating:
 *
 *   - the CIP-20 tag, so another project writing at the same (as yet
 *     unregistered) label is not counted as ours;
 *   - `checkAttestationConformance`, so an attestation (anchor, quote or
 *     reputation stamp) with an offline-detectable defect is not counted.
 *     That excludes the earlier `X`-prefixed anchors, which are readable
 *     and are not CIP-0170 attestations.
 *
 * `nonConformant` is returned rather than discarded: knowing how many
 * anchors exist but do not qualify is the difference between a measurement
 * and a guess.
 */
export interface IdentityScan {
  counted: TaggedTx[];
  nonConformant: Array<{ txHash: string; problems: string[] }>;
}

export async function identityTxs(max: number): Promise<IdentityScan> {
  const { counted, nonConformant } = await scanIdentityTxs(max);
  return { counted, nonConformant };
}

/** identityTxs, remembering what was read before; see scanEscrowTxs. */
export async function scanIdentityTxs(
  max: number,
  known?: ReadonlySet<string>,
): Promise<IdentityScan & { examined: string[] }> {
  const listed = await labelTxs(max, known);
  if (!listed) return { counted: [], nonConformant: [], examined: [] };
  const rows = known ? listed.filter((r) => !known.has(r.tx_hash)) : listed;
  return judgeIdentityTxs(rows.map((r) => r.tx_hash));
}

/** Where every anchor, quote and reputation stamp spends its AID's thread. */
export const identityThreadAddress = () => validatorToAddress(network(), identityScript);

/**
 * Read and judge identity transactions by hash: the scan's work, shared
 * with the indexer, which re-judges rows stored under an earlier rule.
 *
 * Every anyqr attestation counts, not anchors alone: a merchant's quote
 * and a counterparty's reputation stamp are ATTESTs by the attester's own
 * AID too (checkAttestationConformance). Under the anchor-only check every
 * one of them was refused.
 */
export async function judgeIdentityTxs(
  hashes: string[],
): Promise<IdentityScan & { examined: string[] }> {
  const counted: TaggedTx[] = [];
  const nonConformant: IdentityScan["nonConformant"] = [];
  // An attestation spends its AID's thread UTxO, at the identity validator.
  // That input is a script, not a payer; counted as one, the thread was a
  // "distinct wallet" in the adoption total.
  const thread = identityThreadAddress();

  const read = await mapLimit(hashes, SCAN_CONCURRENCY, async (txHash) => {
    const [detail, meta] = await Promise.all([
      bfImmutable<{ fees: string; block_time: number; block_height: number }>(
        `/txs/${txHash}`,
      ),
      metadataOf(txHash),
    ]);
    if (!detail || !meta) return null;
    const problems = checkAttestationConformance(txHash, meta);
    const tagged = isAnyqrMessage(meta[String(MESSAGE_LABEL)]);
    const [block, payers] =
      tagged && problems.length === 0
        ? await Promise.all([
            bfImmutable<{ epoch: number }>(`/blocks/${detail.block_height}`),
            // Signed and paid by the attester's own wallet, so its inputs,
            // less the thread, are its payers.
            payersOf(txHash, thread),
          ])
        : [null, []];
    return { txHash, detail, meta, problems, tagged, block, payers };
  });

  const examined: string[] = [];
  for (const r of read) {
    if (!r) continue;
    const { txHash, detail, meta, problems, tagged } = r;

    if (!tagged || problems.length > 0) {
      examined.push(txHash);
      nonConformant.push({
        txHash,
        problems: tagged ? problems : ["not tagged as an anyqr transaction"],
      });
      continue;
    }

    // As in the escrow scan: no block, no epoch, so read it again next time.
    if (!r.block) continue;
    examined.push(txHash);
    counted.push({
      txHash,
      // "identity" for anchors and reputation stamps, "quote" for quotes.
      step: stepOfMessage(meta[String(MESSAGE_LABEL)]) ?? "identity",
      orderId: null,
      epoch: r.block.epoch,
      blockTime: detail.block_time,
      feeLovelace: detail.fees,
      payers: r.payers,
      identity: true,
    });
  }
  return { counted, nonConformant, examined };
}

/** The epoch a transaction's block is in; null if the provider cannot say. */
export async function epochOf(txHash: string): Promise<number | null> {
  const detail = await bfImmutable<{ block_height: number }>(`/txs/${txHash}`);
  if (!detail) return null;
  const block = await bfImmutable<{ epoch: number }>(`/blocks/${detail.block_height}`);
  return block?.epoch ?? null;
}

/**
 * Which identifiers have an identity record on chain, newest first.
 *
 * identityTxs answers "what did anyqr's footprint do", so it keeps fees
 * and payers and discards the parsed record. This answers a different
 * question — "is THIS desk already anchored" — which needs the AID and
 * nothing else.
 *
 * Without it the desk had no way to know, so it offered "Anchor my
 * identity" again after every reload: a merchant would pay a fee and
 * write a duplicate record each time they refreshed the page.
 */
export async function identityAnchors(
  max: number,
): Promise<
  Array<{
    aid: string;
    txHash: string;
    blockTime: number;
    /** Claim kinds the record carries. Admission reads these. */
    claimKinds: string[];
  }>
> {
  const rows = await labelTxs(max);
  // THROW, do not return empty. bf() answers null on any failure — a
  // quota refusal, a timeout, a 500 — and an empty list here is read by
  // the caller as "this desk is not anchored", which invites a merchant
  // to pay for a duplicate record. Not knowing must not look like no.
  if (!rows)
    throw new Error(
      "could not read identity anchors from the chain (upstream refused)",
    );
  const out: Array<{
    aid: string;
    txHash: string;
    blockTime: number;
    claimKinds: string[];
  }> = [];
  const read = await mapLimit(rows, SCAN_CONCURRENCY, async (row) => {
    const [detail, meta] = await Promise.all([
      bfImmutable<{ block_time: number }>(`/txs/${row.tx_hash}`),
      metadataOf(row.tx_hash),
    ]);
    return { txHash: row.tx_hash, detail, meta };
  });
  for (const { txHash, detail, meta } of read) {
    if (!detail || !meta) continue;
    const anchored = parseIdentityMetadata(txHash, meta);
    // Same conformance bar as the footprint: a record that fails it is
    // not one a desk should consider itself anchored by.
    if (!anchored || checkAnchorConformance(anchored).length > 0) continue;
    if (!isAnyqrMessage(meta[String(MESSAGE_LABEL)])) continue;
    // AnchoredIdentity carries the AID at the top level, not nested.
    if (anchored.aid)
      out.push({
        aid: anchored.aid,
        txHash,
        blockTime: detail.block_time,
        // The kinds only — never the identifiers. What a verifier needs
        // is on chain already; what the desk needs here is whether the
        // record carries a proof and of what sort.
        // Top level on AnchoredIdentity, not nested — same shape trap
        // `aid` set earlier in this function.
        claimKinds: (anchored.claims ?? []).map((c) => c.kind),
      });
  }
  return out;
}

/**
 * Merchant rate quotes, found the same way identity anchors are.
 *
 * A quote lives at the quoting merchant's own address, not at the escrow,
 * so it is found by metadata label rather than by walking an address.
 *
 * Only tagged quotes are returned. The selection logic in the SDK then
 * discards the ones a buyer must not take — expired, altered, or too small
 * for the order — which is deliberately separate from fetching: what exists
 * on chain and what a buyer may act on are different questions.
 */
export async function quoteTxs(max: number): Promise<PublishedQuote[]> {
  const rows = await labelTxs(max);
  if (!rows) return [];

  const metas = await mapLimit(rows, SCAN_CONCURRENCY, (row) => metadataOf(row.tx_hash));
  const out: PublishedQuote[] = [];
  for (const [i, row] of rows.entries()) {
    const meta = metas[i];
    if (!meta) continue;
    if (!isAnyqrMessage(meta[String(MESSAGE_LABEL)])) continue;
    const quote = parseQuoteMetadata(row.tx_hash, meta);
    if (quote) out.push(quote);
  }
  return out;
}

/**
 * Reputation attestations, found by metadata label.
 *
 * Like quotes and identities, these sit at the attesting wallet's own
 * address. Returned raw: the scoring in the SDK does the filtering, because
 * what exists on chain and what counts toward a score are different
 * questions and only one of them is this function's business.
 */
export async function reputationTxs(
  max: number,
): Promise<PublishedReputation[]> {
  const rows = await labelTxs(max);
  if (!rows) return [];

  const metas = await mapLimit(rows, SCAN_CONCURRENCY, (row) => metadataOf(row.tx_hash));
  const out: PublishedReputation[] = [];
  for (const [i, row] of rows.entries()) {
    const meta = metas[i];
    if (!meta) continue;
    if (!isAnyqrMessage(meta[String(MESSAGE_LABEL)])) continue;
    const parsed = parseReputationMetadata(row.tx_hash, meta);
    if (parsed) out.push(parsed);
  }
  return out;
}

/**
 * The claim kinds carried by ONE transaction's identity record.
 *
 * Returns `undefined` when that transaction is not an identity record —
 * a rate quote, for instance, which advances the same thread but carries
 * no claims. Undefined means "not read", and a caller must not collapse
 * it to "no claims": that is the same mistake as reading a failed chain
 * query as "not anchored".
 */
export async function claimKindsOfTx(
  txHash: string,
): Promise<string[] | undefined> {
  const meta = await metadataOf(txHash);
  if (!meta) return undefined;
  const anchored = parseIdentityMetadata(txHash, meta);
  if (!anchored || checkAnchorConformance(anchored).length > 0) return undefined;
  return (anchored.claims ?? []).map((c) => c.kind);
}

/**
 * The latest authority event per AID: an AUTH_BEGIN that authorises it, or
 * an AUTH_END that revoked it.
 *
 * An AUTH_BEGIN is a self-payment carrying label 170, not a spend at the
 * identity validator, so no thread points at it and the only index is the
 * label. Blockfrost returns each row's metadata with it, newest first, so
 * one page is a hundred events read with one call. The map is kept for the
 * life of the server instance and refreshed from the top: a later call
 * reads only until it meets a transaction it has already seen, so the cost
 * is the new events, not the history.
 *
 * Throws when the first page cannot be read. "Could not look" must stay
 * distinct from "none published", and the caller decides what an unknown
 * is worth.
 */
const authorityLatest = new Map<string, { t: "AUTH_BEGIN" | "AUTH_END"; txHash: string }>();
const authoritySeen = new Set<string>();
/** A bound on one refresh, so a cold instance cannot page forever. */
const AUTHORITY_MAX_PAGES = 50;

export async function authorityOf(
  aid: string,
): Promise<{ t: "AUTH_BEGIN" | "AUTH_END"; txHash: string } | null> {
  const fresh: Array<{ tx_hash: string; json_metadata: unknown }> = [];
  for (let page = 1; page <= AUTHORITY_MAX_PAGES; page++) {
    const rows = await bf<Array<{ tx_hash: string; json_metadata: unknown }>>(
      `/metadata/txs/labels/${CIP170_LABEL}?order=desc&count=100&page=${page}`,
    );
    if (!rows) {
      if (page === 1) throw new Error("could not read label 170 from the chain");
      break;
    }
    const unseen = rows.filter((r) => !authoritySeen.has(r.tx_hash));
    fresh.push(...unseen);
    if (rows.length < 100 || unseen.length < rows.length) break;
  }
  // Newest first, and everything read now is newer than what the map
  // already holds: the first event met for an AID is its latest.
  const met = new Set<string>();
  for (const row of fresh) {
    authoritySeen.add(row.tx_hash);
    const env = row.json_metadata as Record<string, unknown> | null;
    if (!env || (env.t !== "AUTH_BEGIN" && env.t !== "AUTH_END")) continue;
    const who = Array.isArray(env.i) ? env.i.map(String).join("") : String(env.i ?? "");
    if (!who || met.has(who)) continue;
    met.add(who);
    authorityLatest.set(who, { t: env.t, txHash: row.tx_hash });
  }
  return authorityLatest.get(aid) ?? null;
}
