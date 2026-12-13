/**
 * The chain provider every part of anyqr builds and reads through.
 *
 * Demeter (Blockfrost-compatible) is the primary. It answers a burst over
 * its quota with an empty 429, which Lucid's Blockfrost provider surfaces
 * as a parse error, and placing an order failed with "Unexpected end of
 * JSON input" on the Preprod site. So each call that fails on the primary
 * is asked again of Koios, a public API with no key, which Lucid also
 * speaks. A call the primary answers never touches Koios.
 *
 * Submitting twice is safe: the second copy of a transaction the first
 * provider did accept is refused as already spent, and a transaction both
 * refuse is genuinely invalid.
 */
import { Blockfrost, Koios, type Provider } from "@lucid-evolution/lucid";
import { koiosUrl, type Network } from "./network.js";

type Args<K extends keyof Provider> = Provider[K] extends (...a: infer A) => unknown ? A : never;
type Ret<K extends keyof Provider> = Provider[K] extends (...a: never[]) => infer R ? Awaited<R> : never;

export class FallbackProvider implements Provider {
  constructor(
    private readonly primary: Provider,
    private readonly fallback: Provider,
    /** Told each time the fallback answers, for logs. */
    private readonly onFallback?: (method: string, error: unknown) => void,
    /** Whether a transaction is in a block, asked by awaitTx alongside the primary. */
    private readonly seen?: (txHash: string) => Promise<boolean>,
  ) {}

  private async call<K extends keyof Provider>(method: K, ...args: Args<K>): Promise<Ret<K>> {
    try {
      return (await (this.primary[method] as (...a: Args<K>) => Promise<Ret<K>>).apply(this.primary, args));
    } catch (error) {
      this.onFallback?.(method, error);
      return (await (this.fallback[method] as (...a: Args<K>) => Promise<Ret<K>>).apply(this.fallback, args));
    }
  }

  getProtocolParameters() { return this.call("getProtocolParameters"); }
  getUtxos(...a: Args<"getUtxos">) { return this.call("getUtxos", ...a); }
  getUtxosWithUnit(...a: Args<"getUtxosWithUnit">) { return this.call("getUtxosWithUnit", ...a); }
  getUtxoByUnit(...a: Args<"getUtxoByUnit">) { return this.call("getUtxoByUnit", ...a); }
  getUtxosByOutRef(...a: Args<"getUtxosByOutRef">) { return this.call("getUtxosByOutRef", ...a); }
  getDelegation(...a: Args<"getDelegation">) { return this.call("getDelegation", ...a); }
  getDatum(...a: Args<"getDatum">) { return this.call("getDatum", ...a); }
  /**
   * Whichever sees the transaction first: the primary, or `seen`.
   *
   * Lucid's Blockfrost awaitTx never fails: it reads an error reply as "not
   * yet" and polls on, so with the primary over quota a transaction already
   * in a block was never reported, and the page held its next transaction
   * for minutes. Lucid's Koios awaitTx cannot stand in: its schema refuses
   * Koios's current tx_info answer and it fails at once (Preprod, 3 Dec
   * 2026). `seen` asks Koios's tx_status, which has two fields.
   */
  async awaitTx(txHash: string, checkInterval = 3_000): Promise<boolean> {
    const seen = this.seen;
    if (!seen) return this.call("awaitTx", txHash, checkInterval);
    let done = false;
    const polled = (async () => {
      while (!done) {
        if (await seen(txHash).catch(() => false)) return true;
        await new Promise((ok) => setTimeout(ok, checkInterval));
      }
      return true;
    })();
    try {
      return await Promise.race([this.primary.awaitTx(txHash, checkInterval), polled]);
    } finally {
      done = true;
    }
  }
  /**
   * A transaction hash, or a refusal: never a refusal read as success.
   *
   * Lucid's Blockfrost client throws only on a reply in Blockfrost's own
   * error shape. Demeter answers a transaction the node refuses with HTTP
   * 400 and the node's error as JSON, which is not that shape, and
   * submitTx returned the error object as the "hash": an unsigned
   * transaction was reported submitted (Preprod, 6 Dec 2026), and a
   * two-of-three ruling with one resolver's signature looked as if it had
   * landed. Anything but a hash is refused, and Koios is asked in turn.
   */
  async submitTx(...a: Args<"submitTx">): Promise<string> {
    const hash = (reply: unknown): string => {
      if (typeof reply === "string" && /^[0-9a-f]{64}$/i.test(reply)) return reply;
      const said = typeof reply === "string" ? reply : JSON.stringify(reply);
      throw new Error(`transaction refused: ${String(said).slice(0, 2_000)}`);
    };
    let first: unknown;
    try {
      return hash(await this.primary.submitTx(...a));
    } catch (error) {
      first = error;
      this.onFallback?.("submitTx", error);
    }
    try {
      return hash(await this.fallback.submitTx(...a));
    } catch (second) {
      // Both, because the primary's refusal is usually the one that says
      // why: with Koios's submit node down (Preprod, 6 Dec 2026) every
      // failure read "TxCmdTxSubmitConnectionError", hiding the node's
      // actual reason from the person and from the retry rules matching it.
      const said = (e: unknown) => String((e as { message?: string })?.message ?? e);
      throw new Error(`submit failed. primary: ${said(first)} | fallback: ${said(second)}`);
    }
  }
  evaluateTx(...a: Args<"evaluateTx">) { return this.call("evaluateTx", ...a); }
}

/**
 * Demeter (or any Blockfrost-compatible API) at `url`, falling back to
 * Koios for `network` whenever it fails.
 */
/** Whether Koios at `base` has the transaction in a block. */
export const koiosSeen = (base: string) => async (txHash: string): Promise<boolean> => {
  const r = await fetch(`${base}/tx_status`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ _tx_hashes: [txHash] }),
  });
  if (!r.ok) return false;
  const rows = (await r.json()) as Array<{ num_confirmations: number | null }>;
  return (rows[0]?.num_confirmations ?? 0) > 0;
};

export function chainProvider(
  network: Network,
  url: string,
  key: string,
  onFallback?: (method: string, error: unknown) => void,
  /** Koios's root; a browser passes its server's proxy, as Koios refuses pages. */
  koios?: string,
): Provider {
  const base = koios ?? koiosUrl(network);
  return new FallbackProvider(
    new Blockfrost(url, key),
    new Koios(base),
    onFallback ?? ((method) => console.warn(`[chain] ${method}: primary failed, answered by Koios`)),
    koiosSeen(base),
  );
}
