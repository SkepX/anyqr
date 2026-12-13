"use client";
import { Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { handedOff } from "../lib/pay-handoff";
import { COUNTRIES, fiatMajor, fiatSymbol, fiatText, majorText } from "../lib/countries";
import { formatUsdc, minorPerMajor, parseQr, quote as priceOrder } from "@qrpay/sdk";
import {
  buildClient,
  isStaleUtxoError,
  refreshWalletView,
  signAndSubmitPrepared,
  withTxLock,
  bfBase,
  fetchConfig,
  scanTxUrl,
  stableSymbol,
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
import { WalletButton } from "../components/WalletButton";
import { DisputeStatus } from "../components/DisputeStatus";
import { keriConfig } from "../lib/keri";
import { anchorBuyer, buyerAnchored } from "../lib/buyer-identity";
import { CoinSymbol } from "../components/Symbols";

function randomOrderId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The spread used when no merchant has quoted this corridor.
 *
 * A fallback, not the price. Merchants publish their own spreads on chain
 * and the cheapest live quote wins — this is what a buyer pays before any
 * merchant has competed for their order.
 */
const DEFAULT_SPREAD_BPS = 200;


interface Rates {
  rates: Record<string, number>;
  source: string;
  upstreamAt: string | null;
  fetchedAt: number;
  stale: boolean;
  /** Currencies with no usable rate right now, and why (INR fails apart from the rest). */
  unavailable?: Record<string, string>;
}

type Status =
  | "review"
  | "placing"
  | "placed"
  | "accepted"
  | "merchant_paid"
  | "confirming"
  | "paid"
  | "completed"
  | "expired"
  | "reclaimed"
  | "disputed"
  | "resolved"
  | "error";

function PayInner() {
  const router = useRouter();
  const search = useSearchParams();
  /** What the scanner handed over (lib/pay-handoff). */
  const params = useMemo(() => handedOff(search), [search]);
  const pa = params.get("pa") ?? "";
  /**
   * The shop's own QR payload, for codes that are paid by scanning (all
   * but a UPI link). Only trusted when it reads back to the same payee the
   * buyer is shown: otherwise a crafted link could show one shop and hand
   * the merchant another's code.
   */
  const shopQr = useMemo(() => {
    const raw = params.get("qr");
    if (!raw) return null;
    const parsed = parseQr(raw);
    return parsed && parsed.payBy === "scan" && parsed.paymentAddress === pa ? raw : null;
  }, [params, pa]);
  const pn = params.get("pn") ?? "Merchant";
  const amStr = params.get("am") ?? "";
  const ccyCode = params.get("ccy") ?? "INR";
  const ccy = COUNTRIES.find((c) => c.code === ccyCode) ?? COUNTRIES[0];

  const { conn, getApi } = useWalletConnect();
  const [amount, setAmount] = useState(amStr);
  const [status, setStatus] = useState<Status>("review");
  const [orderId, setOrderId] = useState<string | null>(null);
  /**
   * When this page first saw the order accepted.
   *
   * The reputation attestation records `settleMs`, which the schema
   * defines as accept -> release. Nothing else on the client knows when
   * the merchant accepted: the datum carries deadlines, not timestamps,
   * and `placedAt` would overstate it by however long the order sat on
   * the board. Null until observed, and an attestation is not published
   * without it rather than published with a number nobody measured.
   */
  const acceptedAtRef = useRef<number | null>(null);
  /** The accept transaction, so a page that missed the accept can still date it. */
  const acceptTxRef = useRef<string | null>(null);
  /** When a frozen order's 48 hours run out, from the datum. */
  const [disputeDeadline, setDisputeDeadline] = useState<number | null>(null);
  /**
   * When this page sent the shop's address. The chain shows it a block
   * later, and until then the poll read "not sent" and brought the Send
   * button back, inviting a second, conflicting transaction.
   */
  const addressSentAtRef = useRef<number | null>(null);
  const [placeTx, setPlaceTx] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /**
   * The one-time identity step before a wallet's first payment. Required:
   * there is no skip (lib/buyer-identity). Null once this wallet is known
   * to be anchored.
   */
  const [identityStep, setIdentityStep] = useState<
    null | "checking" | "unchecked" | "ask" | "anchoring"
  >(null);
  const [seenOnChain, setSeenOnChain] = useState(false);
  // Every accepted coin's balance, and which one this order pays with.
  // The buyer chooses; by default it is whichever they hold most of.
  const [coinBals, setCoinBals] = useState<CoinBalance[] | null>(null);
  const [payCoin, setPayCoin] = useState<string | null>(null);
  const chosenCoin =
    coinBals?.find((c) => c.policyId + c.assetName === payCoin) ??
    (coinBals ? [...coinBals].sort((a, b) => (b.units > a.units ? 1 : b.units < a.units ? -1 : 0))[0] : undefined);
  const balance = chosenCoin ? formatUnits(chosenCoin.units) : null;
  const coinSym = chosenCoin?.symbol ?? stableSymbol();
  // When the current order's place tx was initiated — drives the
  // accept-window expiry check (restored across reloads).
  const startedAtRef = useRef<number>(Date.now());

  // Restore in-flight order across page reloads / HMR — but only if the
  // saved status is genuinely resumable. Transient signing states
  // ("placing", "confirming") are NOT restorable: their in-memory
  // promise chain is gone, and a settled order leaves them as eternal
  // spinners. Anything past markPaid is a finished flow.
  const sessionKey = `qrpay:pay:${pa}`;
  const inFlightStatuses = new Set<Status>([
    "placed",
    "accepted",
    "merchant_paid",
    "disputed",
  ]);
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const raw = sessionStorage.getItem(sessionKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as {
        orderId?: string;
        placeTx?: string;
        status?: Status;
        savedAt?: number;
        startedAt?: number;
        amount?: string;
        payCoin?: string;
      };
      const age = Date.now() - (parsed.startedAt ?? parsed.savedAt ?? 0);
      if (!parsed.status || !inFlightStatuses.has(parsed.status)) {
        sessionStorage.removeItem(sessionKey);
        return;
      }
      // Hard cap: nothing is legitimately mid-flight past the 30-min
      // complete window. A "placed" order dies earlier, at its 10-min
      // accept window — the locked-funds banner offers reclaim for it.
      if (
        age > 45 * 60_000 ||
        (parsed.status === "placed" && age > 10.5 * 60_000)
      ) {
        sessionStorage.removeItem(sessionKey);
        return;
      }
      if (parsed.orderId) {
        setOrderId(parsed.orderId);
        setPlaceTx(parsed.placeTx ?? null);
        if (parsed.amount) setAmount(parsed.amount);
        if (parsed.payCoin) setPayCoin(parsed.payCoin);
        startedAtRef.current = parsed.startedAt ?? parsed.savedAt ?? Date.now();
        setStatus(parsed.status);
      }
    } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!orderId) return;
    if (status === "completed" || status === "paid" || status === "reclaimed") {
      sessionStorage.removeItem(sessionKey);
      return;
    }
    sessionStorage.setItem(
      sessionKey,
      JSON.stringify({
        orderId,
        placeTx,
        status,
        amount,
        payCoin: chosenCoin ? chosenCoin.policyId + chosenCoin.assetName : undefined,
        savedAt: Date.now(),
        startedAt: startedAtRef.current,
      }),
    );
  }, [orderId, placeTx, status, amount, sessionKey, chosenCoin]);

  // Read connected wallet's tUSDM balance via Blockfrost.
  useEffect(() => {
    if (!conn) {
      setCoinBals(null);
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
        })
        .catch(() => {});
    tick();
    const iv = setInterval(tick, 10_000);
    return () => {
      live = false;
      clearInterval(iv);
    };
  }, [conn]);

  // Live FX. Null until it lands, and null again if the source cannot be
  // reached — in which case we do not quote at all rather than quote off a
  // number we cannot stand behind.
  const [rates, setRates] = useState<Rates | null>(null);
  const [rateError, setRateError] = useState<string | null>(null);

  /**
   * The cheapest live quote for this corridor, if a merchant has published
   * one. Null means nobody has, and the default spread applies.
   */
  const [quote, setQuote] = useState<{
    spreadBps: number;
    pkh: string;
    maxOrderUsdc: string;
  } | null>(null);
  useEffect(() => {
    let live = true;
    const corridor = `${ccy.rail}:${ccyCode}`;
    const load = () =>
      fetch(`/api/quotes?corridor=${encodeURIComponent(corridor)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (!live) return;
          setQuote(d?.best ?? null);
        })
        .catch(() => {
          // No quotes is a normal state, not an error — the default
          // spread applies and the buyer is told what they are paying.
          if (live) setQuote(null);
        });
    load();
    const iv = setInterval(load, 120_000);
    return () => {
      live = false;
      clearInterval(iv);
    };
  }, [ccy.rail, ccyCode]);
  useEffect(() => {
    let live = true;
    const load = () =>
      fetch("/api/rates")
        .then(async (r) => {
          if (!r.ok) throw new Error("rate unavailable");
          return (await r.json()) as Rates;
        })
        .then((d) => {
          if (!live) return;
          setRates(d);
          setRateError(null);
        })
        .catch(() => {
          if (!live) return;
          setRates(null);
          setRateError(
            "Can't reach an exchange rate right now. Try again in a moment.",
          );
        });
    load();
    const iv = setInterval(load, 60_000);
    return () => {
      live = false;
      clearInterval(iv);
    };
  }, []);

  const fiatAmt = Number(amount) || 0;

  /**
   * The priced order, or null while there is no rate or no amount.
   *
   * The spread comes from the cheapest live merchant quote that covers
   * this order size, falling back to the default when nobody has quoted.
   * Checking the size here and not only in the selector matters: a quote
   * capped below this order is not an offer for it.
   */
  // anyqr's fee, as this deployment's escrow is built with it. It was a
  // constant 0 from before the validator split the fee out at release;
  // since then the escrow took it from the merchant's share instead, and
  // the buyer was quoted a price that did not include it.
  const [feeBps, setFeeBps] = useState<number | null>(null);
  useEffect(() => {
    fetchConfig()
      .then((c) => setFeeBps(c.fee?.bps ?? 0))
      .catch(() => {});
  }, []);

  const quoted = useMemo(() => {
    const rate = rates?.rates[ccyCode];
    if (feeBps === null) return null;
    if (!rate || fiatAmt <= 0) return null;
    try {
      const scale = minorPerMajor(ccyCode);
      const fiatMinor = BigInt(Math.round(fiatAmt * scale));
      const provisional = priceOrder({
        fiatMinor,
        minorPerMajor: scale,
        localPerUsd: rate,
        merchantSpreadBps: quote?.spreadBps ?? DEFAULT_SPREAD_BPS,
        protocolFeeBps: feeBps,
      });
      const covered =
        !quote || BigInt(quote.maxOrderUsdc) >= provisional.usdcUnits;
      if (covered) return provisional;
      // The quote does not cover this order, so it is not the price.
      return priceOrder({
        fiatMinor,
        minorPerMajor: scale,
        localPerUsd: rate,
        merchantSpreadBps: DEFAULT_SPREAD_BPS,
        protocolFeeBps: feeBps,
      });
    } catch {
      return null;
    }
  }, [rates, ccyCode, fiatAmt, quote, feeBps]);

  /** Whether the price shown came from a merchant's published quote. */
  const quotedByMerchant = useMemo(() => {
    if (!quote || !quoted) return false;
    return BigInt(quote.maxOrderUsdc) >= quoted.usdcUnits;
  }, [quote, quoted]);

  const usdcAmt = quoted ? formatUsdc(quoted.usdcUnits).slice(0, -3) : "…";

  /** One line explaining the spread, so the price is never unexplained. */
  const feeNote = feeBps ? ` Plus anyqr's ${(feeBps / 100).toFixed(2)}% fee.` : "";
  const priceNote = !quoted
    ? null
    : (quotedByMerchant
      ? `Best merchant quote: ${((quote!.spreadBps) / 100).toFixed(2)}% over the market rate.`
      : quote
        ? `${(DEFAULT_SPREAD_BPS / 100).toFixed(2)}% over the market rate. No merchant quotes orders this large (the largest is ${formatUsdc(BigInt(quote.maxOrderUsdc)).slice(0, -3)} ${coinSym}).`
        : `${(DEFAULT_SPREAD_BPS / 100).toFixed(2)}% over the market rate. No merchant has quoted this corridor yet, so an order may go unanswered. If it does, you take your money back.`) + feeNote;

  const pay = async () => {
    if (fiatAmt <= 0) {
      setError("Enter the amount first.");
      return;
    }
    // A wallet pays once its identity is anchored. Where identity is not
    // configured nothing could anchor it, so payments go on without.
    if (conn && keriConfig()) {
      setError(null);
      setIdentityStep("checking");
      try {
        if (!(await buyerAnchored(getApi, conn.address))) {
          setIdentityStep("ask");
          return;
        }
      } catch (e) {
        // Not "ask": a read that failed is not "not anchored", and asking
        // would charge a second anchor. Offer to check again.
        setIdentityStep("unchecked");
        setError(plainTxError(e));
        return;
      }
      setIdentityStep(null);
    }
    setStatus("placing");
    setError(null);
    startedAtRef.current = Date.now();
    setSeenOnChain(false);
    try {
      if (!conn) throw new Error("Connect a wallet first");
      if (!quoted)
        throw new Error(
          rateError ??
            (rates?.unavailable?.[ccyCode]
              ? `No usable ${ccyCode} rate right now, so nothing can be priced. Try again shortly.`
              : "No exchange rate yet. Wait a moment and try again."),
        );
      const usdcUnits = quoted.usdcUnits;
      // Minor units are NOT always hundredths: dong and rupiah are quoted
      // whole, and treating them as cents misprices by a factor of 100.
      const fiatUnits = Math.round(fiatAmt * minorPerMajor(ccyCode));
      const newOrderId = randomOrderId();

      const runOnce = async (api: Cip30Api): Promise<string> => {
        const { placeOrder } = await import("@qrpay/sdk");
        const client = await buildClient(api);
        const prepared = await placeOrder(client).prepare({
          orderId: newOrderId,
          usdcAmount: usdcUnits,
          fiatAmount: BigInt(fiatUnits),
          fiatCurrency: ccyCode,
          // The coin the buyer chose; the escrow refuses one it does not list.
          stablecoin: chosenCoin
            ? { policyId: chosenCoin.policyId, assetName: chosenCoin.assetName }
            : undefined,
          acceptWindowMin: 10,
          completeWindowMin: 30,
        });
        if (prepared.isErr()) {
          // Rethrow the SdkError itself when the wallet channel died so
          // the retry below can recognize it (JSON.stringify drops the
          // non-enumerable Error message).
          if (isDeadChannelError(prepared.error)) throw prepared.error;
          throw new Error(JSON.stringify(prepared.error));
        }
        return await signAndSubmitPrepared(client, prepared.value, getApi);
      };
      const placeTxHash = await withTxLock(async () => {
        const api = await getApi();
        if (!api) throw new Error("Wallet unavailable");
        try {
          return await withWalletKeepAlive(api, () => runOnce(api));
        } catch (e) {
          if (!isDeadChannelError(e)) throw e;
          console.warn("[pay] wallet channel died mid-flow — refreshing handle, retrying once");
          const fresh = await getApi({ fresh: true });
          if (!fresh) throw e;
          return await withWalletKeepAlive(fresh, () => runOnce(fresh));
        }
      });

      // The only thing worth recording off chain is the shop's NAME, for
      // this buyer's own screen. Everything else — the amounts, the buyer,
      // the transaction hash, and the address itself — is on chain: in the
      // datum, or derivable from this transaction's own CIP-20 tag.
      //
      // Deliberately not awaited and not fatal. A label is not worth
      // blocking a placed order on.
      void fetch("/api/orders/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: newOrderId, payeeName: pn }),
      }).catch(() => {});

      setOrderId(newOrderId);
      setPlaceTx(placeTxHash);
      setStatus("placed");
    } catch (e: unknown) {
      setStatus("error");
      setError(plainTxError(e));
    }
  };

  useEffect(() => {
    if (!orderId) return;
    if (
      status === "completed" ||
      status === "error" ||
      status === "expired" ||
      status === "reclaimed"
    )
      return;
    let missCount = 0;
    const iv = setInterval(async () => {
      // A Placed order past its 10-minute accept window can never be
      // accepted — reset to the amount form; the locked-funds banner
      // offers the reclaim path.
      if (
        status === "placed" &&
        Date.now() - startedAtRef.current > 10.5 * 60_000
      ) {
        startOver();
        return;
      }
      const res = await fetch("/api/orders/list");
      if (!res.ok) return;
      const { orders } = (await res.json()) as {
        orders: Array<{
          orderId: string;
          status: string;
          merchantPaid?: number | null;
          disputeDeadline?: number;
          resolveDeadline?: number;
          acceptTxHash?: string | null;
          buyerConfirmedTxHash?: string | null;
          /** The merchant's ECIES key, published when they accepted. */
          merchantPubkey?: string;
          /** Set once the shop's address is on chain, encrypted to them. */
          encryptedPaymentAddr?: string;
        }>;
      };
      // An entirely-empty list is infrastructure noise (a lambda whose
      // registry read hiccuped serves [] with a 200) — it is never
      // evidence about OUR order. Only a non-empty list that lacks the
      // order counts as a miss.
      if (orders.length === 0) return;
      const me = orders.find((o) => o.orderId === orderId);
      if (!me) {
        missCount += 1;
        // Restored "placed" sessions can reference an order the list no
        // longer returns (accept window lapsed → filtered out). Before
        // resetting, double-check against the chain-authoritative mine
        // endpoint — if the order is alive there, adopt its status
        // instead of nuking the session (false positives here stranded
        // a live purchase once).
        // Not before the place transaction has had time to land. A block
        // takes ~20s and can take a minute, and while it is in flight a
        // board holding other buyers' orders lacks ours: this reset a
        // just-placed order to the amount form, with Pay live again,
        // whenever the board was not empty (Preprod, 3 Dec 2026).
        const mayHaveLapsed =
          seenOnChain || Date.now() - startedAtRef.current > 3 * 60_000;
        if (status === "placed" && missCount >= 7 && mayHaveLapsed) {
          try {
            const r = await fetch(
              `/api/orders/mine?address=${encodeURIComponent(conn?.address ?? "")}`,
            );
            if (r.ok) {
              const { orders: mine } = (await r.json()) as {
                orders: Array<{ orderId: string; status: string; merchantPaid?: number | null }>;
              };
              const alive = mine.find((o) => o.orderId === orderId);
              if (alive) {
                missCount = 0;
                if (alive.status === "Accepted")
                  setStatus(alive.merchantPaid ? "merchant_paid" : "accepted");
                else if (alive.status === "Paid") setStatus("paid");
                return;
              }
            }
          } catch {
            return; // network noise — never reset on it
          }
          startOver();
          return;
        }
        if (!seenOnChain) return;
        // Don't jump to completed on a single miss — Blockfrost's indexer
        // often lags a beat behind block inclusion between state transitions.
        // Require 3 consecutive misses AND a registry-confirmed complete tx.
        if (missCount < 3) return;
        try {
          const r = await fetch(
            `/api/orders/mine?address=${encodeURIComponent(conn?.address ?? "")}`,
          );
          if (!r.ok) return;
          const { orders: mine } = (await r.json()) as {
            orders: Array<{ orderId: string; status: string; completeTxHash?: string | null }>;
          };
          const settled = mine.find(
            (o) => o.orderId === orderId && (o.status === "Settled" || o.completeTxHash),
          );
          if (settled) {
            setStatus(status === "disputed" ? "resolved" : "completed");
            clearInterval(iv);
          }
        } catch {}
        return;
      }
      missCount = 0;
      if (!seenOnChain) setSeenOnChain(true);
      if (me.acceptTxHash) acceptTxRef.current = me.acceptTxHash;
      // Frozen: nothing below applies until the resolvers rule. This page
      // used to have no such state, so after "I never got the money" it
      // went on asking "Did it land?" with "Yes, received" still live.
      if (me.status === "Disputed") {
        setDisputeDeadline(me.resolveDeadline || null);
        if (status !== "disputed") setStatus("disputed");
        return;
      }
      // Stage transitions fire on the registry's instant signals (tx
      // hashes recorded at submit time) as well as on-chain status —
      // waiting a full block per stage made each step feel stuck for
      // 30-60s.
      const accepted = me.status === "Accepted" || !!me.acceptTxHash;
      if (accepted && status === "placed") {
        acceptedAtRef.current ??= Date.now();
        setStatus("accepted");
      }
      // The merchant publishes an ECIES key when they accept; the shop's
      // address is pushed on chain encrypted to it. Track both so the UI
      // can ask for the push exactly once.
      setMerchantPubkey(me.merchantPubkey || null);
      // Sent from here and not on chain yet still counts as sent, for a
      // few minutes: long enough for a block, short enough that a
      // transaction the chain dropped brings the button back.
      const sentAt = addressSentAtRef.current;
      setAddressPushed(!!me.encryptedPaymentAddr || (sentAt !== null && Date.now() - sentAt < 3 * 60_000));
      if (accepted && me.merchantPaid && status === "accepted") {
        setStatus("merchant_paid");
      }
      if (
        (me.status === "Paid" || !!me.buyerConfirmedTxHash) &&
        (status === "merchant_paid" || status === "accepted" || status === "confirming")
      ) {
        setStatus("paid");
      }
      // No release to poke for any more. ConfirmAndRelease paid the
      // merchant inside the user's own confirmation, so an order that
      // reaches "paid" here is already settled. An order still sitting in
      // Paid means the MERCHANT marked it, not the user — that one waits
      // on the merchant's own Complete, which they push themselves.
    }, 2000);
    return () => clearInterval(iv);
  }, [orderId, status, seenOnChain]);

  // Expired Placed orders belonging to this wallet, straight from the
  // chain — their tUSDM sits locked until reclaimed. Rendered as a
  // banner above the amount form; never blocks a new payment.
  interface LockedOrder {
    orderId: string;
    fiatAmount: string;
    fiatCurrency: string;
    usdcAmount: string;
    /** The coin it locked. */
    stablecoin?: { policyId: string; assetName: string };
  }
  interface InflightOrder extends LockedOrder {
    status: string;
    merchantPaid?: number | null;
    placeTxHash?: string | null;
    /** After this, the user can force a refund without the merchant. */
    completeDeadline?: number | null;
    /** While an order is Paid, the window in which the user can dispute. */
    disputeDeadline?: number | null;
    /** While Disputed: after this, an unresolved dispute refunds the user. */
    resolveDeadline?: number | null;
  }
  const [locked, setLocked] = useState<LockedOrder[]>([]);
  const [inflight, setInflight] = useState<InflightOrder[]>([]);
  const [reclaimNote, setReclaimNote] = useState<string | null>(null);
  useEffect(() => {
    if (status !== "review" || !conn) {
      setLocked([]);
      setInflight([]);
      return;
    }
    let live = true;
    const tick = async () => {
      try {
        const r = await fetch(
          `/api/orders/mine?address=${encodeURIComponent(conn.address)}`,
        );
        if (!r.ok) return;
        const { orders } = (await r.json()) as {
          orders: Array<
            InflightOrder & { acceptDeadline?: number }
          >;
        };
        if (!live) return;
        setLocked(
          orders.filter(
            (o) =>
              o.status === "Placed" &&
              (o.acceptDeadline ?? 0) < Date.now() - 5_000,
          ),
        );
        // Live orders this wallet still owes an action on — a page reset
        // (or a fresh scan) must never strand them without a way back.
        setInflight(
          orders.filter(
            (o) =>
              o.status === "Accepted" ||
              o.status === "Paid" ||
              o.status === "Disputed" ||
              (o.status === "Placed" &&
                (o.acceptDeadline ?? 0) >= Date.now() - 5_000),
          ),
        );
      } catch {}
    };
    void tick();
    const iv = setInterval(tick, 10_000);
    return () => {
      live = false;
      clearInterval(iv);
    };
  }, [status, conn]);

  const resumeOrder = (o: InflightOrder) => {
    setOrderId(o.orderId);
    setPlaceTx(o.placeTxHash ?? null);
    setAmount(fiatMajor(o.fiatAmount, o.fiatCurrency).toString());
    startedAtRef.current = Date.now(); // unknown placement time — fresh clock
    setSeenOnChain(true);
    if (o.status === "Paid") setStatus("paid");
    else if (o.status === "Accepted")
      setStatus(o.merchantPaid ? "merchant_paid" : "accepted");
    else setStatus("placed");
  };

  /**
   * The user's three ways out of an escrow, all of them on chain and all
   * signed by the user.
   *
   *   cancel   no merchant took it — reclaim the stablecoin outright.
   *   dispute  a merchant took it, and something is wrong: freeze the
   *            escrow so neither side can move it until an admin rules.
   *   refund   the merchant accepted and then did nothing. After the
   *            complete deadline the user takes their own funds back
   *            without needing the merchant to agree.
   *
   * One function because they differ only in the redeemer and the message:
   * the wallet handling, the dead-channel retry and the already-settled
   * case are identical, and three copies of that is three places for them
   * to drift.
   */
  type Escape = "cancel" | "dispute" | "refund";
  const ESCAPE_DONE: Record<Escape, string> = {
    cancel: "Reclaimed ✓ Your funds are on their way back to your wallet.",
    dispute:
      "Disputed ✓ The escrow is frozen. Neither side can move it until an admin rules on it.",
    refund: "Refunded ✓ Your funds are on their way back to your wallet.",
  };
  /** The merchant's ECIES key, once they have accepted. */
  const [merchantPubkey, setMerchantPubkey] = useState<string | null>(null);
  /** Whether the datum already carries the encrypted address. */
  const [addressPushed, setAddressPushed] = useState(false);
  const [pushingAddress, setPushingAddress] = useState(false);

  /**
   * Send the shop's address to the merchant, encrypted to their key.
   *
   * The merchant cannot pay without it, and it must not be public: it
   * identifies the shop, and on UPI or Pix it is enough to send money to
   * them. So it goes on chain as ECIES ciphertext that only the merchant
   * holding this order can open — never through our registry in clear text,
   * which is what happened before.
   *
   * The user signs and pays for this, as they do every other step.
   */
  const sendAddress = async () => {
    if (!orderId || !merchantPubkey) return;
    setPushingAddress(true);
    setError(null);
    try {
      const runOnce = async (api: Cip30Api): Promise<string> => {
        const { setPaymentAddr, encryptForMerchant } = await import("@qrpay/sdk");
        const client = await buildClient(api, 8);
        const encrypted = encryptForMerchant(shopQr ?? pa, merchantPubkey);
        const prepared = await setPaymentAddr(client).prepare({
          orderId,
          encrypted,
        });
        if (prepared.isErr()) {
          if (isDeadChannelError(prepared.error)) throw prepared.error;
          throw new Error(String(prepared.error.message).slice(0, 400));
        }
        return await signAndSubmitPrepared(client, prepared.value, getApi);
      };
      const txHash = await withTxLock(async () => {
        const api = await getApi();
        if (!api) throw new Error("Wallet unavailable");
        try {
          return await withWalletKeepAlive(api, () => runOnce(api));
        } catch (e) {
          if (!isDeadChannelError(e)) throw e;
          const fresh = await getApi({ fresh: true });
          if (!fresh) throw e;
          return await withWalletKeepAlive(fresh, () => runOnce(fresh));
        }
      });
      console.log("[setAddr] tx", txHash);
      addressSentAtRef.current = Date.now();
      setAddressPushed(true);
    } catch (e) {
      setError(plainTxError(e));
    } finally {
      setPushingAddress(false);
    }
  };

  const [escaping, setEscaping] = useState<Escape | null>(null);
  const reclaiming = escaping !== null;
  const escape = async (targetOrderId: string, kind: Escape) => {
    setEscaping(kind);
    setError(null);
    setReclaimNote(null);
    try {
      const runOnce = async (api: Cip30Api): Promise<string> => {
        const sdk = await import("@qrpay/sdk");
        const action =
          kind === "cancel"
            ? sdk.cancelUnaccepted
            : kind === "dispute"
              ? sdk.raiseDispute
              : sdk.refund;
        const client = await buildClient(api, 8);
        const prepared = await action(client).prepare({
          orderId: targetOrderId,
        });
        if (prepared.isErr()) {
          if (isDeadChannelError(prepared.error)) throw prepared.error;
          throw new Error(String(prepared.error.message).slice(0, 400));
        }
        return await signAndSubmitPrepared(client, prepared.value, getApi);
      };
      const txHash = await withTxLock(async () => {
        const api = await getApi();
        if (!api) throw new Error("Wallet unavailable");
        try {
          return await withWalletKeepAlive(api, () => runOnce(api));
        } catch (e) {
          if (!isDeadChannelError(e)) throw e;
          const fresh = await getApi({ fresh: true });
          if (!fresh) throw e;
          return await withWalletKeepAlive(fresh, () => runOnce(fresh));
        }
      });
      console.log(`[${kind}] tx`, txHash);
      // A dispute leaves the order on chain, frozen; the other two end it.
      if (kind !== "dispute") {
        setLocked((prev) => prev.filter((l) => l.orderId !== targetOrderId));
        setInflight((prev) => prev.filter((l) => l.orderId !== targetOrderId));
      } else {
        setInflight((prev) =>
          prev.map((o) =>
            o.orderId === targetOrderId ? { ...o, status: "Disputed" } : o,
          ),
        );
      }
      setReclaimNote(ESCAPE_DONE[kind]);
      if (kind === "dispute" && targetOrderId === orderId) setStatus("disputed");
    } catch (e) {
      const msg = String(e instanceof Error ? e.message : e);
      // Already spent — settled, reclaimed earlier, or taken at the wire.
      if (/no order with id|ORDER_NOT_FOUND/i.test(msg)) {
        setLocked((prev) => prev.filter((l) => l.orderId !== targetOrderId));
        setInflight((prev) => prev.filter((l) => l.orderId !== targetOrderId));
        setReclaimNote("That order was already settled.");
      } else setError(plainTxError(msg));
    } finally {
      setEscaping(null);
    }
  };
  /** Anchor this wallet's identity, then place the order it was asked for. */
  const setUpIdentity = async () => {
    if (!conn) return;
    setIdentityStep("anchoring");
    setError(null);
    try {
      await anchorBuyer(getApi, conn.address);
    } catch (e) {
      setIdentityStep("ask");
      setError(plainTxError(e));
      return;
    }
    // The order builds once the anchor is in a block: the transaction
    // queue holds it until then (lib/client-sdk), so no coin is spent twice.
    setIdentityStep(null);
    await pay();
  };

  /** Kept for the existing call sites: cancelling an unaccepted order. */
  const reclaim = (targetOrderId: string) => escape(targetOrderId, "cancel");

  /**
   * The merchant's bech32 address for this order.
   *
   * ConfirmAndRelease has to name an output address, and the datum carries
   * only the merchant's key hash. The address is recorded when they accept,
   * which can lag the on-chain Accepted state by a poll or two, so retry
   * briefly rather than failing the user's first click.
   *
   * Handing it to the browser is safe: the validator checks the payout
   * against the datum's key hash, so a wrong or tampered address fails
   * validation instead of misdirecting the escrow. The SDK checks it too,
   * to fail before the user is asked to sign.
   */
  const resolveMerchantAddress = async (targetOrderId: string): Promise<string> => {
    for (let attempt = 0; attempt < 6; attempt++) {
      const r = await fetch(
        `/api/orders/mine?address=${encodeURIComponent(conn?.address ?? "")}`,
        { cache: "no-store" },
      ).catch(() => null);
      if (r?.ok) {
        const { orders: mine } = (await r.json()) as {
          orders: Array<{ orderId: string; merchantAddress?: string | null }>;
        };
        const found = mine.find((o) => o.orderId === targetOrderId);
        if (found?.merchantAddress) return found.merchantAddress;
      }
      await new Promise((res) => setTimeout(res, 2_000));
    }
    throw new Error(
      "Couldn't read the merchant's payout address yet. Wait a few seconds and tap confirm again.",
    );
  };

  const startOver = () => {
    if (typeof window !== "undefined") sessionStorage.removeItem(sessionKey);
    setOrderId(null);
    setPlaceTx(null);
    setError(null);
    setSeenOnChain(false);
    setStatus("review");
  };

  const confirmReceived = async () => {
    console.log("[confirm] click received, orderId =", orderId, "conn =", conn);
    if (!orderId) {
      setError("No active order in this session. Reload and start a new order.");
      return;
    }
    setStatus("confirming");
    setError(null);
    // Optimistic: tell the merchant NOW — their screen flips within a
    // poll instead of after the ~10s tx pipeline. Reverted on failure.
    void fetch("/api/orders/mark-paid-tx", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId, confirming: true }),
    }).catch(() => {});
    try {
      const runOnce = async (api: Cip30Api): Promise<string> => {
        console.log("[confirm] building tx for order", orderId);
        const { confirmAndRelease } = await import("@qrpay/sdk");
        const client = await buildClient(api, 8);
        // The UI shows this button from registry signals, possibly before
        // the accept is in a block — the on-chain state must be Accepted
        // (or Paid, if the merchant marked it first) before this can
        // build, and the coin snapshot must be re-taken after any wait.
        const ord = await client.waitForStatus(orderId, ["Accepted", "Paid"], {
          timeoutMs: 90_000,
          intervalMs: 3_000,
        });
        // Exclude coins the accept tx consumed (same wallet both roles)
        // — the address-coins endpoint can serve stale answers.
        await refreshWalletView(client.cfg.lucid, ord.utxo.txHash);
        const merchantAddress = await resolveMerchantAddress(orderId);
        const prepared = await confirmAndRelease(client).prepare({
          orderId,
          merchantAddress,
        });
        if (prepared.isErr()) {
          console.error("[confirm] SDK error", prepared.error);
          const inner =
            (prepared.error?.cause as { cause?: { cause?: { failure?: { cause?: string } } } })
              ?.cause?.cause?.failure?.cause ?? prepared.error?.message ?? "unknown";
          throw new Error(String(inner));
        }
        // Sign through a revalidated handle — the long build may have
        // outlived the wallet extension's idle-killed service worker.
        console.log("[confirm] signing + submitting");
        return await signAndSubmitPrepared(client, prepared.value, getApi);
      };
      const api = await getApi();
      if (!api) throw new Error("Wallet unavailable. Reconnect and try again.");
      // Refuse early if the wallet is on a different chain than this
      // deployment — otherwise it fails deep in tx building, unreadably.
      const { network } = await fetchConfig();
      const { networkId } = await import("@qrpay/sdk");
      const want = networkId(network);
      const got = await api.getNetworkId();
      if (got !== want)
        throw new Error(
          `Your wallet is on ${got === 1 ? "Mainnet" : "a testnet"}, but this app is on ${network}. Switch networks and retry.`,
        );
      const attempt = async (): Promise<string> => {
        const live = await getApi();
        if (!live) throw new Error("Wallet unavailable. Reconnect and try again.");
        try {
          return await withWalletKeepAlive(live, () => runOnce(live));
        } catch (e) {
          if (!isDeadChannelError(e)) throw e;
          console.warn("[confirm] wallet channel died mid-flow — refreshing handle, retrying once");
          const fresh = await getApi({ fresh: true });
          if (!fresh) throw e;
          return await withWalletKeepAlive(fresh, () => runOnce(fresh));
        }
      };
      const txHash = await withTxLock(async () => {
        try {
          return await attempt();
        } catch (e) {
          if (!isStaleUtxoError(e)) throw e;
          console.warn("[confirm] built on stale UTxOs — waiting 30s for chain to settle, rebuilding");
          await new Promise((r) => setTimeout(r, 30_000));
          return await attempt();
        }
      });
      console.log("[confirm] tx", txHash);

      // Stamp the merchant's reputation. FIRE AND FORGET, deliberately:
      // the order has settled on chain by now — the money has moved and
      // nothing below can undo it — so a failure here must never surface
      // as a failed payment. A missing attestation costs the merchant a
      // slightly colder score; a scary error after a successful payment
      // costs a user who thinks their money is gone.
      void (async () => {
        try {
          const { stampReputation } = await import("../lib/reputation-publish");
          const { paymentCredentialOf } = await import("@lucid-evolution/lucid");
          const addr = conn?.address;
          // Watched live, or else the accept transaction's block time: a
          // phone that reloaded the tab mid-trade used to publish no stamp.
          let acceptedAt = acceptedAtRef.current;
          if (acceptedAt === null && acceptTxRef.current) {
            const r = await fetch(`/api/tx/time?hash=${acceptTxRef.current}`);
            if (r.ok) acceptedAt = ((await r.json()) as { blockTime: number }).blockTime;
          }
          // No measured accept time, no attestation. settleMs feeds the
          // reputation score, and a fabricated zero would quietly make
          // every unobserved trade look instant.
          if (acceptedAt === null) {
            console.warn("[confirm] no accept time — reputation not stamped");
            return;
          }
          const merchantAddress = await resolveMerchantAddress(orderId);
          if (!addr || !merchantAddress) return;
          const r = await stampReputation(getApi, addr, {
            orderId,
            subject: paymentCredentialOf(merchantAddress).hash,
            role: "merchant",
            // Buyer-confirmed release: the trade completed.
            outcome: "settled",
            // `quoted` is what this order was actually placed with, so
            // the attestation records the trade as it happened rather
            // than as it would be re-quoted now.
            settleMs: Date.now() - acceptedAt,
            usdcAmount: quoted?.usdcUnits ?? 0n,
            fiatCurrency: ccyCode,
            raterRole: "buyer",
            raterPkh: paymentCredentialOf(addr).hash,
          });
          console.log("[confirm] reputation stamped", r.txHash);
        } catch (e) {
          console.warn("[confirm] reputation not stamped:", e);
        }
      })();

      // Nothing to record: the tag on this transaction already says it
      // was the confirm-and-release for this order, so both screens read
      // it off the chain on their next poll.
      // Confirmed AND released in one tx — the merchant already has the
      // stablecoin. Bounce the buyer back to their wallet home; there is
      // nothing left for either side to do.
      // The buyer's part is done — clear the saved session BEFORE
      // navigating, or the next scan of this shop resurrects a
      // "confirming" zombie.
      if (typeof window !== "undefined") sessionStorage.removeItem(sessionKey);
      router.push(`/home?ccy=${ccyCode}&paid=${orderId}`);
    } catch (e) {
      console.error("[confirm] failed", e);
      // Roll back the optimistic confirmation so the merchant's screen
      // isn't left claiming a confirmation that never landed.
      void fetch("/api/orders/mark-paid-tx", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId, revert: true }),
      }).catch(() => {});
      setStatus("merchant_paid");
      setError(plainTxError(e));
    }
  };

  return (
    <main className="flex-1 flex flex-col items-center px-5 py-8">
      <div className="max-w-sm w-full">
        <div className="flex items-center justify-between mb-8">
          <button
            onClick={() => router.back()}
            className="text-sm text-[color:var(--text-muted)] hover:text-[color:var(--text)]"
          >
            ← Back
          </button>
          <WalletButton />
        </div>

        {status === "review" && inflight.length > 0 && (
          <div className="mb-6 p-4 rounded border border-[color:var(--accent-strong)]">
            <div className="text-sm font-medium mb-1">Order in progress</div>
            {inflight.map((o) => {
              const frozen = o.status === "Disputed";
              // A merchant who accepted and then did nothing: past the
              // complete deadline the user takes their own funds back
              // without needing the merchant to agree.
              const canRefund =
                !frozen &&
                (o.status === "Accepted" || o.status === "Paid") &&
                (o.completeDeadline ?? Infinity) < Date.now();
              // Something is wrong and the user wants it frozen for an
              // admin. Only meaningful while a merchant holds the order.
              const canDispute =
                !frozen && (o.status === "Accepted" || o.status === "Paid");
              return (
                <div key={o.orderId} className="py-1.5">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-sm text-[color:var(--text-muted)]">
                      {fiatSymbol(o.fiatCurrency)}
                      {fiatText(o.fiatAmount, o.fiatCurrency)} ·{" "}
                      {frozen
                        ? "disputed, frozen until the resolvers rule"
                        : o.status === "Paid"
                          ? "merchant says they paid you, confirm it"
                          : o.merchantPaid
                            ? "merchant says they paid you, confirm it"
                            : o.status === "Accepted"
                              ? "merchant accepted, paying you now"
                              : "waiting for a merchant"}
                    </span>
                    {!frozen && (
                      <button
                        onClick={() => resumeOrder(o)}
                        className="btn btn-primary text-sm px-3 py-1.5 shrink-0"
                      >
                        Resume
                      </button>
                    )}
                  </div>
                  {frozen && (
                    <DisputeStatus
                      o={o}
                      address={conn?.address ?? null}
                      getApi={getApi}
                      onSettled={() =>
                        setInflight((prev) => prev.filter((x) => x.orderId !== o.orderId))
                      }
                    />
                  )}
                  {(canDispute || canRefund) && (
                    <div className="flex items-center gap-3 mt-1.5">
                      {canRefund && (
                        <button
                          onClick={() => escape(o.orderId, "refund")}
                          disabled={reclaiming}
                          className="text-xs underline text-[color:var(--text-muted)] hover:text-[color:var(--text)] disabled:opacity-50"
                        >
                          {escaping === "refund"
                            ? "Refunding…"
                            : "Take my money back"}
                        </button>
                      )}
                      {canDispute && (
                        <button
                          onClick={() => escape(o.orderId, "dispute")}
                          disabled={reclaiming}
                          className="text-xs underline text-[color:var(--warning)] hover:opacity-80 disabled:opacity-50"
                        >
                          {escaping === "dispute"
                            ? "Freezing…"
                            : "I never got the money"}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {status === "review" && (locked.length > 0 || reclaimNote) && (
          <div className="mb-6 p-4 rounded border border-[color:var(--border)]">
            <div className="text-sm font-medium mb-1">
              Locked funds from earlier orders
            </div>
            {locked.map((l) => (
              <div
                key={l.orderId}
                className="flex items-center justify-between gap-3 py-1.5"
              >
                <span className="text-sm text-[color:var(--text-muted)]">
                  {fiatSymbol(l.fiatCurrency)}
                  {fiatText(l.fiatAmount, l.fiatCurrency)} (
                  {(Number(l.usdcAmount) / 1_000_000).toFixed(3)} <CoinSymbol coin={l.stablecoin} />): no
                  merchant accepted in time
                </span>
                <button
                  onClick={() => reclaim(l.orderId)}
                  disabled={reclaiming}
                  className="btn btn-primary text-sm px-3 py-1.5 shrink-0"
                >
                  {reclaiming ? "Reclaiming…" : "Reclaim"}
                </button>
              </div>
            ))}
            {reclaimNote && (
              <div className="text-sm text-[color:var(--accent-strong)] mt-1">
                {reclaimNote}
              </div>
            )}
            {error && (
              <div className="text-xs text-[color:var(--warning)] mt-1 break-all">
                {error}
              </div>
            )}
          </div>
        )}

        {status === "review" && identityStep ? (
          <IdentityStep
            step={identityStep}
            error={error}
            onContinue={setUpIdentity}
            onRetry={pay}
          />
        ) : status === "review" ? (
          <Review
            payee={pn}
            payeeAddr={pa}
            amount={amount}
            setAmount={setAmount}
            fiatAmt={fiatAmt}
            usdcAmt={usdcAmt}
            ccySymbol={ccy.symbol}
            fiatLabel={majorText(fiatAmt, ccyCode)}
            balance={balance}
            coins={coinBals}
            payCoin={chosenCoin ? chosenCoin.policyId + chosenCoin.assetName : null}
            onPickCoin={setPayCoin}
            coinSym={coinSym}
            connected={!!conn}
            onPay={pay}
            priceNote={priceNote}
          />
        ) : (
          <PayStatus
            status={status}
            payee={pn}
            payeeAddr={pa}
            ccySymbol={ccy.symbol}
            fiatLabel={majorText(fiatAmt, ccyCode)}
            usdcAmt={usdcAmt}
            coinSym={coinSym}
            balance={balance}
            placeTx={placeTx}
            error={error}
            onConfirmReceived={confirmReceived}
            onDispute={() => orderId && escape(orderId, "dispute")}
            disputing={escaping === "dispute"}
            needsAddress={!addressPushed}
            merchantKeyReady={!!merchantPubkey}
            pushingAddress={pushingAddress}
            disputePanel={
              status === "disputed" && orderId ? (
                <DisputeStatus
                  o={{ orderId, resolveDeadline: disputeDeadline }}
                  address={conn?.address ?? null}
                  getApi={getApi}
                  onSettled={() => setStatus("resolved")}
                />
              ) : null
            }
            onSendAddress={sendAddress}
            onDone={() => router.push(`/home?ccy=${ccyCode}`)}
          />
        )}
      </div>
    </main>
  );
}

function Review(props: {
  payee: string;
  payeeAddr: string;
  amount: string;
  setAmount: (v: string) => void;
  fiatAmt: number;
  usdcAmt: string;
  ccySymbol: string;
  /** `fiatAmt` as the currency writes it: two decimals, or none for rupiah and dong. */
  fiatLabel: string;
  balance: string | null;
  /** Every accepted coin the wallet was read for, and the one chosen. */
  coins: CoinBalance[] | null;
  payCoin: string | null;
  onPickCoin: (unit: string) => void;
  coinSym: string;
  connected: boolean;
  onPay: () => void;
  /** Where the spread came from, so the price is never unexplained. */
  priceNote: string | null;
}) {
  const { payee, payeeAddr, amount, setAmount, fiatAmt, usdcAmt, ccySymbol, fiatLabel, balance, coins, payCoin, onPickCoin, coinSym, connected, onPay, priceNote } = props;
  const insufficient = balance != null && Number(usdcAmt) > Number(balance);
  return (
    <>
      <div className="mb-8">
        <div className="text-xs uppercase tracking-wider text-[color:var(--text-muted)] mb-2">
          Paying
        </div>
        <div className="display text-3xl leading-tight">{payee}</div>
        <div className="text-xs font-mono text-[color:var(--text-muted)] mt-1 break-all">
          {payeeAddr}
        </div>
      </div>

      <div className="mb-6">
        <label className="eyebrow block mb-2">Amount</label>
        <div className="amount-field">
          <span className="prefix">{ccySymbol}</span>
          <input
            type="number"
            inputMode="decimal"
            step="0.01"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="0"
            autoFocus
          />
        </div>
        <div className="mt-3 flex items-center justify-between text-xs font-mono">
          <span className="text-[color:var(--text-muted)]">
            = {usdcAmt} {coinSym}
          </span>
          {balance != null && (
            <span
              className={
                insufficient
                  ? "text-[color:var(--warning)]"
                  : "text-[color:var(--text-faint)]"
              }
            >
              balance {balance}
            </span>
          )}
        </div>
        {priceNote && (
          <div className="mt-1.5 text-xs text-[color:var(--text-muted)]">
            {priceNote}
          </div>
        )}
        {coins && coins.length > 1 && (
          <div className="mt-3" role="radiogroup" aria-label="Pay with">
            <div className="eyebrow mb-1.5">Pay with</div>
            <div className="flex flex-wrap gap-2">
              {coins.map((c) => {
                const unit = c.policyId + c.assetName;
                const on = unit === payCoin;
                return (
                  <button
                    key={unit}
                    role="radio"
                    aria-checked={on}
                    onClick={() => onPickCoin(unit)}
                    className={`px-3 py-1.5 rounded-full border text-xs font-mono ${
                      on
                        ? "border-[color:var(--accent)] bg-[color:var(--accent-soft)] text-[color:var(--text)]"
                        : "border-[color:var(--border)] text-[color:var(--text-muted)]"
                    }`}
                  >
                    {c.symbol} · {formatUnits(c.units)}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      <button
        onClick={onPay}
        disabled={!fiatAmt || fiatAmt <= 0 || insufficient || !connected}
        className="btn btn-primary w-full py-4 text-base"
      >
        {!connected
          ? "Connect wallet to pay"
          : insufficient
            ? `Not enough ${coinSym}`
            : `Pay ${ccySymbol}${fiatLabel}`}
      </button>
    </>
  );
}

/**
 * The one-time identity step before a wallet's first payment.
 *
 * No skip, by decision: the payment waits for it. Worded for someone who
 * has never heard of an AID.
 */
function IdentityStep({
  step,
  error,
  onContinue,
  onRetry,
}: {
  step: "checking" | "unchecked" | "ask" | "anchoring";
  error: string | null;
  onContinue: () => void;
  onRetry: () => void;
}) {
  if (step === "checking")
    return (
      <div className="card">
        <div className="text-sm text-[color:var(--text-muted)]">
          Checking your payment identity…
        </div>
      </div>
    );
  if (step === "unchecked")
    return (
      <div className="card">
        <div className="text-sm font-medium mb-1">Couldn&rsquo;t check your payment identity</div>
        {error && (
          <div className="text-xs text-[color:var(--warning)] mb-3 break-words">{error}</div>
        )}
        <button onClick={onRetry} className="btn btn-primary w-full py-4 text-base">
          Try again
        </button>
      </div>
    );
  return (
    <div className="card">
      <div className="eyebrow mb-2">One-time setup</div>
      <div className="display text-2xl leading-tight mb-2">Set up your payment identity</div>
      <div className="text-sm text-[color:var(--text-muted)] mb-5 max-w-prose">
        Needed once per wallet before your first payment. It gives this wallet a
        history that merchants can see, signed by an identifier only you control.
        Your wallet asks you to approve a few times: a signature that unlocks your
        identity, then two small transactions, each with a network fee. Then your
        payment goes through.
      </div>
      <button
        onClick={onContinue}
        disabled={step === "anchoring"}
        className="btn btn-primary w-full py-4 text-base disabled:opacity-60"
      >
        {step === "anchoring" ? "Setting up…" : "Continue"}
      </button>
      {error && (
        <div className="text-xs text-[color:var(--warning)] mt-2 break-words">{error}</div>
      )}
    </div>
  );
}

function PayStatus(props: {
  status: Status;
  payee: string;
  payeeAddr: string;
  ccySymbol: string;
  /** The order's amount as the currency writes it: two decimals, or none for rupiah and dong. */
  fiatLabel: string;
  usdcAmt: string;
  /** The coin this order locked. */
  coinSym: string;
  balance: string | null;
  placeTx: string | null;
  error: string | null;
  onConfirmReceived: () => void;
  onDispute: () => void;
  onDone: () => void;
  /** Whether the shop's address still needs pushing on chain. */
  needsAddress: boolean;
  /** Whether the merchant's encryption key has arrived to send it to. */
  merchantKeyReady: boolean;
  pushingAddress: boolean;
  /** The resolvers' progress, while the order is frozen. */
  disputePanel: React.ReactNode;
  onSendAddress: () => void;
  disputing: boolean;
}) {
  const {
    status,
    payee,
    payeeAddr,
    ccySymbol,
    fiatLabel,
    usdcAmt,
    coinSym,
    balance,
    placeTx,
    error,
    onConfirmReceived,
    onDispute,
    onDone,
    needsAddress,
    merchantKeyReady,
    pushingAddress,
    onSendAddress,
    disputing,
    disputePanel,
  } = props;
  // Freezing is not undone by anyone but the resolvers, so it takes a
  // second tap, as the merchant's "Something's wrong" does.
  const [confirmFreeze, setConfirmFreeze] = useState(false);

  const meta: {
    icon: React.ReactNode;
    title: string;
    sub: string;
  } = (() => {
    switch (status) {
      case "placing":
        return { icon: <Spinner />, title: `Locking ${coinSym}`, sub: "Signing on Cardano…" };
      case "placed":
        return {
          icon: <Spinner />,
          title: "Waiting for a merchant",
          sub: "A liquidity partner will pick this up in a few seconds.",
        };
      case "accepted":
        return {
          icon: <Spinner />,
          title: "Merchant accepted",
          sub: needsAddress
            ? `Send them the shop's QR and they'll pay ${ccySymbol}${fiatLabel} to ${payee}.`
            : `Paying ${ccySymbol}${fiatLabel} to ${payee} from their bank now.`,
        };
      case "merchant_paid":
        return {
          icon: <Bell />,
          title: `Did ${ccySymbol}${fiatLabel} land?`,
          sub: `Merchant says they sent it to ${payeeAddr}. Ask the shop whether it arrived.`,
        };
      case "confirming":
        return { icon: <Spinner />, title: "Recording confirmation", sub: "" };
      case "paid":
        return {
          icon: <Hourglass />,
          title: "Merchant says they paid",
          sub: `You have a dispute window to say otherwise. Leave it to run out and the merchant claims the ${coinSym}.`,
        };
      case "completed":
        return { icon: <Check />, title: "Payment complete", sub: `${coinSym} released to the merchant.` };
      case "expired":
        return {
          icon: <Warn />,
          title: "No merchant picked this up",
          sub: `The 10-minute accept window passed. Your ${coinSym} is still locked in escrow. Reclaim it below, then try again.`,
        };
      case "reclaimed":
        return { icon: <Check />, title: `${coinSym} reclaimed`, sub: "Funds are back in your wallet." };
      case "disputed":
        return {
          icon: <Hourglass />,
          title: "Disputed: the escrow is frozen",
          sub: "Neither you nor the merchant can move it now. The resolvers decide who gets it.",
        };
      case "resolved":
        return {
          icon: <Check />,
          title: "Dispute settled",
          sub: `The escrow has paid out. Your ${coinSym} balance shows the result.`,
        };
      case "error":
        return { icon: <Warn />, title: "Something went wrong", sub: error ?? "" };
      default:
        return { icon: null, title: "", sub: "" };
    }
  })();

  return (
    <>
      <div className="mb-8">
        <div className="text-xs uppercase tracking-wider text-[color:var(--text-muted)] mb-2">
          Paying {payee}
        </div>
        <div className="flex items-baseline gap-3 flex-wrap">
          <span className="display text-3xl leading-tight">
            {ccySymbol}
            {fiatLabel}
          </span>
          <span className="font-mono text-sm text-[color:var(--text-muted)]">
            {usdcAmt} {coinSym}
          </span>
        </div>
        {balance != null && (
          <div className="mt-1 font-mono text-xs text-[color:var(--text-faint)]">
            balance {balance} {coinSym}
          </div>
        )}
      </div>

      <div className="flex items-start gap-4 mb-8">
        <div className="shrink-0 mt-1">{meta.icon}</div>
        <div className="flex-1">
          <div className="display text-2xl leading-tight">{meta.title}</div>
          {meta.sub && (
            <div className="text-sm text-[color:var(--text-muted)] mt-1">{meta.sub}</div>
          )}
        </div>
      </div>

      {error && (
        <div className="mb-4 p-3 rounded border border-[color:var(--warning)] bg-[color:var(--warning)]/10 text-sm text-[color:var(--warning)] break-all">
          {error}
        </div>
      )}

      {status === "accepted" && needsAddress && (
        <div className="mb-4 p-3 rounded border border-[color:var(--border)]">
          <div className="text-sm font-medium mb-1">
            Send the shop&rsquo;s QR to the merchant
          </div>
          <div className="text-sm text-[color:var(--text-muted)] mb-3">
            Encrypted to the merchant&rsquo;s key so only they can read it.
            They can&rsquo;t pay the shop until you send it.
          </div>
          <button
            type="button"
            onClick={onSendAddress}
            disabled={pushingAddress || !merchantKeyReady}
            className="btn btn-primary py-3 text-sm w-full disabled:opacity-50"
          >
            {pushingAddress ? "Sending…" : merchantKeyReady ? "Send it securely" : "Getting the merchant’s key…"}
          </button>
        </div>
      )}

      {status === "confirming" && (
        <div className="mb-4 p-3 rounded border border-[color:var(--border)] text-sm text-[color:var(--text-muted)]">
          Waiting for your wallet&apos;s signature. If no wallet window
          appeared, click your wallet&apos;s icon in the Chrome toolbar:
          the request is waiting there.
        </div>
      )}

      {status === "merchant_paid" && (
        <div className="flex flex-col gap-2 mb-6">
          <button
            type="button"
            onClick={() => {
              console.log("[button] Yes received clicked");
              onConfirmReceived();
            }}
            disabled={disputing}
            className="btn btn-primary py-4 text-base disabled:opacity-50"
          >
            Yes, received
          </button>
          <button
            type="button"
            onClick={() => {
              if (!confirmFreeze) return setConfirmFreeze(true);
              onDispute();
            }}
            disabled={disputing}
            className="btn btn-ghost py-4 text-base text-sm disabled:opacity-50"
          >
            {disputing
              ? "Freezing the escrow…"
              : confirmFreeze
                ? "Tap again to freeze the escrow for the resolvers"
                : "No, I never got the money"}
          </button>
        </div>
      )}

      {status === "disputed" && disputePanel && <div className="mb-6 text-sm">{disputePanel}</div>}

      {(status === "completed" || status === "reclaimed" || status === "resolved") && (
        <button onClick={onDone} className="btn btn-primary w-full py-4 mb-6">
          Back home
        </button>
      )}

      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs font-mono text-[color:var(--text-muted)]">
        {placeTx && (
          <a
            href={scanTxUrl(placeTx) ?? undefined}
            target="_blank"
            rel="noopener"
            className="hover:text-[color:var(--accent-strong)]"
          >
            place ↗
          </a>
        )}
        {(status === "paid" || status === "completed") && (
          <span className="text-[color:var(--text-faint)]">
            markPaid signed ✓
          </span>
        )}
      </div>
    </>
  );
}

// --- tiny icon set -------------------------------------------------------

function Spinner() {
  return (
    <span className="block w-6 h-6 rounded-full border-2 border-[color:var(--accent)] border-t-transparent animate-spin" />
  );
}
function Check() {
  return (
    <span className="w-6 h-6 rounded-full bg-[color:var(--accent)] text-white flex items-center justify-center text-sm">
      ✓
    </span>
  );
}
function Bell() {
  return (
    <span className="w-6 h-6 rounded-full bg-[color:var(--accent-soft)] border border-[color:var(--accent)] flex items-center justify-center text-xs text-[color:var(--accent-strong)]">
      ●
    </span>
  );
}
function Hourglass() {
  return (
    <span className="w-6 h-6 rounded-full border border-[color:var(--border-soft)] flex items-center justify-center text-xs text-[color:var(--text-muted)]">
      ⌛
    </span>
  );
}
function Warn() {
  return (
    <span className="w-6 h-6 rounded-full bg-[color:var(--warning)] text-white flex items-center justify-center text-xs">
      !
    </span>
  );
}

const noSubscribe = () => () => {};

export default function PayPage() {
  // The order's details are after "#", which only the browser can read, so
  // the server (and the first render that hydrates it) shows the fallback.
  const inBrowser = useSyncExternalStore(noSubscribe, () => true, () => false);
  const loading = <div className="p-10 text-center">Loading…</div>;
  if (!inBrowser) return loading;
  return (
    <Suspense fallback={loading}>
      <PayInner />
    </Suspense>
  );
}
