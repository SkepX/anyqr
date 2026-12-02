import { describe, expect, it } from "vitest";
import { credentialToAddress, validatorToScriptHash } from "@lucid-evolution/lucid";
import { escrowValidator, loadBlueprint } from "../blueprint.js";
import {
  KNOWN_STABLECOINS,
  stablecoinsFromEnv,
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
    stablecoins: [{ policyId: POLICY, assetName: "5553444d" }],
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
    expect(hashOf({ ...base, settlement: { ...base.settlement, stablecoins: [{ policyId: "22".repeat(28), assetName: "5553444d" }] } })).not.toBe(h);
    // Adding a coin is a new escrow too: an order can only lock what was listed when it locked.
    expect(
      hashOf({
        ...base,
        settlement: { ...base.settlement, stablecoins: [...base.settlement.stablecoins, { policyId: "33".repeat(28), assetName: "5553444378" }] },
      }),
    ).not.toBe(h);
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
    ).toEqual({ stablecoins: [{ policyId: POLICY, assetName: "5553444d" }], resolvers: { keys: [A], threshold: 1 } });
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

describe("stablecoinsFromEnv", () => {
  const USDCX_MAINNET = "1f3aec8bfe7ea4fe14c5f121e2a92e301afe414147860d557cac7e34";

  it("names known coins by symbol, per network", () => {
    const coins = stablecoinsFromEnv({ STABLECOINS: "USDM, usdcx" }, "Mainnet");
    expect(coins.map((c) => c.symbol)).toEqual(["USDM", "USDCx"]);
    expect(coins[1]).toMatchObject({ policyId: USDCX_MAINNET, assetName: "5553444378", decimals: 6 });
    // The Preprod USDCx is a different policy, never the mainnet one.
    expect(stablecoinsFromEnv({ STABLECOINS: "USDCx" }, "Preprod")[0].policyId).not.toBe(USDCX_MAINNET);
  });

  it("takes a coin of your own as SYMBOL=policy.name, first one the default", () => {
    const coins = stablecoinsFromEnv({ STABLECOINS: `tUSDM=${POLICY}.0014DF10745553444D,USDCx` }, "Preprod");
    expect(coins[0]).toEqual({ symbol: "tUSDM", policyId: POLICY, assetName: "0014df10745553444d", decimals: 6 });
    expect(coins[1].symbol).toBe("USDCx");
  });

  it("refuses an unknown symbol rather than guessing its policy", () => {
    expect(() => stablecoinsFromEnv({ STABLECOINS: "USDT" }, "Mainnet")).toThrow(/not a known stablecoin/);
    // USDM is a mainnet coin; there is no verified Preprod USDM.
    expect(() => stablecoinsFromEnv({ STABLECOINS: "USDM" }, "Preprod")).toThrow(/not a known stablecoin on Preprod/);
  });

  it("refuses a coin or a symbol named twice", () => {
    expect(() => stablecoinsFromEnv({ STABLECOINS: "USDCx,USDCx" }, "Mainnet")).toThrow(/twice/);
    expect(() =>
      stablecoinsFromEnv({ STABLECOINS: `USDCx,USDCx=${POLICY}.5553444378` }, "Mainnet"),
    ).toThrow(/one symbol for two coins/);
  });

  it("falls back to the single TUSDC_* coin", () => {
    expect(stablecoinsFromEnv({ TUSDC_POLICY_ID: POLICY, TUSDC_ASSET_NAME: "5553444d" }, "Preprod")).toEqual([
      { symbol: "tUSDM", policyId: POLICY, assetName: "5553444d", decimals: 6 },
    ]);
  });

  it("keeps every known coin at 6 decimals, which all amounts assume", () => {
    for (const coins of Object.values(KNOWN_STABLECOINS)) for (const c of coins) expect(c.decimals, c.symbol).toBe(6);
  });
});
