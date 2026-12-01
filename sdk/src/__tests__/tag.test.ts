/**
 * The tag is what makes a transaction countable, so the tests that matter
 * here are the coverage ones: every redeemer must map to a flow step, and
 * every line must fit CIP-20's 64-byte limit. An untagged or over-long
 * transaction is one that does not get counted.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  MESSAGE_LABEL,
  STEP_BY_REDEEMER,
  TAG,
  isAnyqrMessage,
  messageMetadata,
  orderIdOfMessage,
  redeemerName,
  stepOfMessage,
  stepOfRedeemer,
  type Action,
  type FlowStep,
} from "../index.js";

const TYPES_AK = new URL("../../../escrow/lib/qrpay/types.ak", import.meta.url)
  .pathname;

/** Aiken `Action` constructor names, in declaration order. */
function aikenActions(): string[] {
  const source = readFileSync(TYPES_AK, "utf8");
  const start = source.indexOf("pub type Action {");
  const open = source.indexOf("{", start);
  let depth = 0;
  let end = -1;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) {
      end = i;
      break;
    }
  }
  const names: string[] = [];
  let nest = 0;
  for (const raw of source.slice(open + 1, end).split("\n")) {
    const line = raw.trim();
    if (nest === 0 && /^[A-Z][A-Za-z0-9_]*/.test(line))
      names.push(line.match(/^[A-Z][A-Za-z0-9_]*/)![0]);
    nest += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
  }
  return names;
}

const bytes = (s: string) => new TextEncoder().encode(s).length;

describe("every redeemer is tagged", () => {
  const actions = aikenActions();

  it("found the validator's redeemers", () => {
    expect(actions.length).toBeGreaterThanOrEqual(9);
  });

  it("maps every Aiken redeemer to a flow step, and none that do not exist", () => {
    // The whole point: add a redeemer without a step and this fails, rather
    // than that action going out untagged and uncounted.
    expect(Object.keys(STEP_BY_REDEEMER).sort()).toEqual([...actions].sort());
  });

  it("gives each redeemer a distinct step", () => {
    const steps = Object.values(STEP_BY_REDEEMER);
    expect(new Set(steps).size).toBe(steps.length);
  });

  it.each(aikenActions())("%s resolves a step", (name) => {
    expect(STEP_BY_REDEEMER[name]).toBeTruthy();
  });
});

describe("redeemerName", () => {
  const cases: Array<[typeof Action, string]> = [
    ["MarkPaid", "MarkPaid"],
    ["Complete", "Complete"],
    ["ConfirmAndRelease", "ConfirmAndRelease"],
    [
      {
        Accept: {
          merchant: "22".repeat(28),
          merchant_pubkey: "04",
          merchant_aid: "4547513373367734526c457a5f375937645363366a6256497856684758586e62415f30316e477a56765a3246",
          max_order_usdc: 1n,
        },
      },
      "Accept",
    ],
    [{ SetPaymentAddr: { encrypted: "ca" } }, "SetPaymentAddr"],
    [{ Resolve: { to_merchant: true } }, "Resolve"],
  ];

  it.each(cases)("reads %o", (redeemer, name) => {
    expect(redeemerName(redeemer)).toBe(name);
  });

  it("derives the step from the redeemer actually being spent", () => {
    // beginSpend derives the tag from the redeemer rather than taking it as
    // an argument, so a transaction cannot claim to be a different step
    // than the one it performs.
    expect(stepOfRedeemer("ConfirmAndRelease")).toBe("confirm-release");
    expect(stepOfRedeemer({ Resolve: { to_merchant: false } })).toBe("resolve");
  });

  it("refuses an unknown redeemer rather than tagging it vaguely", () => {
    expect(() => stepOfRedeemer("Teleport" as unknown as typeof Action)).toThrow(
      /no flow step/,
    );
  });

  it("refuses a malformed multi-key redeemer", () => {
    expect(() =>
      redeemerName({ Accept: {}, Resolve: {} } as unknown as typeof Action),
    ).toThrow(/single-constructor/);
  });
});

describe("CIP-20 metadata", () => {
  it("uses the registered message label", () => {
    expect(MESSAGE_LABEL).toBe(674);
  });

  it("leads with the declared tag", () => {
    const m = messageMetadata("place", "deadbeef");
    expect(m.msg[0]).toBe(TAG);
    expect(m.msg[1]).toBe("place");
    expect(m.msg[2]).toBe("deadbeef");
  });

  it("omits the order line when there is no order", () => {
    expect(messageMetadata("identity").msg).toEqual([TAG, "identity"]);
  });

  const allSteps: FlowStep[] = [
    ...(Object.values(STEP_BY_REDEEMER) as FlowStep[]),
    "place",
    "identity",
  ];

  it.each(allSteps)("keeps every line under 64 bytes for step %s", (step) => {
    // The worst case: placeOrder permits a 64-character hex id, which fills
    // a CIP-20 line exactly. This is why the id carries no prefix.
    const m = messageMetadata(step, "f".repeat(64));
    for (const line of m.msg) expect(bytes(line)).toBeLessThanOrEqual(64);
    expect(m.msg).toHaveLength(3);
  });

  it("accepts the longest id placeOrder allows, exactly", () => {
    const m = messageMetadata("place", "f".repeat(64));
    expect(bytes(m.msg[2])).toBe(64);
  });

  it("rejects an order id too long to fit a message line", () => {
    expect(() => messageMetadata("place", "f".repeat(65))).toThrow(/64 bytes/);
    expect(() => messageMetadata("place", "f".repeat(200))).toThrow(/64 bytes/);
  });

  it("counts bytes, not characters", () => {
    // 30 rupee signs is 30 characters and 90 bytes — a character count
    // would wave this through and the node would reject the transaction.
    expect(() => messageMetadata("place", "₹".repeat(30))).toThrow(/64 bytes/);
  });
});

describe("reading a tag back", () => {
  it("recognises our own transactions", () => {
    expect(isAnyqrMessage(messageMetadata("accept", "ab12"))).toBe(true);
  });

  it("ignores everything else at label 674", () => {
    for (const other of [
      undefined,
      null,
      {},
      { msg: [] },
      { msg: ["gm"] },
      { msg: ["anyqr"] },
      { msg: ["anyqr/2", "place"] },
      "anyqr/1",
    ])
      expect(isAnyqrMessage(other)).toBe(false);
  });

  it("recovers the step and the order id", () => {
    const m = messageMetadata("confirm-release", "cafe01");
    expect(stepOfMessage(m)).toBe("confirm-release");
    expect(orderIdOfMessage(m)).toBe("cafe01");
  });

  it("recovers nothing from a foreign message", () => {
    expect(stepOfMessage({ msg: ["someone-else", "place"] })).toBeNull();
    expect(orderIdOfMessage({ msg: ["someone-else", "place"] })).toBeNull();
  });

  it("reports no order id for an identity anchor", () => {
    expect(orderIdOfMessage(messageMetadata("identity"))).toBeNull();
    expect(stepOfMessage(messageMetadata("identity"))).toBe("identity");
  });

  it("round-trips every step", () => {
    for (const step of allStepsForRoundTrip)
      expect(stepOfMessage(messageMetadata(step, "01"))).toBe(step);
  });
});

const allStepsForRoundTrip: FlowStep[] = [
  ...(Object.values(STEP_BY_REDEEMER) as FlowStep[]),
  "place",
  "identity",
];
