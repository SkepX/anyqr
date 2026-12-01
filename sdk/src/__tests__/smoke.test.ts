import { describe, expect, it } from "vitest";
import { Data } from "@lucid-evolution/lucid";
import { loadBlueprint, pickValidator } from "../blueprint.js";
import { Action, OrderDatum } from "../types.js";
import { resolverSet } from "../client.js";

const BLUEPRINT_PATH = new URL(
  "../../../escrow/plutus.json",
  import.meta.url,
).pathname;

describe("blueprint", () => {
  it("loads and finds the escrow validator", () => {
    const bp = loadBlueprint(BLUEPRINT_PATH);
    expect(bp.validators.length).toBeGreaterThan(0);
    const v = pickValidator(bp, "escrow.escrow.spend");
    expect(v.type).toBe("PlutusV3");
    expect(v.script.length).toBeGreaterThan(100);
  });
});

describe("datum encoding", () => {
  it("roundtrips an Order through Data.to/from", () => {
    const datum: typeof OrderDatum = {
      order_id: "deadbeef",
      user: "11".repeat(28),
      merchant: null,
      merchant_pubkey: "",
      usdc_policy: "aa".repeat(28),
      usdc_name: "55534443",
      usdc_amount: 1_000_000n,
      fiat_currency: Buffer.from("INR", "utf8").toString("hex"),
      fiat_amount: 850_000n,
      encrypted_payment_addr: "",
      status: "Placed",
      accept_deadline: 2_000_000n,
      complete_deadline: 5_000_000n,
      dispute_deadline: 0n,
      admin: "33".repeat(28),
      merchant_aid: null,
      max_order_usdc: null,
      fee_bps: 0n,
      fee_addr: "44".repeat(28),
      resolve_deadline: 0n,
      resolvers: ["33".repeat(28)],
      resolver_threshold: 1n,
    };
    const cbor = Data.to(datum, OrderDatum);
    const back = Data.from(cbor, OrderDatum);
    expect(back).toEqual(datum);
  });

  it("roundtrips an Accepted order with merchant", () => {
    const datum: typeof OrderDatum = {
      order_id: "aabb",
      user: "11".repeat(28),
      merchant: "22".repeat(28),
      merchant_pubkey: "0403".repeat(16),
      usdc_policy: "aa".repeat(28),
      usdc_name: "55534443",
      usdc_amount: 1_000_000n,
      fiat_currency: "494e52",
      fiat_amount: 850_000n,
      encrypted_payment_addr: "cafebabe",
      status: "Accepted",
      accept_deadline: 2_000_000n,
      complete_deadline: 5_000_000n,
      dispute_deadline: 0n,
      admin: "33".repeat(28),
      merchant_aid: "4547513373367734526c457a5f375937645363366a6256497856684758586e62415f30316e477a56765a3246",
      max_order_usdc: 5_000_000n,
      fee_bps: 250n,
      fee_addr: "44".repeat(28),
      resolve_deadline: 0n,
      resolvers: ["33".repeat(28)],
      resolver_threshold: 1n,
    };
    const cbor = Data.to(datum, OrderDatum);
    expect(Data.from(cbor, OrderDatum)).toEqual(datum);
  });
});

describe("action encoding", () => {
  it("encodes each redeemer variant", () => {
    const roundtrip = (a: typeof Action) => {
      const cbor = Data.to(a, Action);
      expect(Data.from(cbor, Action)).toEqual(a);
    };

    roundtrip({
      Accept: {
        merchant: "22".repeat(28),
        merchant_pubkey: "0403".repeat(16),
        merchant_aid: "4547513373367734526c457a5f375937645363366a6256497856684758586e62415f30316e477a56765a3246",
        max_order_usdc: 5_000_000n,
      },
    });
    roundtrip({ SetPaymentAddr: { encrypted: "cafe" } });
    roundtrip("MarkPaid");
    roundtrip("Complete");
    roundtrip("CancelUnaccepted");
    roundtrip("Refund");
    roundtrip("RaiseDispute");
    roundtrip({ Resolve: { to_merchant: true } });
    roundtrip({ Resolve: { to_merchant: false } });
    roundtrip("ConfirmAndRelease");
  });
});

/**
 * The resolver set the datum carries.
 *
 * Validated before signing because the validator refuses these at
 * placement, and a transaction that fails on chain has already cost the
 * buyer a fee.
 */
describe("resolverSet", () => {
  const base = { adminPkh: "33".repeat(28) } as unknown as Parameters<typeof resolverSet>[0];

  it("defaults to a 1-of-1 over adminPkh", () => {
    const s = resolverSet(base);
    expect(s.keys).toEqual(["33".repeat(28)]);
    expect(s.threshold).toBe(1);
  });

  it("passes a well-formed 2-of-3 through", () => {
    const keys = ["33".repeat(28), "44".repeat(28), "55".repeat(28)];
    const s = resolverSet({ ...base, resolvers: { keys, threshold: 2 } } as Parameters<typeof resolverSet>[0]);
    expect(s.threshold).toBe(2);
    expect(s.keys).toHaveLength(3);
  });

  it("refuses a repeated key, which makes a 1-of-N read as an N-of-M", () => {
    const keys = ["33".repeat(28), "33".repeat(28), "44".repeat(28)];
    expect(() =>
      resolverSet({ ...base, resolvers: { keys, threshold: 2 } } as Parameters<typeof resolverSet>[0]),
    ).toThrow(/distinct/);
  });

  it("refuses a threshold of zero, which an unsigned Resolve would satisfy", () => {
    const keys = ["33".repeat(28), "44".repeat(28)];
    expect(() =>
      resolverSet({ ...base, resolvers: { keys, threshold: 0 } } as Parameters<typeof resolverSet>[0]),
    ).toThrow(/outside/);
  });

  it("refuses a threshold nobody can reach", () => {
    const keys = ["33".repeat(28), "44".repeat(28)];
    expect(() =>
      resolverSet({ ...base, resolvers: { keys, threshold: 3 } } as Parameters<typeof resolverSet>[0]),
    ).toThrow(/outside/);
  });

  it("refuses an empty set", () => {
    expect(() =>
      resolverSet({ ...base, resolvers: { keys: [], threshold: 1 } } as Parameters<typeof resolverSet>[0]),
    ).toThrow(/at least one/);
  });
});
