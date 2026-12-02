import "server-only";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { head, put } from "@vercel/blob";
import type { TaggedTx } from "./chain";

/**
 * What the footprint indexer has already read, so it reads each
 * transaction once.
 *
 * Without it every scan re-read every transaction it counted: four
 * Blockfrost calls each, so the scan was capped at a few hundred, below
 * the 3,100 stablecoin and 1,000 identity transactions the adoption page
 * has to count, and a cold server took ~94 seconds to show anything.
 *
 * Every row describes a confirmed transaction and can be read again from
 * the chain, so this is a cache, not a record: a lost write costs a
 * re-read, nothing more. That is why it is one overwritten file, unlike
 * the append-only stores that hold things only this app knows.
 */
export interface ScanStore {
  /** Escrow transactions: the row, or null for one that is not ours. */
  escrow: Record<string, TaggedTx | null>;
  /** Labelled transactions: counted, or why not. */
  identity: Record<string, { tx: TaggedTx } | { problems: string[] }>;
}

const useBlob = !!process.env.BLOB_READ_WRITE_TOKEN;
const empty = (): ScanStore => ({ escrow: {}, identity: {} });

/** One store per network and escrow: a new deployment starts afresh. */
const name = (network: string, scriptHash: string) => `qrpay-scan/${network}-${scriptHash}.json`;
const file = (network: string, scriptHash: string) =>
  join(process.cwd(), "..", `.qrpay-scan-${network}-${scriptHash}.json`);

export async function loadScanStore(network: string, scriptHash: string): Promise<ScanStore> {
  try {
    if (!useBlob) return JSON.parse(readFileSync(file(network, scriptHash), "utf8")) as ScanStore;
    const info = await head(name(network, scriptHash));
    // Blob URLs are CDN-cached; the parameter asks for the current one.
    const r = await fetch(`${info.url}?ts=${Date.now()}`, { cache: "no-store" });
    return r.ok ? ((await r.json()) as ScanStore) : empty();
  } catch {
    return empty();
  }
}

export async function saveScanStore(network: string, scriptHash: string, store: ScanStore): Promise<void> {
  const body = JSON.stringify(store);
  try {
    if (!useBlob) return writeFileSync(file(network, scriptHash), body);
    await put(name(network, scriptHash), body, {
      access: "public",
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: "application/json",
    });
  } catch (e) {
    // The next scan reads again; nothing is lost but time.
    console.warn("[scan-store] not saved:", e);
  }
}
