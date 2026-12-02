import { describe, expect, it } from "vitest";
import { credentialToAddress, validatorToScriptHash } from "@lucid-evolution/lucid";
import { escrowValidator, loadBlueprint } from "../blueprint.js";
import {
  assertEscrowHash,
  keyHashOfAddress,
  resolversFromEnv,
  settlementFromEnv,
} from "../index.js";

const blueprint = loadBlueprint(new URL("../../../escrow/plutus.json", import.meta.url).pathname);
const [A, B, C] = ["aa", "bb", "cc"].map((x) => x.repeat(28));
const POLICY = "11".repeat(28);
const base = {
  feePkh: A,
  minFeeBps: 25,
  settlement: {
    stablecoin: { policyId: POLICY, assetName: "5553444d" },
    resolvers: { keys: [A, B, C], threshold: 2 },
  },
};
const hashOf = (p: typeof base) => validatorToScriptHash(escrowValidator(blueprint, p));

describe("the escrow's settlement parameter", () => {
  it("is part of the script's identity", () => {
    // A different court or a different coin is a different escrow, so an
    // order can never be judged by people it did not lock with.
    const h = hashOf(base);
    expect(hashOf({ ...base, settlement: { ...base.settlement, resolvers: { keys: [A, B, C], threshold: 3 } } })).not.toBe(h);
    expect(hashOf({ ...base, settlement: { ...base.settlement, resolvers: { keys: [A, B], threshold: 2 } } })).not.toBe(h);
    expect(hashOf({ ...base, settlement: { ...base.settlement, stablecoin: { policyId: "22".repeat(28), assetName: "5553444d" } } })).not.toBe(h);
    expect(hashOf(base)).toBe(h);
  });

  it("refuses a court the minting policy would refuse", () => {
    const withResolvers = (keys: string[], threshold: number) => ({
      ...base,
      settlement: { ...base.settlement, resolvers: { keys, threshold } },
    });
    expect(() => escrowValidator(blueprint, withResolvers([A, A], 2))).toThrow(/twice/);
    expect(() => escrowValidator(blueprint, withResolvers([A, B], 3))).toThrow(/between 1 and 2/);
    expect(() => escrowValidator(blueprint, withResolvers([A], 0))).toThrow(/between/);
    expect(() => escrowValidator(blueprint, withResolvers([], 1))).toThrow(/at least one/);
  });
});

describe("resolversFromEnv", () => {
  it("defaults to the admin alone on a testnet", () => {
    expect(resolversFromEnv({}, "Preprod", A)).toEqual({ keys: [A], threshold: 1 });
  });

  it("refuses one admin key on mainnet", () => {
    expect(() => resolversFromEnv({}, "Mainnet", A)).toThrow(/must name the resolvers/);
    expect(() =>
      resolversFromEnv({ RESOLVER_PKHS: `${A},${B}`, RESOLVER_THRESHOLD: "1" }, "Mainnet", A),
    ).toThrow(/at least 2/);
  });

  it("reads keys and addresses, and defaults to a majority", () => {
    const addr = credentialToAddress("Preprod", { type: "Key", hash: B });
    expect(resolversFromEnv({ RESOLVER_PKHS: ` ${A.toUpperCase()} , ${addr}, ${C}` }, "Mainnet", A)).toEqual({
      keys: [A, B, C],
      threshold: 2,
    });
  });

  it("refuses a repeated or malformed resolver", () => {
    expect(() => resolversFromEnv({ RESOLVER_PKHS: `${A},${A}` }, "Preprod", A)).toThrow(/twice/);
    expect(() => resolversFromEnv({ RESOLVER_PKHS: "nope" }, "Preprod", A)).toThrow(/not a key hash/);
    expect(() => resolversFromEnv({ RESOLVER_PKHS: `${A},${B}`, RESOLVER_THRESHOLD: "3" }, "Preprod", A)).toThrow(/between 1 and 2/);
  });
});

describe("keyHashOfAddress", () => {
  it("refuses a script address, whose hash no one can sign for", () => {
    const script = credentialToAddress("Preprod", { type: "Script", hash: C });
    expect(() => keyHashOfAddress(script, "ADMIN_ADDRESS")).toThrow(/key address/);
    expect(keyHashOfAddress(credentialToAddress("Preprod", { type: "Key", hash: C }), "x")).toBe(C);
  });
});

describe("settlementFromEnv and assertEscrowHash", () => {
  it("reads the stablecoin and the court together", () => {
    expect(
      settlementFromEnv({ TUSDC_POLICY_ID: POLICY.toUpperCase(), TUSDC_ASSET_NAME: "5553444D" }, "Preprod", A),
    ).toEqual({ stablecoin: { policyId: POLICY, assetName: "5553444d" }, resolvers: { keys: [A], threshold: 1 } });
    expect(() => settlementFromEnv({}, "Preprod", A)).toThrow(/TUSDC_POLICY_ID/);
  });

  it("pins the deployed escrow, and requires the pin on mainnet", () => {
    const h = hashOf(base);
    expect(() => assertEscrowHash(h, { ESCROW_SCRIPT_HASH: h.toUpperCase() }, "Mainnet")).not.toThrow();
    expect(() => assertEscrowHash(h, { ESCROW_SCRIPT_HASH: "00".repeat(28) }, "Preprod")).toThrow(/a parameter differs/);
    expect(() => assertEscrowHash(h, {}, "Mainnet")).toThrow(/must be set on mainnet/);
    expect(() => assertEscrowHash(h, {}, "Preprod")).not.toThrow();
  });
});
