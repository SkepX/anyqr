/**
 * The escrow on an emulated ledger: real transactions, built by this SDK
 * or by an attacker, evaluated against a compiled blueprint, with time
 * that moves.
 *
 * WHY. The Aiken suite calls the validator with hand-made contexts, so it
 * cannot show that the SDK's validity ranges satisfy the validator's
 * reading of them, or that an attacker's range really lands on a ledger.
 * Review-v1 F-01 was exactly that gap: every unit test passed while a
 * backdated range defeated every deadline.
 *
 * Runs only when ESCROW_BLUEPRINT names a blueprint, because it is slow
 * and its verdicts depend on which build is named:
 *
 *   ESCROW_BLUEPRINT=../escrow/plutus.json npx vitest run escrow-emulator
 *
 * Against a build with the review-v1 fixes, every test passes. Against the
 * build deployed before them (29c70ce0…), the honest paths still pass, so
 * this SDK works with it, and every "attack" test fails because the attack
 * lands: the exploit, confirmed on a ledger.
 */
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  Data,
  Emulator,
  Lucid,
  generateEmulatorAccountFromPrivateKey,
  paymentCredentialOf,
  type EmulatorAccount,
  type LucidEvolution,
  type TxBuilder,
  type TxSignBuilder,
} from "@lucid-evolution/lucid";
import { escrowValidator, type Blueprint } from "../blueprint.js";
import { createClient, type QrpayClient, type StoredOrder } from "../client.js";
import { Action, OrderDatum } from "../types.js";
import {
  acceptOrder,
  cancelUnaccepted,
  complete,
  confirmAndRelease,
  markPaid,
  placeOrder,
  raiseDispute,
  refund,
  resolveDispute,
  setPaymentAddr,
  timeoutRefund,
} from "../index.js";

const BLUEPRINT = process.env.ESCROW_BLUEPRINT;

const POLICY = "c4".repeat(28);
const NAME = "5553444d";
const COIN = POLICY + NAME;
const AID = "EGQ3s6w4RlEz_7Y7dSc6jbVIxVhGXXnbA_01nGzVvZ2F";
const AID_HEX = Buffer.from(AID, "ascii").toString("hex");
const PUBKEY = "02".repeat(33);
const MIN = 60_000;
const HOUR = 60 * MIN;
const AMOUNT = 1_000_000n;
const FEE = (AMOUNT * 25n) / 10_000n;

describe.skipIf(!BLUEPRINT)("escrow on an emulated ledger", () => {
  let emulator: Emulator;
  const acct: Record<string, EmulatorAccount> = {};
  const lucidOf: Record<string, LucidEvolution> = {};
  const clientOf: Record<string, QrpayClient> = {};
  const pkh = (who: string) => paymentCredentialOf(acct[who]!.address).hash;
  const coinAt = async (who: string) =>
    (await emulator.getUtxos(acct[who]!.address)).reduce((n, u) => n + (u.assets[COIN] ?? 0n), 0n);
  const now = () => emulator.now();
  const block = () => emulator.awaitBlock(1);
  const wait = (ms: number) => emulator.awaitSlot(Math.ceil(ms / 1000));

  beforeAll(async () => {
    const who = ["buyer", "merchant", "stranger", "r1", "r2", "r3", "fee"];
    for (const w of who)
      acct[w] = generateEmulatorAccountFromPrivateKey({
        lovelace: 5_000_000_000n,
        ...(w === "buyer" ? { [COIN]: 1_000_000_000n } : {}),
      });
    emulator = new Emulator(who.map((w) => acct[w]!));
    // The SDK reads the clock from Date.now(); on an emulated ledger the
    // clock is the emulator's.
    vi.spyOn(Date, "now").mockImplementation(() => emulator.now());
    // Every Lucid instance fixes the slot clock when it is created, so all
    // are created before time moves.
    const blueprint = JSON.parse(readFileSync(BLUEPRINT!, "utf8")) as Blueprint;
    const resolvers = { keys: [pkh("r1"), pkh("r2"), pkh("r3")], threshold: 2 };
    const validator = escrowValidator(blueprint, {
      feePkh: pkh("fee"),
      minFeeBps: 25,
      settlement: { stablecoins: [{ policyId: POLICY, assetName: NAME }], resolvers },
    });
    for (const w of who) {
      const l = await Lucid(emulator, "Custom");
      l.selectWallet.fromPrivateKey(acct[w]!.privateKey);
      lucidOf[w] = l;
      clientOf[w] = createClient({
        lucid: l,
        validator,
        usdc: { policyId: POLICY, assetName: NAME },
        adminPkh: pkh("fee"),
        resolvers,
        fee: { bps: 25, address: acct.fee!.address },
      });
    }
    // Far enough from slot zero that a range can be backdated 50 hours.
    wait(60 * HOUR);
  });

  /* -- helpers ------------------------------------------------------------ */

  const ok = async <T,>(r: unknown): Promise<T> => {
    const x = r as { isOk(): boolean; value: T; error: { message?: string } };
    if (!x.isOk()) throw new Error(String(x.error?.message ?? x.error));
    return x.value;
  };
  let seq = 0;
  const newId = () => (++seq).toString(16).padStart(16, "0");
  const orders = async (id: string) =>
    (await clientOf.buyer!.listOrders()).unwrapOr([] as StoredOrder[]).filter((o) => o.datum.order_id === id);
  const order = async (id: string) => (await orders(id))[0] ?? null;

  const place = async (id = newId(), windows: { acceptWindowMin?: number; completeWindowMin?: number } = {}) => {
    await ok(
      await placeOrder(clientOf.buyer!).execute({
        orderId: id,
        usdcAmount: AMOUNT,
        fiatAmount: 85_00n,
        fiatCurrency: "INR",
        acceptWindowMin: 10,
        completeWindowMin: 30,
        ...windows,
      }),
    );
    block();
    return id;
  };
  const accept = async (id: string) => {
    await ok(
      await acceptOrder(clientOf.merchant!).execute({
        orderId: id,
        merchantPublicKey: PUBKEY,
        merchantAid: AID,
        maxOrderUsdc: AMOUNT,
      }),
    );
    block();
  };
  const share = async (id: string) => {
    await ok(await setPaymentAddr(clientOf.buyer!).execute({ orderId: id, encrypted: "c0ffee" }));
    block();
  };
  const markedPaid = async (id: string) => {
    await ok(await markPaid(clientOf.merchant!).execute({ orderId: id }));
    block();
  };
  const ruling = async (id: string, toMerchant: boolean) => {
    const prepared = await ok<TxSignBuilder>(
      await resolveDispute(clientOf.r1!).prepare({
        orderId: id,
        toMerchant,
        targetAddress: (toMerchant ? acct.merchant! : acct.buyer!).address,
        signers: [pkh("r1"), pkh("r2")],
      }),
    );
    await (await prepared.sign.withWallet().sign.withPrivateKey(acct.r2!.privateKey).complete()).submit();
    block();
  };

  /**
   * Did this transaction land? Building it runs the scripts, so a refusal
   * shows up here as a build failure. On the build deployed before
   * review-v1 every attack below returns true.
   */
  const lands = async (who: string, build: (tx: TxBuilder) => TxBuilder) => {
    try {
      const built = await build(lucidOf[who]!.newTx()).complete({ setCollateral: 2_000_000n });
      await (await built.sign.withWallet().complete()).submit();
      block();
      return true;
    } catch (e) {
      // LANDS_DEBUG=1 shows why, to tell a refusal from a malformed attack.
      if (process.env.LANDS_DEBUG) console.log("[refused]", String(e).slice(0, 600));
      return false;
    }
  };

  const c = () => clientOf.buyer!;
  const tokenOf = (id: string) => c().scriptHash + id;
  const redeem = (r: typeof Action) => Data.to(r, Action);
  const inline = (d: typeof OrderDatum) => ({ kind: "inline" as const, value: Data.to(d, OrderDatum) });
  const escrowed = (id: string) => ({ [COIN]: AMOUNT, [tokenOf(id)]: 1n });

  /** One order moved on by its own transaction, with the range the signer picks. */
  const continueOne = (
    who: string,
    o: StoredOrder,
    r: typeof Action,
    next: typeof OrderDatum,
    from: number,
    to?: number,
  ) =>
    lands(who, (tx) => {
      let t = tx
        .collectFrom([o.utxo], redeem(r))
        .attach.SpendingValidator(c().cfg.validator)
        .pay.ToContract(c().scriptAddress, inline(next), escrowed(o.datum.order_id))
        .addSignerKey(pkh(who))
        .validFrom(from);
      if (to !== undefined) t = t.validTo(to);
      return t;
    });

  /** A lock built by hand: every datum field the caller's to choose. */
  const lockDatum = (id: string, acceptDl: number, completeDl: number): typeof OrderDatum => ({
    order_id: id,
    user: pkh("buyer"),
    merchant: null,
    merchant_pubkey: "",
    usdc_policy: POLICY,
    usdc_name: NAME,
    usdc_amount: AMOUNT,
    fiat_currency: Buffer.from("INR").toString("hex"),
    fiat_amount: 85_00n,
    encrypted_payment_addr: "",
    status: "Placed",
    accept_deadline: BigInt(acceptDl),
    complete_deadline: BigInt(completeDl),
    dispute_deadline: 0n,
    admin: pkh("fee"),
    merchant_aid: null,
    max_order_usdc: null,
    fee_bps: 25n,
    fee_addr: pkh("fee"),
    resolve_deadline: 0n,
    resolvers: [pkh("r1"), pkh("r2"), pkh("r3")],
    resolver_threshold: 2n,
  });
  const lockByHand = (datum: typeof OrderDatum, from: number, to: number) =>
    lands("buyer", (tx) =>
      tx
        .mintAssets({ [tokenOf(datum.order_id)]: 1n }, Data.void())
        .attach.MintingPolicy(c().cfg.validator)
        .pay.ToContract(c().scriptAddress, inline(datum), escrowed(datum.order_id))
        .validFrom(from)
        .validTo(to),
    );

  const acceptBy = (o: StoredOrder) => ({
    redeemer: {
      Accept: { merchant: pkh("merchant"), merchant_pubkey: PUBKEY, merchant_aid: AID_HEX, max_order_usdc: AMOUNT },
    } as typeof Action,
    next: {
      ...o.datum,
      merchant: pkh("merchant"),
      merchant_pubkey: PUBKEY,
      merchant_aid: AID_HEX,
      max_order_usdc: AMOUNT,
      status: "Accepted",
    } as typeof OrderDatum,
  });

  /**
   * Two orders with one id and IDENTICAL datums, as an attacker locks them
   * (two locks, since one lock mints one token), walked by hand to `stage`,
   * one honest transaction each.
   */
  const twins = async (stage: "Placed" | "Accepted" | "Shared" | "Paid") => {
    const id = newId();
    const t = now();
    const datum = lockDatum(id, t + 20 * MIN, t + 60 * MIN);
    for (let i = 0; i < 2; i++) expect(await lockByHand(datum, now() - MIN, now() + 5 * MIN)).toBe(true);
    expect(await orders(id)).toHaveLength(2);
    if (stage === "Placed") return id;
    for (const o of await orders(id)) {
      const a = acceptBy(o);
      expect(await continueOne("merchant", o, a.redeemer, a.next, now() - MIN, now() + 5 * MIN)).toBe(true);
    }
    if (stage === "Accepted") return id;
    for (const o of await orders(id))
      expect(
        await continueOne(
          "buyer",
          o,
          { SetPaymentAddr: { encrypted: "c0ffee" } },
          { ...o.datum, encrypted_payment_addr: "c0ffee" },
          now() - MIN,
          now() + 5 * MIN,
        ),
      ).toBe(true);
    if (stage === "Shared") return id;
    for (const o of await orders(id)) {
      const end = now() + 5 * MIN;
      expect(
        await continueOne(
          "merchant",
          o,
          "MarkPaid",
          { ...o.datum, status: "Paid", dispute_deadline: BigInt(end + 15 * MIN) },
          now() - MIN,
          end,
        ),
      ).toBe(true);
    }
    return id;
  };

  /* -- every honest path, through the SDK --------------------------------- */

  describe("honest paths", () => {
    it("the buyer confirms and the merchant is paid at once, fee to the fee address", async () => {
      const id = await place();
      await accept(id);
      await share(id);
      const m = await coinAt("merchant");
      const f = await coinAt("fee");
      await ok(await confirmAndRelease(c()).execute({ orderId: id, merchantAddress: acct.merchant!.address }));
      block();
      expect(await order(id)).toBeNull();
      expect((await coinAt("merchant")) - m).toBe(AMOUNT - FEE);
      expect((await coinAt("fee")) - f).toBe(FEE);
    });

    it("the buyer confirms after the merchant marked paid, without waiting out the window", async () => {
      const id = await place();
      await accept(id);
      await share(id);
      await markedPaid(id);
      await ok(await confirmAndRelease(c()).execute({ orderId: id, merchantAddress: acct.merchant!.address }));
      block();
      expect(await order(id)).toBeNull();
    });

    it("the merchant marks paid; the window is real; the claim lands only after it", async () => {
      const id = await place();
      await accept(id);
      await share(id);
      await markedPaid(id);
      const paid = (await order(id))!;
      expect(paid.datum.status).toBe("Paid");
      // At least 15 minutes from the latest the mark could land.
      expect(Number(paid.datum.dispute_deadline) - now()).toBeGreaterThanOrEqual(15 * MIN);
      expect(Number(paid.datum.dispute_deadline) - now()).toBeLessThanOrEqual(30 * MIN);
      const early = await complete(clientOf.merchant!).prepare({ orderId: id });
      const landedEarly = early.isOk()
        ? await (await early.value.sign.withWallet().complete()).submit().then(() => true, () => false)
        : false;
      expect(landedEarly).toBe(false);
      wait(25 * MIN);
      const m = await coinAt("merchant");
      await ok(await complete(clientOf.merchant!).execute({ orderId: id }));
      block();
      expect(await order(id)).toBeNull();
      expect((await coinAt("merchant")) - m).toBe(AMOUNT - FEE);
    });

    it("the buyer cancels before anyone accepts", async () => {
      const id = await place();
      const b = await coinAt("buyer");
      await ok(await cancelUnaccepted(c()).execute({ orderId: id }));
      block();
      expect(await order(id)).toBeNull();
      expect((await coinAt("buyer")) - b).toBe(AMOUNT);
    });

    it("a merchant who never pays: no refund before the complete deadline, a full one after", async () => {
      const id = await place();
      await accept(id);
      const early = await refund(c()).prepare({ orderId: id });
      const landedEarly = early.isOk()
        ? await (await early.value.sign.withWallet().complete()).submit().then(() => true, () => false)
        : false;
      expect(landedEarly).toBe(false);
      wait(31 * MIN);
      const b = await coinAt("buyer");
      await ok(await refund(c()).execute({ orderId: id }));
      block();
      expect(await order(id)).toBeNull();
      expect((await coinAt("buyer")) - b).toBe(AMOUNT);
    });

    it("the merchant disputes an unconfirmed order; two of three resolvers rule for the merchant", async () => {
      const id = await place();
      await accept(id);
      await share(id);
      await ok(await raiseDispute(clientOf.merchant!).execute({ orderId: id }));
      block();
      const d = (await order(id))!;
      expect(d.datum.status).toBe("Disputed");
      expect(Number(d.datum.resolve_deadline) - now()).toBeGreaterThanOrEqual(48 * HOUR);
      expect(Number(d.datum.resolve_deadline) - now()).toBeLessThanOrEqual(49 * HOUR);
      const m = await coinAt("merchant");
      await ruling(id, true);
      expect(await order(id)).toBeNull();
      expect((await coinAt("merchant")) - m).toBe(AMOUNT);
    });

    it("the buyer disputes inside the window; two of three resolvers rule for the buyer", async () => {
      const id = await place();
      await accept(id);
      await share(id);
      await markedPaid(id);
      await ok(await raiseDispute(c()).execute({ orderId: id }));
      block();
      const b = await coinAt("buyer");
      await ruling(id, false);
      expect(await order(id)).toBeNull();
      expect((await coinAt("buyer")) - b).toBe(AMOUNT);
    });

    it("an unruled dispute waits its 48 hours, then anyone may refund the buyer", async () => {
      const id = await place();
      await accept(id);
      await share(id);
      await ok(await raiseDispute(c()).execute({ orderId: id }));
      block();
      expect((await timeoutRefund(clientOf.stranger!).prepare({ orderId: id, targetAddress: acct.buyer!.address })).isOk()).toBe(false);
      wait(49 * HOUR);
      const b = await coinAt("buyer");
      await ok(await timeoutRefund(clientOf.stranger!).execute({ orderId: id, targetAddress: acct.buyer!.address }));
      block();
      expect(await order(id)).toBeNull();
      expect((await coinAt("buyer")) - b).toBe(AMOUNT);
    });

    it("the SDK's default windows still place and accept", async () => {
      const id = newId();
      await ok(
        await placeOrder(c()).execute({ orderId: id, usdcAmount: AMOUNT, fiatAmount: 85_00n, fiatCurrency: "INR" }),
      );
      block();
      await accept(id);
      expect((await order(id))!.datum.status).toBe("Accepted");
    });

    it("accepting 40 seconds before the accept deadline still lands", async () => {
      const id = await place();
      wait(10 * MIN - 40_000);
      await accept(id);
      expect((await order(id))!.datum.status).toBe("Accepted");
    });

    it("disputing with a minute of the window left still lands; after it closes the SDK refuses", async () => {
      const late = await place();
      await accept(late);
      await share(late);
      await markedPaid(late);
      const deadline = Number((await order(late))!.datum.dispute_deadline);
      wait(deadline - now() - MIN);
      await ok(await raiseDispute(c()).execute({ orderId: late }));
      block();
      expect((await order(late))!.datum.status).toBe("Disputed");

      const closed = await place();
      await accept(closed);
      await share(closed);
      await markedPaid(closed);
      wait(31 * MIN);
      expect((await raiseDispute(c()).prepare({ orderId: closed })).isOk()).toBe(false);
    });

    it("two orders that share an id still settle, one transaction each", async () => {
      const id = await twins("Shared");
      for (let i = 0; i < 2; i++) {
        await ok(await confirmAndRelease(c()).execute({ orderId: id, merchantAddress: acct.merchant!.address }));
        block();
      }
      expect(await orders(id)).toHaveLength(0);
    });
  });

  /* -- F-01: a range the signer backdates --------------------------------- */

  describe("F-01 attacks are refused", () => {
    it("a lock whose accept deadline has already passed, by backdating", async () => {
      const t = now();
      expect(await lockByHand(lockDatum(newId(), t - HOUR, t + HOUR), t - 2 * HOUR, t + MIN)).toBe(false);
      // The same lock with a live deadline lands.
      expect(await lockByHand(lockDatum(newId(), t + 10 * MIN, t + 30 * MIN), t - MIN, t + 5 * MIN)).toBe(true);
    });

    it("an accept an hour after the accept deadline, by backdating", async () => {
      const id = await place();
      wait(70 * MIN);
      const o = (await order(id))!;
      const a = acceptBy(o);
      expect(await continueOne("merchant", o, a.redeemer, a.next, now() - 2 * HOUR, now() + MIN)).toBe(false);
    });

    it("a merchant's MarkPaid backdated a day, writing a window that closed long ago", async () => {
      const id = await place();
      await accept(id);
      await share(id);
      const o = (await order(id))!;
      const back = now() - 24 * HOUR;
      const next = { ...o.datum, status: "Paid", dispute_deadline: BigInt(back + 15 * MIN) } as typeof OrderDatum;
      expect(await continueOne("merchant", o, "MarkPaid", next, back, now() + 5 * MIN)).toBe(false);
      expect(await continueOne("merchant", o, "MarkPaid", next, back)).toBe(false);
      // The order is untouched: the buyer can still confirm normally.
      expect((await order(id))!.datum.status).toBe("Accepted");
    });

    it("a buyer's dispute backdated 50 hours after the merchant marked paid, so the timeout is already past", async () => {
      const id = await place();
      await accept(id);
      await share(id);
      await markedPaid(id);
      const o = (await order(id))!;
      const back = now() - 50 * HOUR;
      const next = { ...o.datum, status: "Disputed", resolve_deadline: BigInt(back + 48 * HOUR) } as typeof OrderDatum;
      expect(await continueOne("buyer", o, "RaiseDispute", next, back, now() + 5 * MIN)).toBe(false);
      expect(await continueOne("buyer", o, "RaiseDispute", next, back)).toBe(false);
    });

    it("a buyer's dispute backdated past the complete deadline, after the merchant paid the shop", async () => {
      const id = await place();
      await accept(id);
      await share(id);
      wait(31 * MIN);
      const o = (await order(id))!;
      const back = now() - 50 * HOUR;
      const next = { ...o.datum, status: "Disputed", resolve_deadline: BigInt(back + 48 * HOUR) } as typeof OrderDatum;
      expect(await continueOne("buyer", o, "RaiseDispute", next, back, now() + 5 * MIN)).toBe(false);
    });
  });

  /* -- F-02: two orders, one id, one transaction --------------------------- */

  describe("F-02 attacks are refused", () => {
    it("the buyer releases two same-id orders and pays the merchant for one", async () => {
      const id = await twins("Shared");
      const both = await orders(id);
      const landed = await lands("buyer", (tx) =>
        tx
          .collectFrom(both.map((o) => o.utxo), redeem("ConfirmAndRelease"))
          .attach.SpendingValidator(c().cfg.validator)
          .mintAssets({ [tokenOf(id)]: -1n }, Data.void())
          .attach.MintingPolicy(c().cfg.validator)
          .pay.ToAddress(acct.merchant!.address, { [COIN]: AMOUNT - FEE })
          .pay.ToAddress(acct.fee!.address, { [COIN]: FEE })
          .addSignerKey(pkh("buyer"))
          .validFrom(now() - MIN)
          .validTo(now() + 5 * MIN),
      );
      expect(landed).toBe(false);
      expect(await orders(id)).toHaveLength(2);
    });

    it("a stranger completes two same-id paid orders, pays the merchant once and keeps the other", async () => {
      const id = await twins("Paid");
      wait(25 * MIN);
      const both = await orders(id);
      const landed = await lands("stranger", (tx) =>
        tx
          .collectFrom(both.map((o) => o.utxo), redeem("Complete"))
          .attach.SpendingValidator(c().cfg.validator)
          .mintAssets({ [tokenOf(id)]: -1n }, Data.void())
          .attach.MintingPolicy(c().cfg.validator)
          .pay.ToAddress(acct.merchant!.address, { [COIN]: AMOUNT - FEE })
          .pay.ToAddress(acct.fee!.address, { [COIN]: FEE })
          .validFrom(now() - MIN)
          .validTo(now() + 5 * MIN),
      );
      expect(landed).toBe(false);
    });

    it("the buyer shares the address on one of two accepted orders and takes the other back", async () => {
      const id = await twins("Accepted");
      const [a, b] = await orders(id);
      const landed = await lands("buyer", (tx) =>
        tx
          .collectFrom([a!.utxo, b!.utxo], redeem({ SetPaymentAddr: { encrypted: "c0ffee" } }))
          .attach.SpendingValidator(c().cfg.validator)
          .pay.ToContract(c().scriptAddress, inline({ ...a!.datum, encrypted_payment_addr: "c0ffee" }), escrowed(id))
          .addSignerKey(pkh("buyer"))
          .validFrom(now() - MIN)
          .validTo(now() + 5 * MIN),
      );
      expect(landed).toBe(false);
    });

    it("the merchant accepts two same-id orders into one and pockets the other", async () => {
      const id = await twins("Placed");
      const [a, b] = await orders(id);
      const acc = acceptBy(a!);
      const landed = await lands("merchant", (tx) =>
        tx
          .collectFrom([a!.utxo, b!.utxo], redeem(acc.redeemer))
          .attach.SpendingValidator(c().cfg.validator)
          .pay.ToContract(c().scriptAddress, inline(acc.next), escrowed(id))
          .addSignerKey(pkh("merchant"))
          .validFrom(now() - MIN)
          .validTo(now() + 5 * MIN),
      );
      expect(landed).toBe(false);
    });
  });
});
