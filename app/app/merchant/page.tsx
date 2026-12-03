"use client";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import QRCode from "qrcode";
import { MINOR_PER_MAJOR, parseQr } from "@qrpay/sdk";
import Link from "next/link";
import { WalletButton } from "../components/WalletButton";
import { CoinSymbol, Stable, StableList, TestnetPill } from "../components/Symbols";
import { RoleGuard } from "../components/RoleGuard";
import {
  buildClient,
  isStaleUtxoError,
  refreshWalletView,
  signAndSubmitPrepared,
  withTxLock,
  bfBase,
  fetchConfig,
  scanTxUrl,
  coinBalances,
  formatUnits,
  type CoinBalance,
  plainTxError,
} from "../lib/client-sdk";
import {
  isDeadChannelError,
  useWalletConnect,
  withWalletKeepAlive,
  type Cip30Api,
} from "../lib/wallet";
import type { WireOrder } from "../lib/wire";
import {
  deskReady,
  eciesKeys,
  ensureEciesKeys,
  maxOrderUsdc,
  merchantProfile,
  onMerchantProfile,
} from "../lib/identity";
import { keriConfig, walletAid } from "../lib/keri";
import { DeskSetup } from "../components/DeskSetup";
import { fiatMajor, fiatSymbol, fiatText } from "../lib/countries";
import { DisputeProof } from "../components/DisputeProof";
import { QuoteBoard } from "../components/QuoteBoard";
import { QuoteDesk } from "../components/QuoteDesk";

/** The spread a buyer pays over the market rate when no quote applies. */
const DEFAULT_SPREAD = 0.02;

/** The merchant-signed actions. Tracked per order so a control only ever
 *  reports its own action — see the `busy` state below. */
type ActKind = "accept" | "complete" | "dispute";

/** Small test orders earn fractions of a cent — a fixed 2-decimal
 *  display floors them to $0.00 and reads as "not working". Show up
 *  to 4 decimals when the value is positive but under a cent. */
function fmtUsd(v: number): string {
  if (v > 0 && v < 0.01) return `$${v.toFixed(4)}`;
  return `$${v.toFixed(2)}`;
}

// Track auto-complete attempts at module scope so a component remount
// does not trigger a second signing attempt for the same order — the
// old wallet API handle would already be invalidated by the extension,
// producing a "RemoteApiShutdownError" that surfaces as the red error
// card on the merchant page.
const AUTO_COMPLETE_ATTEMPTED = new Map<string, number>();

// Cross-lambda meta cache. Vercel's file-based registry doesn't
// propagate across lambda instances, so a poll that hits a "cold"
// lambda gets meta=null for orders another lambda placed. We remember
// the last non-null meta per orderId in-tab so paymentAddress /
// payeeName / txHash pills don't blink when polls bounce.
type MetaFields = Pick<
  WireOrder,
  | "paymentAddress"
  | "payeeName"
  | "buyerConfirmed"
  | "merchantPaid"
  | "placeTxHash"
  | "acceptTxHash"
  | "buyerConfirmedTxHash"
  | "completeTxHash"
>;
const META_CACHE = new Map<string, MetaFields>();
function mergeMeta(o: WireOrder): WireOrder {
  const cached = META_CACHE.get(o.orderId);
  // Fold non-null fields from this response into the cache, and fill
  // any null fields on the response with cached values.
  const next: MetaFields = {
    paymentAddress: o.paymentAddress ?? cached?.paymentAddress ?? null,
    payeeName: o.payeeName ?? cached?.payeeName ?? null,
    buyerConfirmed: o.buyerConfirmed ?? cached?.buyerConfirmed ?? null,
    merchantPaid: o.merchantPaid ?? cached?.merchantPaid ?? null,
    placeTxHash: o.placeTxHash ?? cached?.placeTxHash ?? null,
    acceptTxHash: o.acceptTxHash ?? cached?.acceptTxHash ?? null,
    buyerConfirmedTxHash: o.buyerConfirmedTxHash ?? cached?.buyerConfirmedTxHash ?? null,
    completeTxHash: o.completeTxHash ?? cached?.completeTxHash ?? null,
  };
  META_CACHE.set(o.orderId, next);
  return { ...o, ...next };
}

/**
 * Another desk's accept reached a block first.
 *
 * Its own type because this is not a failure: the order is gone, nothing
 * is wrong with this desk, and nothing needs retrying. Carrying it as a
 * generic error is what produced a thirty-second wait and a node message
 * no merchant could read.
 */
class OrderTakenError extends Error {
  constructor() {
    super("another desk accepted this order first");
    this.name = "OrderTakenError";
  }
}

export default function MerchantPage() {
  return (
    <RoleGuard expects="merchant" connectPrompt={<MerchantOnboarding />}>
      <MerchantInner />
    </RoleGuard>
  );
}

function MerchantInner() {
  const { conn, getApi } = useWalletConnect();
  const [merchantPkh, setMerchantPkh] = useState<string | null>(null);
  /** The currencies this desk said it settles, from its saved corridors (`RAIL:CCY`). */
  const [deskCurrencies, setDeskCurrencies] = useState<Set<string>>(new Set());
  useEffect(() => {
    const read = () =>
      setDeskCurrencies(
        new Set(merchantProfile().corridors.map((c) => c.split(":")[1]).filter(Boolean)),
      );
    read();
    return onMerchantProfile(read);
  }, []);
  /** Whether the board we are looking at was filtered to this desk. */
  const [routed, setRouted] = useState(false);
  /** How many other desks were watching when the board last answered. */
  const [contention, setContention] = useState(0);
  /** Orders another desk won while this one was reaching for them. */
  const [taken, setTaken] = useState<Record<string, boolean>>({});
  /** Age of the board when a chain read failed and we served the last good one. */
  const [staleMs, setStaleMs] = useState(0);
  /** Which order is waiting on a second tap to confirm a dispute. */
  const [confirmDispute, setConfirmDispute] = useState<string | null>(null);

  /**
   * Raising a dispute freezes the escrow and puts a human in the loop, so
   * it asks once. A merchant who meant to tap "I've paid" and hit this
   * instead should not find the trade frozen.
   */
  const escalate = (o: WireOrder) => {
    if (confirmDispute !== o.orderId) {
      setConfirmDispute(o.orderId);
      return;
    }
    setConfirmDispute(null);
    void act("dispute", o);
  };
  const [balance, setBalance] = useState<string | null>(null);
  const [coinBals, setCoinBals] = useState<CoinBalance[] | null>(null);
  const [orders, setOrders] = useState<WireOrder[]>([]);
  /**
   * Which action is in flight per order — not merely that one is.
   *
   * This was a boolean, and every button on the row read it. So while an
   * order was quietly auto-releasing, its dispute button rendered
   * "Freezing…" and told the merchant their escrow was being frozen when
   * nothing of the sort was happening. A control must never narrate an
   * action other than its own.
   */
  const [busy, setBusy] = useState<Record<string, ActKind | undefined>>({});
  const [error, setError] = useState<string | null>(null);
  // True while a tx sits in the wallet waiting for the user's signature —
  // Lace doesn't always auto-open its confirmation window, so we surface
  // a hint telling the merchant where to find the pending request.
  const [awaitingSignature, setAwaitingSignature] = useState(false);
  // Open on arrival when the desk has not been set up, so a new merchant
  // lands on the thing they have to do rather than an empty order board.
  const [deskSetupOpen, setDeskSetupOpen] = useState(false);
  useEffect(() => {
    setDeskSetupOpen(!deskReady());
  }, []);
  const [pendingAccepts, setPendingAccepts] = useState<Record<string, WireOrder>>({});
  const emptyStreak = useRef(0);
  const mountId = useRef(Math.random().toString(36).slice(2, 7));


  useEffect(() => {
    if (!conn) {
      setMerchantPkh(null);
      return;
    }
    let live = true;
    (async () => {
      const { paymentCredentialOf } = await import("@lucid-evolution/lucid");
      if (!live) return;
      setMerchantPkh(paymentCredentialOf(conn.address).hash);
    })();
    return () => {
      live = false;
    };
  }, [conn]);

  useEffect(() => {
    if (!conn) {
      setBalance(null);
      return;
    }
    let live = true;
    // Every coin the escrow accepts, read on the configured chain — see
    // coinBalances.
    const tick = () =>
      coinBalances(conn.address)
        .then((bs) => {
          if (!live || !bs) return;
          setCoinBals(bs);
          setBalance(formatUnits(bs.reduce((a, b) => a + b.units, BigInt(0))));
        })
        .catch(() => {});
    tick();
    const iv = setInterval(tick, 6000);
    return () => {
      live = false;
      clearInterval(iv);
    };
  }, [conn]);

  const load = useCallback(async () => {
    let next: WireOrder[];
    try {
      // Identify the desk so the board can be routed by reputation. The
      // key hash is public — it is on every transaction this wallet has
      // ever signed — so sending it reveals nothing, and omitting it just
      // declines the routing.
      const url = merchantPkh
        ? `/api/orders/list?pkh=${encodeURIComponent(merchantPkh)}`
        : "/api/orders/list";
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok) return;
      const j = (await res.json()) as {
        orders: WireOrder[];
        routed?: boolean;
        contention?: number;
        staleMs?: number;
      };
      setRouted(j.routed === true);
      setContention(j.contention ?? 0);
      setStaleMs(j.staleMs ?? 0);
      next = j.orders.map(mergeMeta);
    } catch {
      return;
    }
    setOrders((prev) => {
      if (next.length === 0 && prev.length > 0) {
        emptyStreak.current += 1;
        if (emptyStreak.current < 3) return prev;
      } else {
        emptyStreak.current = 0;
      }
      // The order's UTxO (txHash) moves with every transaction on it. The
      // buyer sending the shop's QR leaves the status at Accepted, and
      // without it this kept the old order, so the desk read "Waiting for
      // the shop's QR" until something else on the board changed.
      if (
        prev.length === next.length &&
        prev.every(
          (p, i) =>
            p.orderId === next[i].orderId &&
            p.txHash === next[i].txHash &&
            p.status === next[i].status &&
            p.merchantPaid === next[i].merchantPaid,
        )
      ) {
        return prev;
      }
      return next;
    });
  }, [merchantPkh]);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const loop = async () => {
      if (stop) return;
      await load();
      if (stop) return;
      timer = setTimeout(loop, 4000);
    };
    void loop();
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
    };
  }, [load]);

  // Sign accept/complete client-side with connected wallet.
  // `silent` mode (used by auto-complete) suppresses the red error card
  // so a stale-handle failure in the background doesn't scream at the
  // merchant — the next poll will retry via `mine()` if the order still
  // sits past its deadline.
  const act = async (
    kind: ActKind,
    order: WireOrder,
    silent = false,
  ) => {
    if (!conn) {
      if (!silent) setError("Connect a wallet to act as merchant.");
      return;
    }
    // A stale row can outlive the order's accept window (polls keep the
    // last non-empty list for a few beats). Refuse up front instead of
    // building a tx that expires before it can land.
    if (kind === "accept" && order.acceptDeadline < Date.now() + 30_000) {
      if (!silent)
        setError(
          "This order's accept window has expired. It will disappear shortly. Ask the buyer to place a fresh one.",
        );
      return;
    }
    setBusy((b) => ({ ...b, [order.orderId]: kind }));
    if (!silent) setError(null);
    if (kind === "accept") {
      // Claim it before the wallet even opens. If another desk got there
      // first, say so now — the alternative is letting them sign, wait,
      // and be handed a rejected transaction they cannot interpret.
      try {
        const res = await fetch("/api/orders/claim", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ orderId: order.orderId, pkh: merchantPkh }),
        });
        if (res.status === 409) {
          setTaken((t) => ({ ...t, [order.orderId]: true }));
          setBusy((b) => ({ ...b, [order.orderId]: undefined }));
          return;
        }
      } catch {
        // The claim is a courtesy; if it cannot be reached, carry on and
        // let the chain decide as it always did.
      }
      setPendingAccepts((p) => ({
        ...p,
        [order.orderId]: { ...order, status: "Accepted" },
      }));
    }
    console.log(`[merchant] act:${kind} START orderId=${order.orderId.slice(0, 8)}`);
    try {
      const runOnce = async (api: Cip30Api): Promise<string> => {
        console.log(`[merchant] act:${kind} got api, building Lucid client`);
        const t1 = performance.now();
        const client = await buildClient(api, 8);
        console.log(`[merchant] act:${kind} client built in ${Math.round(performance.now() - t1)}ms`);
        if (kind === "accept") {
          // This used to publish 64 random bytes. The field is meant to be
          // the secp256k1 key a buyer encrypts the shop's QR to, so noise
          // here meant nothing could ever be encrypted to us — which is
          // why the address travelled in clear text instead.
          // Derive it from the wallet if this desk has none — a merchant
          // who accepts before anchoring should not dead-end here, and a
          // derived key is the same one they would have anchored.
          const ecies =
            eciesKeys() ?? (await ensureEciesKeys(api, conn!.address));
          if (!ecies)
            throw new Error(
              "Could not derive an encryption key from this wallet. Accepting orders needs one.",
            );
          const merchantPublicKey = ecies.publicKeyHex;
          const { acceptOrder } = await import("@qrpay/sdk");
          if (order.pending) {
            // Registry-only row — the place tx hasn't been indexed yet.
            // Wait for it so findOrderById inside prepare() can see it.
            console.log(`[merchant] act:accept order pending indexing — waiting for chain`);
            await client.waitForStatus(order.orderId, "Placed", {
              timeoutMs: 90_000,
              intervalMs: 3_000,
            });
          }
          // Re-snapshot the wallet's confirmed coins right before
          // building, explicitly excluding everything the place tx
          // consumed (same wallet in these tests) — the address-coins
          // endpoint itself has served >100s-stale answers.
          await refreshWalletView(client.cfg.lucid, order.txHash);
          console.log(`[merchant] act:accept building tx`);
          const t2 = performance.now();
          // The order names the merchant's SIGNIFY AID — the identity
          // whose witnessed key event log carries their anchor, quotes and
          // the attestations rating them. This used to be a key generated
          // on the device: a B-prefix AID with no event log, so the order
          // pointed at an identity with no history and could never count
          // as identity use.
          if (!keriConfig())
            throw new Error(
              "Identity isn't configured on this server (NEXT_PUBLIC_KERIA_URL). Orders must name a KERI identity. Locally, run pnpm keria:up.",
            );
          const { paymentCredentialOf } = await import("@lucid-evolution/lucid");
          const merchantAid = await walletAid(
            api,
            conn!.address,
            "merchant",
            paymentCredentialOf(conn!.address).hash,
          );
          const prepared = await acceptOrder(client).prepare({
            orderId: order.orderId,
            merchantPublicKey,
            merchantAid,
            maxOrderUsdc: maxOrderUsdc(),
          });
          console.log(`[merchant] act:accept build done in ${Math.round(performance.now() - t2)}ms`, prepared.isOk() ? "OK" : "ERR");
          if (prepared.isErr()) throw new Error(extractErr(prepared.error));
          // Sign through a revalidated handle — the 30s+ build above is
          // exactly long enough for Chrome to idle-kill the wallet's
          // service worker, so the handle the client was built with may
          // be dead by now.
          console.log(`[merchant] act:accept signing + submitting`);
          setAwaitingSignature(true);
          const txHash = await signAndSubmitPrepared(client, prepared.value, getApi, () => setAwaitingSignature(false));
          console.log(`[merchant] act:accept submitted`);
          return txHash;
        }
        if (kind === "dispute") {
          // The merchant has sent the fiat and the buyer is not confirming.
          // Freezing the escrow stops the buyer refunding themselves after
          // the complete deadline, and hands it to an admin.
          const { raiseDispute } = await import("@qrpay/sdk");
          console.log(`[merchant] act:dispute building tx`);
          const prepared = await raiseDispute(client).prepare({
            orderId: order.orderId,
          });
          if (prepared.isErr()) throw new Error(extractErr(prepared.error));
          setAwaitingSignature(true);
          return await signAndSubmitPrepared(client, prepared.value, getApi, () => setAwaitingSignature(false));
        }
        const { complete } = await import("@qrpay/sdk");
        console.log(`[merchant] act:complete building tx`);
        const prepared = await complete(client).prepare({ orderId: order.orderId });
        if (prepared.isErr()) throw new Error(extractErr(prepared.error));
        console.log(`[merchant] act:complete signing + submitting`);
        setAwaitingSignature(true);
        return await signAndSubmitPrepared(client, prepared.value, getApi, () => setAwaitingSignature(false));
      };
      const sign = async (): Promise<string> => {
        console.log(`[merchant] act:${kind} calling getApi`);
        const api = await getApi();
        if (!api) throw new Error("Wallet unavailable");
        try {
          return await withWalletKeepAlive(api, () => runOnce(api));
        } catch (e) {
          // The extension worker died mid-flow and took the api handle
          // with it. Open a fresh channel and retry the whole build+sign
          // once — the tx was never submitted, so a rebuild is safe.
          if (!isDeadChannelError(e)) throw e;
          console.warn(
            `[merchant] act:${kind} wallet channel died mid-flow — refreshing handle, retrying once`,
          );
          const fresh = await getApi({ fresh: true });
          if (!fresh) throw e;
          return await withWalletKeepAlive(fresh, () => runOnce(fresh));
        }
      };
      // Serialize wallet txs (a click racing the auto-complete timer
      // must not build from the same UTxO snapshot), and on a stale-
      // UTxO rejection wait one block and rebuild fresh once.
      const txHash = await withTxLock(async () => {
        try {
          return await sign();
        } catch (e) {
          // On ACCEPT a spent input means another desk took the order, not
          // a stale coin set. Retrying waits 30 seconds to fail a second
          // time, so this reads it for what it is.
          if (kind === "accept" && isStaleUtxoError(e))
            throw new OrderTakenError();
          if (!isStaleUtxoError(e)) throw e;
          console.warn(
            `[merchant] act:${kind} built on stale UTxOs — waiting 30s for chain to settle, rebuilding`,
          );
          await new Promise((r) => setTimeout(r, 30_000));
          return await sign();
        }
      });
      console.log(`[merchant] act:${kind} SUCCESS txHash=${txHash.slice(0, 10)}…`);
      // Nothing to record. Each transaction's CIP-20 tag names its own
      // step and order, so the desk, the buyer's screen and the public
      // dashboard all read a trade's history off the chain rather than
      // from whatever a sequence of writes left in a blob store.
      setTimeout(load, 2500);
    } catch (e) {
      if (kind === "accept") {
        setPendingAccepts((p) => {
          const { [order.orderId]: _, ...rest } = p;
          return rest;
        });
      }
      if (e instanceof OrderTakenError) {
        setTaken((t) => ({ ...t, [order.orderId]: true }));
        setTimeout(load, 1500);
        return;
      }
      const msg = String(e instanceof Error ? e.message : e);
      if (silent) {
        // Auto-complete failure — log but don't spam the user with a red
        // card. The order stays in AUTO_COMPLETE_ATTEMPTED so we don't
        // pop the wallet again on every poll. Refresh to retry manually.
        console.warn("[merchant] auto-complete failed:", msg);
      } else {
        setError(plainTxError(msg));
      }
    } finally {
      if (kind === "accept" && merchantPkh)
        void fetch("/api/orders/claim", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            orderId: order.orderId,
            pkh: merchantPkh,
            release: true,
          }),
        }).catch(() => {});
      setAwaitingSignature(false);
      setBusy((b) => ({ ...b, [order.orderId]: undefined }));
    }
  };

  const markMerchantPaid = async (orderId: string) => {
    setError(null);
    // Optimistic-first: flip the card to "waiting for buyer" on the
    // FIRST press, then land the flag server-side with retries in the
    // background. Registry writes can be slow or race across lambdas —
    // a press must never look like a no-op.
    const paidAt = Date.now();
    const before = META_CACHE.get(orderId);
    const seed = (merchantPaid: number | null) => {
      META_CACHE.set(orderId, {
        paymentAddress: before?.paymentAddress ?? null,
        payeeName: before?.payeeName ?? null,
        buyerConfirmed: before?.buyerConfirmed ?? null,
        merchantPaid,
        placeTxHash: before?.placeTxHash ?? null,
        acceptTxHash: before?.acceptTxHash ?? null,
        buyerConfirmedTxHash: before?.buyerConfirmedTxHash ?? null,
        completeTxHash: before?.completeTxHash ?? null,
      });
      setOrders((prev) =>
        prev.map((o) => (o.orderId === orderId ? { ...o, merchantPaid } : o)),
      );
      // The row on screen may be the optimistic accept snapshot (the
      // chain hasn't confirmed the accept yet) — patch it too, or the
      // button visibly ignores the press.
      setPendingAccepts((p) =>
        p[orderId] ? { ...p, [orderId]: { ...p[orderId], merchantPaid } } : p,
      );
    };
    seed(paidAt);
    for (let attempt = 1; attempt <= 3; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      try {
        const res = await fetch("/api/orders/merchant-paid", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ orderId }),
          signal: controller.signal,
        });
        clearTimeout(timeout);
        if (res.ok) {
          console.log(`[merchant-paid] recorded (attempt ${attempt})`);
          void load();
          return;
        }
        console.warn(`[merchant-paid] attempt ${attempt}: status ${res.status}`);
      } catch (e) {
        clearTimeout(timeout);
        console.warn(`[merchant-paid] attempt ${attempt} failed:`, e);
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    // Every attempt failed — revert so the buyer isn't left waiting on a
    // flag that never landed.
    seed(before?.merchantPaid ?? null);
    setError("Couldn't record ‘I’ve paid’. Check your connection and press once more.");
  };

  /**
   * Derive this desk's decryption key again, with one wallet signature.
   *
   * The key is derived from the wallet so that a cleared browser, or a
   * different one, can recover it, but nothing offered the recovery: an
   * order accepted in one browser and opened in another showed "this
   * browser won't give us the decryption key" and no way forward.
   */
  const unlockKeys = async (): Promise<boolean> => {
    try {
      const api = await getApi();
      if (!api || !conn) return false;
      return (await ensureEciesKeys(api, conn.address)) !== null;
    } catch {
      return false;
    }
  };

  // Merge optimistic accepts with authoritative on-chain data
  const orderMap = new Map<string, WireOrder>();
  for (const o of orders) orderMap.set(o.orderId, o);
  for (const [id, o] of Object.entries(pendingAccepts)) {
    const existing = orderMap.get(id);
    if (!existing || existing.status === "Placed") orderMap.set(id, o);
  }
  const all = [...orderMap.values()];
  // Filter accepted/paid to orders this merchant accepted (or that don't yet
  // have a merchant assigned).
  // Until we've derived our own pkh, don't render accepted/paid rows —
  // otherwise other merchants' orders would flash in for one tick and
  // then filter out, which reads as the whole section "appearing and
  // disappearing".
  const mine = (o: WireOrder) =>
    !!merchantPkh && (!o.merchant || o.merchant === merchantPkh);
  // A wallet's own orders are not offered to it: the escrow refuses a
  // merchant who is the order's buyer, and the desk used to list them with
  // an Accept button anyway.
  // Nor is an order in a currency this desk did not say it settles: a
  // desk in Mumbai that accepts a baht order cannot pay the shop, and the
  // buyer waits out the whole window for nothing.
  const placed = all.filter(
    (o) =>
      o.status === "Placed" &&
      !o.acceptTxHash &&
      o.user !== merchantPkh &&
      (deskCurrencies.size === 0 || deskCurrencies.has(o.fiatCurrency)),
  );

  // Orders this merchant is holding and still owes the shop payment on.
  //
  // The old filter also excluded anything with `buyerConfirmed` set and
  // grafted a 60-second dispute deadline onto it. Both were artefacts of
  // the four-transaction flow, where a buyer's confirmation left the order
  // on chain for a merchant to claim afterwards. Since ConfirmAndRelease,
  // a buyer's confirmation IS the payout: the order leaves the script in
  // the same transaction, so there is no confirmed-but-unclaimed state to
  // model and no window to count down.
  const accepted = all.filter(
    (o) =>
      (o.status === "Accepted" || (o.status === "Placed" && o.acceptTxHash)) &&
      mine(o),
  );

  // The fallback path: this merchant marked the fiat sent and the buyer
  // never confirmed. Claimable once the dispute window in the datum
  // closes — 15 minutes at the earliest, which the validator enforces.
  const paid = all.filter((o) => o.status === "Paid" && mine(o));

  // Frozen by either side. Nothing either of them can do until an admin
  // rules on it, so the row exists to say exactly that.
  const disputed = all.filter((o) => o.status === "Disputed" && mine(o));

  // Clean up optimistic accepts once on-chain confirms
  useEffect(() => {
    const confirmed = new Set(
      orders.filter((o) => o.status !== "Placed").map((o) => o.orderId),
    );
    setPendingAccepts((p) => {
      let changed = false;
      const next: typeof p = {};
      for (const [id, o] of Object.entries(p)) {
        if (confirmed.has(id)) {
          changed = true;
          continue;
        }
        next[id] = o;
      }
      return changed ? next : p;
    });
  }, [orders]);

  // Fallback release for an order the USER never confirmed.
  //
  // The happy path no longer reaches here at all: ConfirmAndRelease pays
  // the merchant inside the user's own confirmation. An order sitting in
  // Paid past its dispute deadline means the MERCHANT marked it paid and
  // the user went quiet — so the merchant claims it, signing from their
  // own wallet. There is no server key left to do it for them.
  //
  // Runs on a REAL 3s clock: an effect keyed on the order list only
  // re-fires when the list changes, and a countdown ending is not a list
  // change. One attempt per order per 20s so a lingering row cannot pop
  // the wallet repeatedly.
  const paidRef = useRef<WireOrder[]>([]);
  useEffect(() => {
    paidRef.current = paid;
  }, [paid]);
  const actRef = useRef(act);
  actRef.current = act;
  useEffect(() => {
    const iv = setInterval(() => {
      const now = Date.now();
      for (const o of paidRef.current) {
        if (now <= o.disputeDeadline + 1_000) continue;
        if (o.completeTxHash) continue;
        const last = AUTO_COMPLETE_ATTEMPTED.get(o.orderId) ?? 0;
        if (now - last < 20_000) continue;
        AUTO_COMPLETE_ATTEMPTED.set(o.orderId, now);
        // silent: a stale-handle failure in the background should not
        // throw a red card at the merchant — the next tick retries.
        void actRef.current("complete", o, true);
      }
    }, 3_000);
    return () => clearInterval(iv);
  }, []);

  // Earnings roll in from BOTH mid-flight orders (on-chain) and settled
  // orders (registry entries whose UTXO is gone). We poll a per-merchant
  // endpoint that merges the two, keyed by the merchant's pkh.
  const [merchantOrders, setMerchantOrders] = useState<
    Array<{
      orderId: string;
      fiatAmount: string;
      fiatCurrency: string;
      usdcAmount: string;
      status: string;
      outcome: string | null;
    }>
  >([]);
  useEffect(() => {
    if (!merchantPkh) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      if (stop) return;
      try {
        const r = await fetch(`/api/orders/merchant-mine?pkh=${merchantPkh}`);
        if (stop || !r.ok) return;
        const d = await r.json();
        if (stop) return;
        setMerchantOrders((prev) => {
          const next = d.orders as typeof prev;
          if (
            prev.length === next.length &&
            prev.every(
              (p, i) =>
                p.orderId === next[i].orderId &&
                p.usdcAmount === next[i].usdcAmount &&
                p.outcome === next[i].outcome,
            )
          ) {
            return prev;
          }
          return next;
        });
      } catch {
        /* ignore */
      } finally {
        if (!stop) timer = setTimeout(tick, 6000);
      }
    };
    void tick();
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
    };
  }, [merchantPkh]);

  // What this desk has moved and made: orders it holds now, and orders
  // that paid it out. A refund, a reclaim or a ruling (whose direction the
  // history does not say) earned it nothing, so none of those count. In
  // stablecoin, which is what the merchant is paid in, rather than fiat at
  // a fixed exchange rate as before.
  const earnings = useMemo(() => {
    const counted = merchantOrders.filter((o) =>
      o.status === "Settled" ? o.outcome === "released" || o.outcome === "completed" : true,
    );
    const routed = counted.reduce((a, o) => a + Number(o.usdcAmount) / 1_000_000, 0);
    return {
      count: counted.length,
      routed,
      // The buyer paid the spread on top of the market rate.
      spread: (routed * DEFAULT_SPREAD) / (1 + DEFAULT_SPREAD),
    };
  }, [merchantOrders]);

  return (
    <main className="flex-1 flex flex-col">
      {/* Nav */}
      <header className="border-b border-[color:var(--border)] px-6 py-4 flex items-center justify-between">
        <div className="flex items-center gap-6">
          <div className="flex items-baseline gap-2">
            <Link href="/" className="font-semibold tracking-tight text-lg">
              anyqr
            </Link>
            <span className="text-xs text-[color:var(--text-muted)] whitespace-nowrap">
              By SyncAI.network
            </span>
          </div>
          <nav className="hidden sm:flex items-center gap-1 text-sm">
            <span className="px-3 py-1.5 bg-[color:var(--surface-alt)] rounded">
              Merchant
            </span>
          </nav>
          <TestnetPill className="hidden sm:inline-flex" />
        </div>
        <WalletButton />
      </header>

      <div className="flex-1 max-w-3xl w-full mx-auto px-6 py-8">
        {/* RoleGuard guarantees `conn` is set by the time we get here. */}
        <div className="mb-10 flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 border-b border-[color:var(--border-soft)] pb-6">
            <div>
              <div className="eyebrow mb-1">Merchant balance</div>
              <div className="flex items-baseline gap-2">
                <span className="display text-4xl leading-none">
                  {balance ?? "…"}
                </span>
                <span className="text-sm text-[color:var(--text-muted)]">
                  {coinBals && coinBals.length > 1 ? "in stablecoins" : <Stable />}
                </span>
              </div>
              {coinBals && coinBals.length > 1 && (
                <div className="mt-1 text-xs font-mono text-[color:var(--text-muted)]">
                  {coinBals.map((c) => `${c.symbol} ${formatUnits(c.units)}`).join(" · ")}
                </div>
              )}
            </div>
            <div className="flex gap-6 text-sm">
              <div>
                <div className="eyebrow mb-1">Orders</div>
                <div className="font-mono text-[color:var(--text)]">
                  {earnings.count}
                </div>
              </div>
              <div>
                <div className="eyebrow mb-1">Routed</div>
                <div className="font-mono text-[color:var(--text)]">
                  {fmtUsd(earnings.routed)}
                </div>
              </div>
              <div>
                <div className="eyebrow mb-1">Earnings 2%</div>
                <div className="font-mono text-[color:var(--accent-strong)]">
                  {fmtUsd(earnings.spread)}
                </div>
              </div>
            </div>
          </div>

        {error && (
          <div className="card mb-4 border-[color:var(--warning)] text-[color:var(--warning)] text-sm break-all">
            {error}
          </div>
        )}

        {awaitingSignature && (
          <div className="card mb-4 text-sm">
            Waiting for your wallet&apos;s signature. If no wallet window
            appeared, click your wallet&apos;s icon in the browser toolbar:
            the request is waiting there.
          </div>
        )}

        {/* A merchant configures their own desk — we provision nothing.
            Shown collapsed once it is complete so it stops competing with
            the order sections for attention. */}
        {deskSetupOpen ? (
          <DeskSetup onReady={() => setDeskSetupOpen(false)} />
        ) : (
          <button
            type="button"
            onClick={() => setDeskSetupOpen(true)}
            className="text-xs text-[color:var(--text-muted)] hover:text-[color:var(--text)] underline mb-6"
          >
            Your desk settings
          </button>
        )}

        <QuoteDesk />

        <QuoteBoard />

        {/* Said out loud. A desk acting on a board that could not be
            refreshed should know that, rather than read it as current. */}
        {staleMs > 0 && (
          <div className="text-xs text-[color:var(--warning)] mb-3">
            Could not reach the chain just now. Showing the board from{" "}
            {Math.round(staleMs / 1000)}s ago. Retrying.
          </div>
        )}

        <Section title="Waiting for someone to accept" count={placed.length}>
          {placed.length === 0 && (
            <EmptyRow
              text={
                !routed
                  ? "Nothing incoming right now."
                  : contention === 0
                    ? // No other desk is watching, so nothing is being held
                      // back from this one. Saying otherwise would have a
                      // merchant waiting for orders that are not coming.
                      "Nothing incoming right now. You are the only desk watching, so anything placed reaches you straight away."
                    : `Nothing for this desk yet. ${contention} other desk${contention === 1 ? " is" : "s are"} watching, and new orders go to desks with more settled trades first. This one reaches you within a couple of minutes, or sooner as your record grows.`
              }
            />
          )}
          {placed.map((o) => (
            <OrderRow key={o.orderId} o={o}>
              {taken[o.orderId] ? (
                // Not an error state. Another desk was quicker, the order
                // is gone, and there is nothing for this merchant to do
                // or retry — so it says that and stops offering a button.
                <span className="text-xs text-[color:var(--text-muted)]">
                  Taken by another desk
                </span>
              ) : (
                <button
                  onClick={() => act("accept", o)}
                  disabled={!!busy[o.orderId] || !conn}
                  className="btn btn-primary"
                >
                  {busy[o.orderId] === "accept" ? "Accepting…" : "Accept"}
                </button>
              )}
            </OrderRow>
          ))}
        </Section>

        <Section title="Pay the shop now" count={accepted.length}>
          {accepted.length === 0 && (
            <EmptyRow text="Orders you've accepted appear here." />
          )}
          {accepted.map((o) => (
            <PayCard
              key={o.orderId}
              o={o}
              busy={busy[o.orderId]}
              onMarkPaid={() => markMerchantPaid(o.orderId)}
              onEscalate={() => escalate(o)}
              confirming={confirmDispute === o.orderId}
              onUnlock={unlockKeys}
            />
          ))}
        </Section>

        <Section title="Marked paid, waiting out the window" count={paid.length}>
          {paid.length === 0 && (
            <EmptyRow text="A buyer who confirms releases your stablecoins straight away. Nothing lands here unless they go quiet." />
          )}
          {paid.map((o) => (
            <OrderRow key={o.orderId} o={o}>
              <CompleteButton o={o} />
              <button
                onClick={() => escalate(o)}
                disabled={!!busy[o.orderId] || !conn}
                className="text-xs underline text-[color:var(--warning)] hover:opacity-80 disabled:opacity-50"
                title="Freeze the escrow so the buyer cannot refund themselves, and hand it to an admin"
              >
                {busy[o.orderId] === "dispute"
                  ? "Freezing…"
                  : confirmDispute === o.orderId
                    ? "Tap again to freeze this trade"
                    : "Something's wrong"}
              </button>
            </OrderRow>
          ))}
        </Section>

        <Section title="Disputed, awaiting the resolvers" count={disputed.length}>
          {disputed.length === 0 && (
            <EmptyRow text="Nothing is frozen." />
          )}
          {disputed.map((o) => (
            <Fragment key={o.orderId}>
              <OrderRow o={o}>
                <span className="text-xs text-[color:var(--text-muted)]">
                  Frozen. The resolvers decide. Neither side can move it.
                </span>
              </OrderRow>
              {conn && <DisputeProof o={o} address={conn.address} getApi={getApi} />}
            </Fragment>
          ))}
        </Section>
      </div>
    </main>
  );
}

function MerchantOnboarding() {
  return (
    <div className="mb-8">
      <div className="eyebrow mb-3">Become a merchant</div>
      <h1 className="display text-4xl leading-tight mb-3">
        Earn 2% on every trade you settle
      </h1>
      <p className="text-[color:var(--text-muted)] mb-8 max-w-lg">
        Merchants provide the local cash side of anyqr. You bridge stablecoin buyers
        to the real world by paying their QR codes from your bank account.
      </p>

      <ol className="flex flex-col gap-4 mb-8">
        <Step
          n={1}
          title="Connect your Cardano wallet"
          body="This becomes your merchant identity. Your earnings land here directly."
        />
        <Step
          n={2}
          title="Accept incoming orders"
          body="A buyer somewhere scanned a shop's QR code. You tap Accept to claim their order."
        />
        <Step
          n={3}
          title="Pay the shop from your bank"
          body="Use your normal banking app to send the fiat. The QR to scan is shown to you here."
        />
        <Step
          n={4}
          title="Get paid the moment they confirm"
          body="When the buyer confirms the cash arrived, that same transaction pays you: no claim step, no waiting window. If they go quiet, you mark it paid yourself and claim after a 15 minute dispute window."
        />
      </ol>

      <div className="card mb-6">
        <div className="eyebrow mb-2">The economics</div>
        <div className="text-sm text-[color:var(--text-muted)] mb-3">
          The buyer pays a 2% spread on top of the live market rate, quoted
          before they sign. That spread is your profit for fronting the fiat.
        </div>
        <div className="text-sm font-mono">
          Example: a buyer scans a ₹500 QR
          <br />
          You pay ₹500 to the shop from your bank
          <br />
          You receive the ₹500 in the buyer&apos;s stablecoin (<StableList />) at the live rate, plus 2%
          <br />
          Your profit ≈ 2% of the order, every trade
        </div>
      </div>

      <div className="text-sm text-[color:var(--text-muted)]">
        Connect a wallet in the top right to start.
      </div>
    </div>
  );
}

function Step({ n, title, body }: { n: number; title: string; body: string }) {
  return (
    <li className="flex gap-4">
      <div className="w-8 h-8 shrink-0 rounded-full bg-[color:var(--accent)] border border-[color:var(--border)] flex items-center justify-center font-semibold text-sm">
        {n}
      </div>
      <div className="flex-1">
        <div className="font-medium mb-1">{title}</div>
        <div className="text-sm text-[color:var(--text-muted)]">{body}</div>
      </div>
    </li>
  );
}

function extractErr(err: unknown): string {
  const inner = (err as { cause?: { cause?: { failure?: { cause?: string } } } })
    ?.cause?.cause?.failure?.cause;
  if (typeof inner === "string") return inner;
  const msg = (err as { message?: string })?.message;
  return msg ?? JSON.stringify(err);
}

function Section({
  title,
  count,
  children,
}: {
  title: string;
  count: number;
  children: React.ReactNode;
}) {
  return (
    <section className="mb-8">
      <div className="flex items-baseline justify-between mb-3">
        <h2 className="display text-2xl">{title}</h2>
        <span className="text-xs text-[color:var(--text-muted)]">
          {count} {count === 1 ? "order" : "orders"}
        </span>
      </div>
      <ul className="flex flex-col gap-3">{children}</ul>
    </section>
  );
}

function EmptyRow({ text }: { text: string }) {
  return (
    <li className="card-flat text-sm text-[color:var(--text-muted)]">{text}</li>
  );
}

function OrderRow({ o, children }: { o: WireOrder; children: React.ReactNode }) {
  const usdc = (Number(o.usdcAmount) / 1_000_000).toFixed(3);
  const fiat = fiatText(o.fiatAmount, o.fiatCurrency);
  const ccySymbol = fiatSymbol(o.fiatCurrency);
  return (
    <li className="card-flat flex items-center gap-4">
      <div className="w-11 h-11 rounded-full bg-[color:var(--accent-soft)] border border-[color:var(--accent)] flex items-center justify-center text-[color:var(--accent-strong)] font-mono text-xs">
        {o.orderId.slice(0, 4)}
      </div>
      <div className="flex-1 min-w-0">
        <div className="text-sm font-medium">
          {ccySymbol}{fiat}{" "}
          <span className="text-[color:var(--text-muted)]">/ {usdc} <CoinSymbol coin={o.stablecoin} /></span>
        </div>
        <div className="text-xs text-[color:var(--text-muted)] font-mono truncate flex items-center gap-2">
          <span>#{o.orderId.slice(0, 8)}</span>
          <TxHashes o={o} />
        </div>
      </div>
      <div className="shrink-0">{children}</div>
    </li>
  );
}

function TxHashes({ o }: { o: WireOrder }) {
  const items = [
    { tag: "place", hash: o.placeTxHash },
    { tag: "accept", hash: o.acceptTxHash },
    { tag: "paid", hash: o.buyerConfirmedTxHash },
    { tag: "complete", hash: o.completeTxHash },
  ].filter((x) => x.hash);
  if (items.length === 0) return null;
  return (
    <>
      {items.map((x) => (
        <a
          key={x.tag}
          href={scanTxUrl(x.hash) ?? undefined}
          target="_blank"
          rel="noopener"
          className="text-[color:var(--text-faint)] hover:text-[color:var(--accent-strong)] underline decoration-dotted"
          title={`${x.tag}: ${x.hash}`}
        >
          {x.tag}↗
        </a>
      ))}
    </>
  );
}

function CompleteButton({ o }: { o: WireOrder }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const iv = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(iv);
  }, []);
  const ready = now > o.disputeDeadline;
  const secsLeft = Math.max(0, Math.ceil((o.disputeDeadline - now) / 1000));
  const usdc = (Number(o.usdcAmount) / 1_000_000).toFixed(3);
  if (!ready) {
    const mm = Math.floor(secsLeft / 60);
    const ss = (secsLeft % 60).toString().padStart(2, "0");
    return (
      <div className="text-right">
        <div className="text-xs text-[color:var(--text-muted)]">
          Funds release in
        </div>
        <div className="font-mono text-base font-medium">
          {mm}:{ss}
        </div>
        <div className="text-xs text-[color:var(--accent-strong)] mt-0.5">
          +{usdc} <CoinSymbol coin={o.stablecoin} />
        </div>
      </div>
    );
  }
  if (o.completeTxHash) {
    return (
      <div className="text-right">
        <a
          href={scanTxUrl(o.completeTxHash) ?? undefined}
          target="_blank"
          rel="noopener"
          className="text-sm font-medium text-[color:var(--accent-strong)] hover:underline"
        >
          Released ✓
        </a>
        <div className="text-xs text-[color:var(--accent-strong)] mt-0.5">
          +{usdc} <CoinSymbol coin={o.stablecoin} />
        </div>
      </div>
    );
  }
  return (
    <div className="text-right">
      <div className="inline-flex items-center gap-2 text-sm text-[color:var(--text-muted)]">
        <span className="inline-block w-3.5 h-3.5 rounded-full border-2 border-current border-t-transparent animate-spin" />
        Releasing…
      </div>
      <div className="text-xs text-[color:var(--accent-strong)] mt-0.5">
        +{usdc} <CoinSymbol coin={o.stablecoin} />
      </div>
    </div>
  );
}

function PayCard({
  o,
  busy,
  onMarkPaid,
  onEscalate,
  confirming,
  onUnlock,
}: {
  o: WireOrder;
  /** The action in flight on this order, if any — never a bare flag,
   *  so no control here can narrate another control's action. */
  busy: ActKind | undefined;
  onMarkPaid: () => void;
  /** Raise a dispute from here. The contract allows it from Accepted as
   *  well as Paid, by either side — a merchant who has sent the cash and
   *  cannot get a confirmation needs the same recourse the buyer has. */
  onEscalate: () => void;
  /** Second tap pending: the label says what will happen. */
  confirming: boolean;
  /** Derive the desk's decryption key from the wallet; true when it is held. */
  onUnlock: () => Promise<boolean>;
}) {
  const usdc = (Number(o.usdcAmount) / 1_000_000).toFixed(3);
  const fiat = fiatText(o.fiatAmount, o.fiatCurrency);
  const ccySymbol = fiatSymbol(o.fiatCurrency);
  /**
   * The shop's address, decrypted.
   *
   * It arrives on chain as ECIES ciphertext in the order's datum, encrypted
   * to the key this desk published when it accepted. Only this browser can
   * read it, and Poly1305 means a tampered ciphertext fails here rather
   * than resolving to an address we might pay.
   *
   * `o.paymentAddress` is the legacy plaintext path and is only used when
   * the datum carries no ciphertext — an order placed before the buyer
   * pushed one, or by an older client.
   */
  const [address, setAddress] = useState<string | null>(null);
  const [addressError, setAddressError] = useState<string | null>(null);
  /** This browser holds no key yet: one wallet signature derives it. */
  const [locked, setLocked] = useState(false);
  const [unlocking, setUnlocking] = useState(false);
  /** Bumped when the key arrives, so the decryption below runs again. */
  const [keyTick, setKeyTick] = useState(0);
  useEffect(() => {
    let live = true;
    if (!o.encryptedPaymentAddr) {
      setAddress(o.paymentAddress ?? null);
      setAddressError(null);
      return;
    }
    const keys = eciesKeys();
    if (!keys) {
      setLocked(true);
      setAddressError("This browser doesn't hold your desk's key yet.");
      return;
    }
    setLocked(false);
    void import("@qrpay/sdk")
      .then(({ decryptAsMerchant }) =>
        decryptAsMerchant(o.encryptedPaymentAddr, keys.secretKeyHex),
      )
      .then((plain) => {
        if (!live) return;
        setAddress(plain);
        setAddressError(null);
      })
      .catch(() => {
        if (!live) return;
        setAddress(null);
        setAddressError(
          "Couldn't decrypt the shop's address. It wasn't encrypted to this device's key. Don't pay this order.",
        );
      });
    return () => {
      live = false;
    };
  }, [o.encryptedPaymentAddr, o.paymentAddress, keyTick]);

  /**
   * What the merchant scans to pay the shop.
   *
   * From a UPI link the buyer sends the shop's VPA and the code is rebuilt
   * from it, with the amount filled in. From any other code the buyer sends
   * the shop's own QR payload and it is shown exactly as scanned: those
   * codes are paid by scanning, and a bank app reads the scheme's fields
   * itself, so nothing here has to guess which one names the payee. This
   * used to build a `upi://` link for every rail, which no bank outside
   * India reads.
   */
  const shopQr = useMemo(() => {
    if (address == null) return null;
    const parsed = parseQr(address);
    return parsed && parsed.payBy === "scan" ? parsed : null;
  }, [address]);
  const isUpi = !shopQr && o.fiatCurrency === "INR";
  const payee = shopQr?.paymentAddress ?? address ?? o.paymentAddress ?? null;
  const payeeName = shopQr?.payeeName ?? o.payeeName;
  const qrText =
    address == null
      ? null
      : shopQr
        ? shopQr.raw
        : isUpi
          ? `upi://pay?pa=${encodeURIComponent(address)}${
              o.payeeName ? `&pn=${encodeURIComponent(o.payeeName)}` : ""
            }&am=${fiatMajor(o.fiatAmount, o.fiatCurrency).toFixed(2)}&cu=${o.fiatCurrency}`
          : null;

  /**
   * A code that fixes its own amount, for a different amount than the order.
   * The bank app will charge what the code says, so paying it leaves the
   * merchant out of pocket or the shop short. Only checked where a scheme
   * rule read the code: elsewhere tag 54's units are not known.
   */
  const codeAmount =
    shopQr?.confidence === "verified" && shopQr.amount !== undefined
      ? Math.round(shopQr.amount * (MINOR_PER_MAJOR[o.fiatCurrency] ?? 100))
      : null;
  const amountMismatch = codeAmount !== null && codeAmount !== Number(o.fiatAmount);

  /**
   * How the code is drawn, and how large it is on screen (CSS pixels).
   *
   * A rebuilt UPI link is short and is drawn as it always was. A shop's
   * own code can run to nearly 500 characters (Colombia's carry a hash and
   * a transaction id), which makes a dense code, so every module is a
   * whole number of pixels: four on screen, eight in the image. Asking the
   * library for a width instead gave modules of uneven size, and a
   * 483-character code drawn that way would not decode at all. Long codes
   * also take the lightest error correction, since a screen does not smudge.
   */
  const qrDraw = useMemo(() => {
    if (!qrText) return null;
    if (!shopQr) return { size: 224, opts: { width: 220, margin: 1 } as const };
    const errorCorrectionLevel = qrText.length > 300 ? ("L" as const) : ("M" as const);
    try {
      const modules = QRCode.create(qrText, { errorCorrectionLevel }).modules.size + 2 * 2;
      return { size: modules * 4, opts: { scale: 8, margin: 2, errorCorrectionLevel } as const };
    } catch {
      return null; // longer than a QR code can hold
    }
  }, [qrText, shopQr]);
  const qrSize = qrDraw?.size ?? 224;
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!qrText || !qrDraw) {
      setDataUrl(null);
      return;
    }
    QRCode.toDataURL(qrText, qrDraw.opts)
      .then(setDataUrl)
      .catch(() => setDataUrl(null));
  }, [qrText, qrDraw]);

  return (
    <li className="card-flat flex flex-col sm:flex-row gap-5 items-start">
      <div className="w-full sm:w-auto flex justify-center">
        {dataUrl ? (
          <img
            src={dataUrl}
            alt={shopQr ? `${shopQr.rail} QR` : "UPI QR"}
            style={{ width: qrSize, height: qrSize }}
            className="max-w-full rounded-lg border border-[color:var(--border-soft)]"
          />
        ) : (
          <div className="w-56 h-56 rounded-lg border border-dashed border-[color:var(--border-soft)] flex items-center justify-center text-xs text-center p-4">
            {addressError ? (
              <span className="flex flex-col items-center gap-3">
                <span className="text-[color:var(--warning)]">{addressError}</span>
                {locked && (
                  <button
                    onClick={async () => {
                      setUnlocking(true);
                      const ok = await onUnlock();
                      setUnlocking(false);
                      if (ok) setKeyTick((t) => t + 1);
                    }}
                    disabled={unlocking}
                    className="btn btn-primary text-xs px-3 py-1.5 disabled:opacity-50"
                  >
                    {unlocking ? "Check your wallet…" : "Unlock with my wallet"}
                  </button>
                )}
              </span>
            ) : (
              <span className="text-[color:var(--text-muted)]">
                Waiting for the buyer to send the shop&rsquo;s QR
              </span>
            )}
          </div>
        )}
      </div>
      <div className="flex-1 min-w-0">
        <div className="eyebrow mb-1">Pay this now</div>
        <div className="display text-3xl mb-1">
          {ccySymbol}{fiat}
        </div>
        <div className="text-xs text-[color:var(--text-muted)] mb-3">
          You'll receive{" "}
          {/* The escrow pays anyqr's fee out of the order at release. */}
          {((Number(o.usdcAmount) * (1 - (o.feeBps ?? 0) / 10_000)) / 1_000_000).toFixed(3)}{" "}
          <CoinSymbol coin={o.stablecoin} /> once buyer confirms
        </div>
        {/* UPI keeps its old rule (shown only when the address arrived in
            clear). Other rails always name the payee, so the merchant can
            check it against what their bank app shows after the scan. */}
        {(isUpi ? o.paymentAddress : payee) && (
          <div className="card-flat mb-3 !p-3">
            <div className="text-[10px] uppercase tracking-wider text-[color:var(--text-muted)] mb-1">
              {isUpi ? "UPI ID" : (shopQr?.addressKind ?? "Pay to")}
            </div>
            <div className="font-mono text-sm break-all">{isUpi ? o.paymentAddress : payee}</div>
            {payeeName && (
              <div className="text-xs text-[color:var(--text-muted)] mt-1">
                {payeeName}
              </div>
            )}
            {amountMismatch && (
              <div className="text-xs text-[color:var(--warning)] mt-2">
                This code is for {ccySymbol}
                {fiatText(codeAmount!, o.fiatCurrency)}, not {ccySymbol}
                {fiat}. Don&apos;t pay it: your bank would charge the code&apos;s amount. If you
                leave it, the buyer takes their money back when the window ends.
              </div>
            )}
            {!isUpi && (
              <div className="text-xs text-[color:var(--text-muted)] mt-2">
                {shopQr
                  ? `Scan the code with your bank app and pay ${ccySymbol}${fiat}. Check the name it shows.`
                  : "No QR came with this order. Pay this account from your bank app."}
              </div>
            )}
          </div>
        )}
        {o.merchantPaid ? (
          <div className="flex flex-wrap items-center gap-3">
            <span className="pill">
              <span className="w-1.5 h-1.5 rounded-full bg-[color:var(--accent)] animate-pulse" />
              waiting for buyer to confirm receipt
            </span>
            <button
              onClick={onEscalate}
              disabled={!!busy}
              className="btn btn-ghost text-xs"
              title="Freeze the escrow so the buyer cannot refund themselves, and hand it to an admin"
            >
              {busy === "dispute"
                ? "Freezing…"
                : confirming
                  ? "Tap again to freeze this trade"
                  : "Something's wrong"}
            </button>
          </div>
        ) : (
          <button
            onClick={onMarkPaid}
            // Not before the shop's QR is here: marking paid without it
            // asks the buyer to confirm a payment that cannot have happened.
            disabled={!!busy || (!dataUrl && !o.paymentAddress)}
            className="btn btn-primary w-full sm:w-auto disabled:opacity-50"
          >
            {/* No spinner: markMerchantPaid is optimistic and flips this
                card to "waiting for buyer" on the first press. The old
                spinner read the shared busy flag, which this action never
                sets — so it could only ever fire for a DIFFERENT action,
                announcing "Sending…" while something else ran. */}
            {dataUrl || o.paymentAddress ? (
              <>I&apos;ve paid {ccySymbol}{fiat}</>
            ) : (
              <>Waiting for the shop&rsquo;s QR</>
            )}
          </button>
        )}
      </div>
    </li>
  );
}
