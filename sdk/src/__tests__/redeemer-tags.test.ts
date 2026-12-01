/**
 * Guards the one invariant that silently breaks everything: a constructor's
 * POSITION in the Aiken declaration is its on-chain tag, and types.ts has to
 * agree. A roundtrip test cannot catch drift here — `Data.to` then
 * `Data.from` with the same wrong schema agrees with itself perfectly, and
 * the mismatch only shows up as a script failure on chain.
 *
 * So these tests read the Aiken source and assert the encoded tag against
 * the declaration order found there. Reorder either side and this fails.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Constr, Data } from "@lucid-evolution/lucid";
import { Action, OrderSchema, StatusSchema } from "../types.js";

const TYPES_AK = new URL("../../../escrow/lib/qrpay/types.ak", import.meta.url)
  .pathname;

/** Constructor names of an Aiken sum type, in declaration order. */
function aikenConstructors(source: string, typeName: string): string[] {
  const start = source.indexOf(`pub type ${typeName} {`);
  if (start === -1) throw new Error(`type ${typeName} not found in types.ak`);
  const open = source.indexOf("{", start);

  let depth = 0;
  let end = -1;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end === -1) throw new Error(`unterminated ${typeName} block`);

  const names: string[] = [];
  let nest = 0;
  for (const raw of source.slice(open + 1, end).split("\n")) {
    const line = raw.trim();
    // A constructor's own payload braces can span lines; only collect at
    // the top level of the block.
    if (nest === 0 && /^[A-Z][A-Za-z0-9_]*/.test(line)) {
      names.push(line.match(/^[A-Z][A-Za-z0-9_]*/)![0]);
    }
    nest += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
  }
  return names;
}

/** Record field names of an Aiken product type, in declaration order. */
function aikenFields(source: string, typeName: string): string[] {
  const start = source.indexOf(`pub type ${typeName} {`);
  if (start === -1) throw new Error(`type ${typeName} not found in types.ak`);
  const open = source.indexOf("{", start);

  let depth = 0;
  let end = -1;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end === -1) throw new Error(`unterminated ${typeName} block`);

  const names: string[] = [];
  for (const raw of source.slice(open + 1, end).split("\n")) {
    const m = raw.trim().match(/^([a-z_][a-z0-9_]*)\s*:/);
    if (m) names.push(m[1]);
  }
  return names;
}

/** The encoded constructor index of a value, read back off the CBOR. */
function tagOf(value: unknown, schema: unknown): number {
  const decoded = Data.from(Data.to(value as never, schema as never));
  if (!(decoded instanceof Constr))
    throw new Error("expected a constructor, got " + typeof decoded);
  return Number(decoded.index);
}

/** One sample value per Action constructor. */
const ACTION_SAMPLES: Record<string, typeof Action> = {
  Accept: {
    Accept: {
      merchant: "22".repeat(28),
      merchant_pubkey: "0403".repeat(16),
      merchant_aid: "4547513373367734526c457a5f375937645363366a6256497856684758586e62415f30316e477a56765a3246",
      max_order_usdc: 5_000_000n,
    },
  },
  SetPaymentAddr: { SetPaymentAddr: { encrypted: "cafe" } },
  MarkPaid: "MarkPaid",
  Complete: "Complete",
  CancelUnaccepted: "CancelUnaccepted",
  Refund: "Refund",
  RaiseDispute: "RaiseDispute",
  Resolve: { Resolve: { to_merchant: true } },
  ConfirmAndRelease: "ConfirmAndRelease",
  TimeoutRefund: "TimeoutRefund",
};

const source = readFileSync(TYPES_AK, "utf8");

describe("Action tags match the Aiken declaration", () => {
  const constructors = aikenConstructors(source, "Action");

  it("parses every constructor out of types.ak", () => {
    expect(constructors.length).toBeGreaterThan(0);
    expect(constructors).toEqual([
      "Accept",
      "SetPaymentAddr",
      "MarkPaid",
      "Complete",
      "CancelUnaccepted",
      "Refund",
      "RaiseDispute",
      "Resolve",
      "ConfirmAndRelease",
      "TimeoutRefund",
    ]);
  });

  it("covers the Aiken type exactly — no missing or stale variants", () => {
    expect(Object.keys(ACTION_SAMPLES).sort()).toEqual([...constructors].sort());
  });

  it.each(constructors.map((name, index) => ({ name, index })))(
    "$name encodes as constructor $index",
    ({ name, index }) => {
      expect(tagOf(ACTION_SAMPLES[name], Action)).toBe(index);
    },
  );

  /**
   * The invariant is that a constructor's index never changes, not that
   * any one of them is forever last — new redeemers are appended, so
   * "last" moves. Pinning the indices says what actually matters: an
   * order placed under an older SDK still decodes.
   */
  it("never shifts an existing tag: new redeemers are appended", () => {
    const pinned: Record<string, number> = {
      Accept: 0,
      SetPaymentAddr: 1,
      MarkPaid: 2,
      Complete: 3,
      CancelUnaccepted: 4,
      Refund: 5,
      RaiseDispute: 6,
      Resolve: 7,
      ConfirmAndRelease: 8,
      TimeoutRefund: 9,
    };
    for (const [name, index] of Object.entries(pinned))
      expect(constructors.indexOf(name)).toBe(index);
  });
});

describe("Status tags match the Aiken declaration", () => {
  const constructors = aikenConstructors(source, "Status");

  it("parses the lifecycle in order", () => {
    expect(constructors).toEqual(["Placed", "Accepted", "Paid", "Disputed"]);
  });

  it.each(constructors.map((name, index) => ({ name, index })))(
    "$name encodes as constructor $index",
    ({ name, index }) => {
      expect(tagOf(name, StatusSchema)).toBe(index);
    },
  );
});

describe("ConfirmAndRelease on the wire", () => {
  it("is a payload-free redeemer", () => {
    const decoded = Data.from(Data.to("ConfirmAndRelease", Action));
    expect(decoded).toBeInstanceOf(Constr);
    expect((decoded as Constr<unknown>).fields).toEqual([]);
  });

  it("does not collide with any other redeemer", () => {
    const tags = Object.values(ACTION_SAMPLES).map((a) => tagOf(a, Action));
    expect(new Set(tags).size).toBe(tags.length);
  });

  it("has the same datum fields, in the same order, as the Aiken Order", () => {
    // A1 adds a redeemer, not datum fields. Field ORDER is the CBOR layout,
    // so a reorder on either side silently misreads every order on chain.
    const fields = (OrderSchema as unknown as {
      anyOf: Array<{ fields: Array<{ title?: string }> }>;
    }).anyOf[0].fields.map((f) => f.title);

    expect(fields).toEqual(aikenFields(source, "Order"));
  });
});
