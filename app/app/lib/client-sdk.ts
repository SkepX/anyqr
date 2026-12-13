"use client";
import type { LucidEvolution, TxSignBuilder } from "@lucid-evolution/lucid";
import type { Cip30Api } from "./wallet";

/** In-memory cache of the config fetched from /api/config. */
let _config: QrpayBrowserConfig | null = null;

/**
 * The network, once /api/config has answered.
 *
 * Explorer links render synchronously in JSX, so they read this rather
 * than awaiting. Null until config lands: callers render nothing rather
 * than guess, because a Preprod link on a mainnet order is worse than no
 * link at all.
 */
let _network: QrpayBrowserConfig["network"] | null = null;
export const currentNetwork = () => _network;

/**
 * The stablecoin's name on this network, for strings built at action time
 * (messages, titles). Config has loaded by then; the generic fallback only
 * covers a render before it has, and is right on every network.
 */
export const stableSymbol = () => _config?.symbols.stable ?? "USDM";

export interface CoinBalance {
  symbol: string;
  policyId: string;
  assetName: string;
  /** Base units: millionths, for every coin the escrow accepts. */
  units: bigint;
}

/**
 * The wallet's balance of every stablecoin the escrow accepts.
 *
 * The coins come from /api/config with the network, so what is shown is
 * exactly what an order can lock. Null when the provider did not answer, so
 * a caller keeps its last reading rather than flashing zero.
 */
export async function coinBalances(address: string): Promise<CoinBalance[] | null> {
  const cfg = await fetchConfig();
  const key = process.env.NEXT_PUBLIC_BLOCKFROST_PROJECT_ID;
  const r = await fetch(`${bfBase()}/addresses/${address}`, { headers: { project_id: key ?? "" } }).catch(() => null);
  // An address the chain has never seen holds nothing yet.
  const held: { unit: string; quantity: string }[] | null =
    r?.status === 404
      ? []
      : r?.ok
        ? (((await r.json()) as { amount?: { unit: string; quantity: string }[] }).amount ?? [])
        : await heldViaKoios(address);
  if (!held) return null;
  return cfg.stablecoins.map((c) => ({
    symbol: c.symbol,
    policyId: c.policyId,
    assetName: c.assetName,
    units: BigInt(held.find((a) => a.unit === c.policyId + c.assetName)?.quantity ?? "0"),
  }));
}

/**
 * Koios, through this server (Koios refuses pages), for the reads above
 * that are plain fetches rather than Lucid calls and so get no fallback
 * from chainProvider. With Demeter over quota the balance sat at "…".
 */
async function koiosPost<T>(path: string, body: unknown): Promise<T | null> {
  const r = await fetch(`${window.location.origin}/api/koios/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => null);
  return r?.ok ? ((await r.json()) as T) : null;
}

/** What an address holds, in Blockfrost's `amount` shape. */
async function heldViaKoios(address: string): Promise<{ unit: string; quantity: string }[] | null> {
  type Row = { utxo_set?: Array<{ asset_list?: Array<{ policy_id: string; asset_name: string | null; quantity: string }> }> };
  const rows = await koiosPost<Row[]>("address_info", { _addresses: [address] });
  if (!rows) return null;
  const sum = new Map<string, bigint>();
  for (const u of rows[0]?.utxo_set ?? [])
    for (const a of u.asset_list ?? []) {
      const unit = a.policy_id + (a.asset_name ?? "");
      sum.set(unit, (sum.get(unit) ?? 0n) + BigInt(a.quantity));
    }
  return [...sum].map(([unit, quantity]) => ({ unit, quantity: quantity.toString() }));
}

/** Base units as a display amount, three places. */
export const formatUnits = (u: bigint) => (Number(u) / 1_000_000).toFixed(3);

/** The symbol of a particular coin, falling back to the default's. */
export const coinSymbol = (coin: { policyId: string; assetName: string } | null | undefined) =>
  _config?.stablecoins.find((c) => c.policyId === coin?.policyId && c.assetName === coin?.assetName)
    ?.symbol ?? stableSymbol();

export interface QrpayBrowserConfig {
  validator: { type: "PlutusV3"; script: string };
  usdc: { policyId: string; assetName: string };
  adminPkh: string;
  /** The resolver set NEW orders are placed with. */
  resolvers: { keys: string[]; threshold: number };
  /** What the default stablecoin and ADA are called on this network. */
  symbols: { stable: string; ada: string };
  /** Every coin an order may lock; the first is the default. */
  stablecoins: { symbol: string; policyId: string; assetName: string; decimals: number }[];
  /** The protocol fee every order must carry, or null for none. */
  fee: { bps: number; address: string } | null;
  scriptAddress: string;
  network: "Preprod" | "Mainnet" | "Preview";
  /**
   * The identity state thread's validator, address and token policy.
   *
   * Comes from the server already resolved for the configured network, so
   * nothing in the browser has to know which chain it is on.
   */
  identity: {
    validator: { type: "PlutusV3"; script: string };
    address: string;
    policyId: string;
  };
}

/**
 * Blockfrost API root for the loaded network.
 *
 * Several call sites hit Blockfrost directly rather than through Lucid
 * (balances, a tx's utxos) and each one used to carry its own hardcoded
 * host. Throws if config has not loaded, which is a programming error at
 * those call sites, not a runtime condition to paper over.
 */
/**
 * The browser's chain API from NEXT_PUBLIC_BLOCKFROST_URL. A path such as
 * "/api/chain" is this server's proxy, which adds the key itself, so the
 * page carries none.
 */
function customChainUrl(): string | null {
  const custom = process.env.NEXT_PUBLIC_BLOCKFROST_URL?.trim().replace(/\/$/, "");
  if (!custom) return null;
  return custom.startsWith("/") ? `${window.location.origin}${custom}` : custom;
}

export function bfBase(): string {
  if (!_network) throw new Error("config not loaded: call fetchConfig() first");
  // A Blockfrost-compatible API elsewhere, such as Demeter's: Blockfrost
  // closes Preprod on 30 Dec 2026 and Mainnet on 31 Jan 2027. A URL that
  // carries its own key works with the project_id header ignored.
  const custom = customChainUrl();
  if (custom) return custom;
  // Imported lazily elsewhere; inlined here to keep this function sync.
  const host =
    _network === "Mainnet"
      ? "cardano-mainnet"
      : _network === "Preprod"
        ? "cardano-preprod"
        : "cardano-preview";
  return `https://${host}.blockfrost.io/api/v0`;
}

/**
 * Explorer transaction link for the loaded network.
 *
 * Returns null when the network is not known yet or there is no hash, so a
 * caller can render `href={scanTxUrl(h) ?? undefined}` without guarding —
 * an anchor with no href is inert, which is the right failure.
 */
export function scanTxUrl(txHash: string | null | undefined): string | null {
  if (!_network || !txHash) return null;
  const sub =
    _network === "Mainnet" ? "" : _network === "Preprod" ? "preprod." : "preview.";
  return `https://${sub}cardanoscan.io/transaction/${txHash}`;
}

export async function fetchConfig(): Promise<QrpayBrowserConfig> {
  if (_config) return _config;
  const r = await fetch("/api/config");
  if (!r.ok) throw new Error("failed to load /api/config");
  _config = (await r.json()) as QrpayBrowserConfig;
  _network = _config.network;
  return _config;
}

/** Build a fully configured QrpayClient that signs with the given CIP-30 API.
 *  `minFreeAda` preflights the wallet's spendable tADA: script spends need
 *  fees + 2 ADA collateral + min-ADA on outputs, and a wallet below that
 *  produces endless inscrutable ledger rejections. */
export async function buildClient(api: Cip30Api, minFreeAda = 3) {
  const cfg = await fetchConfig();
  // Refuse a wallet on the other chain before building anything: a
  // testnet wallet building against mainnet (or the reverse) fails late
  // and confusingly, after the user has waited through coin selection.
  const walletNet = await api.getNetworkId().catch(() => null);
  const wantNet = cfg.network === "Mainnet" ? 1 : 0;
  if (walletNet !== null && walletNet !== wantNet)
    throw new Error(
      `Your wallet is on ${walletNet === 1 ? "mainnet" : "a testnet"}, but anyqr runs on ${cfg.network}. Switch networks in your wallet and reconnect.`,
    );
  const { Lucid } = await import("@lucid-evolution/lucid");
  const { createClient } = await import("@qrpay/sdk");
  // Through the server's proxy the page needs no key of its own.
  const key = process.env.NEXT_PUBLIC_BLOCKFROST_PROJECT_ID ?? "";
  if (!key && !customChainUrl()) throw new Error("NEXT_PUBLIC_BLOCKFROST_PROJECT_ID unset");
  const { blockfrostUrl, chainProvider } = await import("@qrpay/sdk");
  const lucid = await Lucid(
    // Demeter through the proxy, Koios whenever it fails.
    chainProvider(
      cfg.network,
      customChainUrl() ?? blockfrostUrl(cfg.network),
      key,
      undefined,
      `${window.location.origin}/api/koios`,
    ),
    cfg.network,
  );
  // The demo wallet carries its seed on the api object. Handing it to
  // Lucid directly means the shim only has to answer the handful of
  // CIP-30 calls this app makes, rather than the whole surface Lucid
  // would otherwise drive — coin selection, collateral and signing are
  // then native, and identical to a real wallet's path from here on.
  const demoSeed = (api as unknown as { __demoSeed?: string }).__demoSeed;
  if (demoSeed) lucid.selectWallet.fromSeed(demoSeed);
  else
    lucid.selectWallet.fromAPI(
      api as unknown as Parameters<typeof lucid.selectWallet.fromAPI>[0],
    );
  // Coin-select from Blockfrost's CONFIRMED view, not the wallet's
  // optimistic one. Lace's getUtxos() includes change from txs still in
  // the mempool; building on a not-yet-confirmed output gets rejected
  // with BadInputsUTxO by any node that hasn't seen the parent tx.
  // MANDATORY — a silent fallback to the wallet view produced txs
  // spending phantom coins. Retry, then fail loud.
  await refreshWalletView(lucid);
  const utxos = await lucid.wallet().getUtxos();
  let lovelace = BigInt(0);
  for (const u of utxos) lovelace += u.assets.lovelace ?? BigInt(0);
  const ada = Number(lovelace) / 1e6;
  if (ada < minFreeAda)
    throw new Error(
      `Wallet has only ${ada.toFixed(2)} ${cfg.symbols.ada}. This action needs about ${minFreeAda}+ ${cfg.symbols.ada} free for network fees${minFreeAda >= 8 ? ` and 2 ${cfg.symbols.ada} collateral` : ""}. Top up and retry.`,
    );
  return createClient({
    lucid,
    validator: cfg.validator,
    usdc: cfg.usdc,
    adminPkh: cfg.adminPkh,
    resolvers: cfg.resolvers,
    fee: cfg.fee ?? undefined,
  });
}

type BuiltClient = Awaited<ReturnType<typeof buildClient>>;

/** Transactions this tab submitted lately.
 *
 *  Waiting for a transaction to confirm is not enough before building the
 *  next one: the address-coins view has lagged a confirmed transaction by
 *  over a minute, and two transactions in a row from one wallet (an
 *  identity's AUTH_BEGIN, then its first attestation) built the second on
 *  a coin the first had spent. Every build subtracts what these spent. */
const recentSubmits: Array<{ hash: string; at: number }> = [];
const RECENT_SUBMIT_MS = 5 * 60_000;
function noteSubmitted(hash: string): void {
  if (!recentSubmits.some((r) => r.hash === hash)) recentSubmits.push({ hash, at: Date.now() });
  while (recentSubmits.length > 4) recentSubmits.shift();
}
function recentSubmitted(): string[] {
  const since = Date.now() - RECENT_SUBMIT_MS;
  return recentSubmits.filter((r) => r.at >= since).map((r) => r.hash);
}

/** The coins a transaction spent, as `txHash#index`. Empty until it is on
 *  chain, which is right: an unconfirmed transaction has spent nothing. */
async function spentBy(txHash: string, attempts: number): Promise<string[]> {
  const key = process.env.NEXT_PUBLIC_BLOCKFROST_PROJECT_ID ?? "";
  for (let i = 1; i <= attempts; i++) {
    try {
      const r = await fetch(`${bfBase()}/txs/${txHash}/utxos`, {
        headers: { project_id: key },
      });
      if (r.ok) {
        const j = (await r.json()) as {
          inputs: Array<{ tx_hash: string; output_index: number }>;
        };
        return j.inputs.map((inp) => `${inp.tx_hash}#${inp.output_index}`);
      }
      const k = await koiosPost<Array<{ inputs: Array<{ tx_hash: string; tx_index: number }> }>>(
        "tx_info",
        { _tx_hashes: [txHash], _inputs: true },
      );
      if (k?.[0]) return k[0].inputs.map((inp) => `${inp.tx_hash}#${inp.tx_index}`);
    } catch {}
    if (i < attempts) await new Promise((res) => setTimeout(res, 2_000));
  }
  return [];
}

/** Leave out coins a node already knows are spent.
 *
 *  The address-coins view lists them for a minute or more after the
 *  spending transaction confirms, and a transaction from another tab or
 *  device is not one this tab can subtract by hash. Koios answers from a
 *  node, so one `utxo_info` call over the listed coins catches them. If
 *  Koios cannot be reached the list is used as it is, as before. */
async function withoutSpent<T extends { txHash: string; outputIndex: number }>(
  utxos: T[],
): Promise<T[]> {
  if (utxos.length === 0) return utxos;
  const rows = await koiosPost<Array<{ tx_hash: string; tx_index: number; is_spent?: boolean }>>(
    "utxo_info",
    { _utxo_refs: utxos.map((u) => `${u.txHash}#${u.outputIndex}`), _extended: false },
  );
  if (!rows) return utxos;
  const spent = new Set(rows.filter((r) => r.is_spent).map((r) => `${r.tx_hash}#${r.tx_index}`));
  if (spent.size > 0)
    console.log(`[buildClient] ${spent.size} listed coin(s) already spent, left out`);
  return utxos.filter((u) => !spent.has(`${u.txHash}#${u.outputIndex}`));
}

/** (Re)load the wallet's CONFIRMED coins from Blockfrost into the Lucid
 *  instance. Must be called again right before building whenever time
 *  has passed since the client was created (e.g. after waiting for an
 *  order to index): with one wallet playing both roles, the buyer's
 *  place tx can spend a coin DURING that wait, and a build from the
 *  stale snapshot then references a permanently-consumed input that
 *  every node rejects. */
export async function refreshWalletView(
  lucid: BuiltClient["cfg"]["lucid"],
  excludeSpentByTx?: string,
): Promise<void> {
  const addr = await lucid.wallet().address();
  // The address-coins endpoint has served answers >100s stale (session-
  // sticky replicas), listing coins a confirmed tx already consumed. A
  // confirmed tx's OWN input list is immutable and therefore always
  // truthful — subtract those coins explicitly: the named transaction's,
  // and those of whatever this tab submitted in the last few minutes.
  const spent = new Set<string>();
  if (excludeSpentByTx) {
    for (const c of await spentBy(excludeSpentByTx, 3)) spent.add(c);
    if (spent.size === 0)
      console.warn("[buildClient] couldn't load spender inputs — pruning skipped");
  }
  for (const hash of recentSubmitted())
    if (hash !== excludeSpentByTx) for (const c of await spentBy(hash, 1)) spent.add(c);
  for (let attempt = 1; ; attempt++) {
    try {
      const confirmed = await withoutSpent(
        (await lucid.utxosAt(addr)).filter((u) => !spent.has(`${u.txHash}#${u.outputIndex}`)),
      );
      if (confirmed.length > 0) lucid.overrideUTxOs(confirmed);
      else
        console.warn("[buildClient] confirmed wallet view is empty — using wallet's own view");
      return;
    } catch (e) {
      if (attempt >= 3)
        throw new Error(
          "Couldn't fetch your wallet's confirmed coins (chain API busy). Wait a few seconds and retry.",
        );
      await new Promise((r) => setTimeout(r, 2_000));
    }
  }
}

/** Every awaited network/wallet step gets a hard deadline — a stalled
 *  connection (a sick Blockfrost node holding the socket open, a wedged
 *  wallet promise) must become a catchable error, never a silent
 *  forever-spinner. */
function withStepTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(
      () => reject(new Error(`${what} timed out after ${ms / 1000}s`)),
      ms,
    );
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

// One wallet signs one tx at a time. Two flows building concurrently (a
// user click racing the auto-complete timer) select from the same UTxO
// snapshot — the first submit consumes it and the second dies on
// BadInputsUTxO. The lock serializes build+sign+submit per tab.
let txChain: Promise<unknown> = Promise.resolve();
// VersionGuard must never reload the tab mid-flow — track active flows.
function flowBusy(delta: number) {
  const w = window as unknown as { __qrpayBusy?: number };
  w.__qrpayBusy = Math.max(0, (w.__qrpayBusy ?? 0) + delta);
}
export function withTxLock<T>(fn: () => Promise<T>): Promise<T> {
  flowBusy(+1);
  const run = txChain.then(fn, fn);
  txChain = run.then(
    () => undefined,
    () => undefined,
  );
  void run.finally(() => flowBusy(-1));
  return run;
}

/** Append work to the tx queue WITHOUT making the current caller wait.
 *  Used to hold the queue until a just-submitted tx confirms: mempool
 *  chaining is unreliable across Blockfrost's load-balanced nodes, so
 *  the next tx must not build until this one is in a block. */
function extendTxLock(fn: () => Promise<unknown>): void {
  txChain = txChain.then(fn, fn).then(
    () => undefined,
    () => undefined,
  );
}

/** Wait for a tx to reach a block.
 *
 *  A block lands every ~20s, but a congested mempool can hold a tx far
 *  longer, and a flat ceiling turns "slow" into "failed": the queue frees
 *  up while the tx is still in flight, and the next build is made against
 *  a UTxO set that doesn't yet show the spend. So poll for as long as a
 *  congested chain plausibly needs, logging at widening checkpoints so a
 *  stuck tx is visible rather than silent, and report back whether it
 *  actually confirmed instead of assuming it did.
 *
 *  One poller runs for the whole wait — abandoning pollers on each backoff
 *  step would leave them hammering the provider with nobody listening. */
export async function awaitConfirmed(
  lucid: LucidEvolution,
  hash: string,
  ceilingMs = 420_000,
): Promise<boolean> {
  const short = hash.slice(0, 10);
  const started = Date.now();
  // A poller that *errored* must not be mistaken for one still working, or
  // a dead provider would pin the queue for the whole ceiling.
  let pollerFailed = false;
  const confirmed = lucid
    .awaitTx(hash, 5_000)
    .then(() => true)
    .catch(() => {
      pollerFailed = true;
      return false;
    });

  // Widening checkpoints: quiet while it's normal, louder the longer it
  // drags, so congestion shows up in the log before a user reports it.
  let next = 20_000;
  while (Date.now() - started < ceilingMs) {
    const slice = Math.min(next, ceilingMs - (Date.now() - started));
    const done = await Promise.race([
      confirmed,
      new Promise<false>((r) => setTimeout(() => r(false), slice)),
    ]);
    if (done) return true;
    if (pollerFailed) {
      console.warn(`[await] ${short} poller errored — releasing the queue`);
      return false;
    }
    const waited = Math.round((Date.now() - started) / 1000);
    console.warn(`[await] ${short} still unconfirmed after ${waited}s`);
    next = Math.min(next * 2, 60_000);
  }
  console.warn(
    `[await] ${short} gave up after ${Math.round(ceilingMs / 1000)}s — ` +
      "chain may still include it; next build refreshes from Blockfrost",
  );
  return false;
}

/** Ledger rejections meaning the tx was built against a UTxO view that
 *  a just-submitted tx has already invalidated (spent inputs, cascading
 *  collateral/value complaints). A fresh rebuild after ~1 block fixes
 *  these; anything else is a real error. */
const STALE_UTXO_RE =
  /BadInputsUTxO|TranslationLogicMissingInput|ValueNotConservedUTxO|InsufficientCollateral|CollateralContainsNonADA|NoCollateralInputs|IncorrectTotalCollateralField/i;
export function isStaleUtxoError(e: unknown): boolean {
  const msg = String((e as { message?: string })?.message ?? e);
  return STALE_UTXO_RE.test(msg);
}

/**
 * The unsigned CBOR of a prepared transaction, repaired if it needs it.
 *
 * Some browser sessions have produced script txs whose serialized body was
 * MISSING the collateral return — every submit door rejects those with
 * CollateralContainsNonADA, while the identical build in Node carries the
 * field. The repair changes the txid, so it must precede any signature:
 * that is why a co-signed Resolve goes through here too, before the first
 * resolver signs.
 */
export async function unsignedCborOf(
  client: BuiltClient,
  prepared: TxSignBuilder,
): Promise<string> {
  const lucid = client.cfg.lucid;
  let unsignedCbor = prepared.toCBOR();
  try {
    const mod = (await import("@lucid-evolution/lucid")) as unknown as {
      CML: typeof import("@lucid-evolution/lucid").CML;
      assetsToValue: (assets: Record<string, bigint>) => unknown;
    };
    const { CML, assetsToValue } = mod;
    const parsed = CML.Transaction.from_cbor_hex(unsignedCbor);
    const body = parsed.body();
    const cols = body.collateral_inputs();
    if (cols && cols.len() > 0 && !body.collateral_return()) {
      console.warn(
        "[submit] built tx MISSING collateral_return — repairing before sign",
      );
      const walletUtxos = await lucid.wallet().getUtxos();
      const assets: Record<string, bigint> = {};
      for (let i = 0; i < cols.len(); i++) {
        const ci = cols.get(i);
        const id = ci.transaction_id().to_hex();
        const idx = Number(ci.index());
        const hit = walletUtxos.find(
          (u) => u.txHash === id && u.outputIndex === idx,
        );
        if (!hit) throw new Error("collateral input not in wallet view");
        for (const [unit, qty] of Object.entries(hit.assets))
          assets[unit] = (assets[unit] ?? BigInt(0)) + qty;
      }
      const totalCol = body.total_collateral() ?? BigInt(5_000_000);
      assets.lovelace = (assets.lovelace ?? BigInt(0)) - totalCol;
      const addr = await lucid.wallet().address();
      const out = CML.TransactionOutput.new(
        CML.Address.from_bech32(addr),
        assetsToValue(assets) as Parameters<typeof CML.TransactionOutput.new>[1],
      );
      body.set_collateral_return(out);
      body.set_total_collateral(totalCol);
      const rebuilt = CML.Transaction.new(
        body,
        parsed.witness_set(),
        true,
        parsed.auxiliary_data(),
      );
      unsignedCbor = rebuilt.to_cbor_hex();
      console.log("[submit] collateral_return repaired");
    }
  } catch (e) {
    console.warn(
      "[submit] collateral inspection failed (continuing as built):",
      String((e as { message?: string })?.message ?? e).slice(0, 160),
    );
  }
  return unsignedCbor;
}

/** Sign + submit a prepared tx through a freshly validated wallet handle.
 *
 *  The build phase runs 30s+ with zero wallet traffic — long enough for
 *  Chrome to idle-kill the wallet extension's service worker, which
 *  permanently invalidates the CIP-30 handle the Lucid client was built
 *  with ("RemoteApiShutdownError ... object can no longer be used").
 *  Lucid captures the wallet per-TxSignBuilder at creation, so a stale
 *  handle inside `prepared` can't just be swapped. Instead: fetch a
 *  live handle (getApi probes and re-enables only if the channel died),
 *  re-select it on the Lucid instance, and re-wrap the built tx via
 *  fromTx() — which binds sign AND submit to the current wallet. */
/**
 * A transaction-building failure in words the person can act on.
 *
 * Lucid's own messages name inputs, lovelace and UTxO dumps. The ones a
 * wallet's owner can fix are translated; anything else passes through.
 */
export function plainTxError(e: unknown): string {
  const msg = String(e instanceof Error ? e.message : e);
  if (/max collateral inputs|cover the required \d+ Lovelace collateral/i.test(msg))
    return "Your wallet needs about 2 ADA in one place to back this transaction. Send yourself 5 ADA as a single payment, wait a minute, and try again.";
  if (/InsufficientBalance|Insufficient (funds|input)|not enough funds/i.test(msg))
    return "Not enough ADA in this wallet to pay the network fee. Add a few ADA and try again.";
  return msg;
}

export async function signAndSubmitPrepared(
  client: BuiltClient,
  prepared: TxSignBuilder,
  getLiveApi: () => Promise<Cip30Api | null>,
  /** Called once the wallet has signed, before the submit. */
  onSigned?: () => void,
): Promise<string> {
  const lucid = client.cfg.lucid;
  const live = await getLiveApi();
  if (live) {
    lucid.selectWallet.fromAPI(
      live as unknown as Parameters<typeof lucid.selectWallet.fromAPI>[0],
    );
  }
  const unsignedCbor = await unsignedCborOf(client, prepared);
  const rebound = lucid.fromTx(unsignedCbor);
  console.log("[submit] requesting wallet signature");
  const signed = await withStepTimeout(
    rebound.sign.withWallet().complete(),
    120_000,
    "wallet signature",
  );
  console.log("[submit] tx signed");
  onSigned?.();
  // Submit through our own Blockfrost provider — the same instance the
  // tx was built against — instead of the wallet's backend. The wallet
  // submits via a different node that can lag a block behind Blockfrost
  // and reject just-created inputs as "unknown UTxO references" (code
  // 3117). That same skew can still race Blockfrost's own node, so
  // retry the transient case a few times before giving up.
  const provider = lucid.config().provider;
  if (!provider) return signed.submit();
  const cbor = signed.toCBOR();
  // The signed tx stays valid until its TTL, and resubmitting the SAME
  // cbor needs no new signature. So on any stale-view rejection (a node
  // that hasn't caught up to our inputs' block — either error dialect,
  // including collateral/value cascades) keep resubmitting until it
  // lands. Only give up — which sends the caller to a rebuild and a
  // fresh signature — when the tx expires, the error is a real one, or
  // 4 minutes pass.
  const ttlRaw = signed.toTransaction().body().ttl();
  const ttlSlot = ttlRaw === undefined ? Number.POSITIVE_INFINITY : Number(ttlRaw);
  const giveUpAt = Date.now() + 240_000;
  // Hold the tx queue (not the caller) until the tx lands in a block,
  // so the next build sees its inputs spent and its change available.
  // Capped so an outage can't wedge the queue forever.
  const holdQueueUntilConfirmed = (hash: string) =>
    extendTxLock(() => awaitConfirmed(lucid, hash));
  // "Node doesn't know these inputs" in either dialect. Individual
  // Blockfrost submit nodes have been observed MINUTES behind their own
  // query API (session-sticky LB), so a rejection from one door says
  // nothing about the other.
  const isMissingInputMsg = (m: string) =>
    /3117|unknown UTxO|BadInputsUTxO|TranslationLogicMissingInput|InsufficientCollateral|IncorrectTotalCollateralField|NoCollateralInputs|Could not submit transaction/i.test(
      m,
    );
  // "All inputs are spent … probably already been included": a duplicate
  // submission of a tx that already reached the chain — a SUCCESS, not a
  // failure. (A 20s timeout on a slow-but-working node makes duplicates
  // routine.) Verify OUR hash is really there; if the inputs were taken
  // by a different tx instead, escalate as BadInputs so the caller
  // rebuilds.
  const resolveAlreadyIncluded = async (msg: string): Promise<string | null> => {
    if (!/already been included|All inputs are spent/i.test(msg)) return null;
    const hash = signed.toHash();
    console.log("[submit] node says already included — verifying", hash.slice(0, 10));
    const found = await awaitConfirmed(lucid, hash, 180_000);
    if (found) {
      console.log("[submit] confirmed: our tx is on-chain");
      return hash;
    }
    throw new Error(
      "BadInputsUTxO: inputs were consumed by a conflicting transaction",
    );
  };
  // Three doors to the mempool, tried in order each round with the SAME
  // signed cbor (never a new signature). The server relay goes first:
  // browser sessions get sticky-routed to a stale Blockfrost submit
  // backend, and the wallet's backend rides the same infrastructure —
  // the lambda's network path has been reliably healthy.
  const doors: Array<[string, () => Promise<string>]> = [
    [
      "server",
      async () => {
        const r = await fetch("/api/tx/submit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ cbor }),
        });
        const j = (await r.json()) as { txHash?: string; error?: string };
        if (!r.ok || !j.txHash) throw new Error(j.error ?? `server submit ${r.status}`);
        return j.txHash;
      },
    ],
    ["provider", () => provider.submitTx(cbor)],
    ["wallet", () => signed.submit()],
  ];
  for (let attempt = 1; ; attempt++) {
    let lastErr: unknown = null;
    for (const [door, submit] of doors) {
      try {
        console.log(`[submit] via ${door} (attempt ${attempt})`);
        const hash = await withStepTimeout(submit(), 25_000, `${door} submit`);
        console.log(`[submit] ${door} accepted the tx`);
        noteSubmitted(hash);
        holdQueueUntilConfirmed(hash);
        return hash;
      } catch (e) {
        lastErr = e;
        const msg = String((e as { message?: string })?.message ?? e);
        const included = await resolveAlreadyIncluded(msg);
        if (included) {
          noteSubmitted(included);
          holdQueueUntilConfirmed(included);
          return included;
        }
        const expired = lucid.currentSlot() > ttlSlot - 2;
        const retriable = isMissingInputMsg(msg) || /timed out|server submit 5/i.test(msg);
        if (!retriable || expired || Date.now() > giveUpAt) throw e;
        console.warn(
          `[submit] ${door} rejected/stalled (attempt ${attempt}):`,
          msg.slice(0, 260),
        );
      }
    }
    if (Date.now() > giveUpAt) throw lastErr;
    const delay = Math.min(5_000 * attempt, 15_000);
    await new Promise((r) => setTimeout(r, delay));
  }
}
