import { Data, paymentCredentialOf } from "@lucid-evolution/lucid";
import { z } from "zod";
import type { QrpayClient } from "../client.js";
import { resolverSet } from "../client.js";
import { OrderDatum } from "../types.js";
import {
  COLLATERAL_LOVELACE,
  executeTx,
  fromTx,
  parseParams,
  VALIDITY_AHEAD_MS,
  VALIDITY_SLACK_MS,
} from "./_prepare.js";
import { feePkh } from "./_common.js";
import { MESSAGE_LABEL, messageMetadata } from "../tag.js";

const ParamsSchema = z.object({
  /** Client-generated unique id — hex, ≤ 64 chars. Recommend random 16 bytes. */
  orderId: z.string().regex(/^[0-9a-f]+$/i).min(4).max(64),
  /** USDC (6dp) locked into escrow. */
  usdcAmount: z.bigint().positive(),
  /**
   * The coin to lock, one of the escrow's listed stablecoins. Defaults to
   * the client's. The minting policy refuses a coin the escrow does not
   * list.
   */
  stablecoin: z
    .object({
      policyId: z.string().regex(/^[0-9a-f]{56}$/),
      assetName: z.string().regex(/^(?:[0-9a-f]{2}){0,32}$/),
    })
    .optional(),
  /** Fiat amount in smallest unit (paise). */
  fiatAmount: z.bigint().positive(),
  /** ISO/informal ccy code, e.g. "INR". */
  fiatCurrency: z.string().min(2).max(6),
  /** Minutes from now until user can cancel a still-unaccepted order. */
  acceptWindowMin: z.number().int().positive().default(5),
  /** Minutes from now after which user can force-refund. */
  completeWindowMin: z.number().int().positive().default(30),
});

export type PlaceOrderParams = z.input<typeof ParamsSchema>;

export const placeOrder = (client: QrpayClient) => {
  const prepare = (raw: PlaceOrderParams) =>
    parseParams(ParamsSchema, raw).asyncAndThen((p) =>
      fromTx(async () => {
        const lucid = client.cfg.lucid;
        const walletAddr = await lucid.wallet().address();
        const userPkh = paymentCredentialOf(walletAddr).hash;
        const now = Date.now();
        const coin = p.stablecoin ?? client.cfg.usdc;

        const datum: typeof OrderDatum = {
          order_id: p.orderId.toLowerCase(),
          user: userPkh,
          merchant: null,
          merchant_pubkey: "",
          usdc_policy: coin.policyId,
          usdc_name: coin.assetName,
          usdc_amount: p.usdcAmount,
          fiat_currency: Buffer.from(p.fiatCurrency, "utf8").toString("hex"),
          fiat_amount: p.fiatAmount,
          encrypted_payment_addr: "",
          status: "Placed",
          accept_deadline: BigInt(now + p.acceptWindowMin * 60_000),
          complete_deadline: BigInt(now + p.completeWindowMin * 60_000),
          dispute_deadline: 0n,
          admin: client.cfg.adminPkh,
          merchant_aid: null,
          max_order_usdc: null,
          // Fixed here, at the one moment the user sees it and signs.
          fee_bps: BigInt(client.cfg.fee?.bps ?? 0),
          fee_addr: feePkh(client),
          // Zero until RaiseDispute starts the 48-hour clock.
          resolve_deadline: 0n,
          // A 1-of-1 over adminPkh unless configured otherwise, so this
          // stays behaviour-compatible while the datum carries the
          // threshold the validator now enforces.
          resolvers: [...resolverSet(client.cfg).keys],
          resolver_threshold: BigInt(resolverSet(client.cfg).threshold),
        };

        // Placing pays INTO the script, so it does not go through
        // beginSpend — it needs the tag attached on its own.
        //
        // AND IT MINTS THE ORDER TOKEN. Paying into a script address does
        // not run the script, so until this minted, the buyer wrote the
        // whole datum — fee rate, fee address, both deadlines — and the
        // validator enforced whatever they had written. Minting is the one
        // moment the chain can read a datum being created, which is why
        // the policy's checks hang off it.
        const tokenUnit = client.scriptHash + datum.order_id;
        const minting = lucid
          .newTx()
          .mintAssets({ [tokenUnit]: 1n }, Data.void());
        // Reference the published validator rather than carrying it.
        const tx = (
          client.cfg.escrowRef
            ? minting.readFrom([client.cfg.escrowRef])
            : minting.attach.MintingPolicy(client.cfg.validator)
        )
          .pay.ToContract(
            client.scriptAddress,
            { kind: "inline", value: Data.to(datum, OrderDatum) },
            { [coin.policyId + coin.assetName]: p.usdcAmount, [tokenUnit]: 1n },
          )
          // The policy reads `accept_deadline > latest`, the window's END,
          // so the window has to close before the accept deadline.
          .validFrom(now - VALIDITY_SLACK_MS)
          .validTo(Math.min(now + VALIDITY_AHEAD_MS, Number(datum.accept_deadline) - 1000));
        type Meta = Parameters<typeof tx.attachMetadata>[1];
        return await tx
          .attachMetadata(
            MESSAGE_LABEL,
            messageMetadata("place", datum.order_id) as unknown as Meta,
          )
          .complete({ setCollateral: COLLATERAL_LOVELACE });
      }),
    );

  const execute = (raw: PlaceOrderParams) => executeTx(prepare(raw));
  return { prepare, execute };
};
