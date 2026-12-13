import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { LucidEvolution } from "@lucid-evolution/lucid";
import { paymentCredentialOf, validatorToAddress, validatorToScriptHash } from "@lucid-evolution/lucid";
import { DEPLOYMENTS, anyqrClient, deploymentValidator } from "../deployments.js";
import { ESCROW_CODE } from "../escrow-code.js";
import { merchantAddressOf } from "../merchant-address.js";
import type { StoredOrder } from "../client.js";

const lucidOn = (network: string) =>
  ({ config: () => ({ network }) }) as unknown as LucidEvolution;

describe("the escrow code in the package", () => {
  it("is escrow/plutus.json's, so a rebuild cannot ship stale", () => {
    const bp = JSON.parse(
      readFileSync(new URL("../../../escrow/plutus.json", import.meta.url), "utf8"),
    );
    const v = bp.validators.find((x: { title: string }) => x.title === "escrow.escrow.spend");
    expect(ESCROW_CODE).toBe(v.compiledCode);
  });
});

describe.each(Object.values(DEPLOYMENTS))("$network deployment", (d) => {
  it("builds the escrow at its script hash and address", () => {
    const v = deploymentValidator(d);
    expect(validatorToScriptHash(v)).toBe(d.scriptHash);
    expect(validatorToAddress(d.network, v)).toBe(d.scriptAddress);
  });

  it("pays the fee to the address of the key it names", () => {
    expect(paymentCredentialOf(d.fee.address).hash).toBe(d.adminPkh);
  });

  it("gives a client at that address, in the default coin", () => {
    const c = anyqrClient(lucidOn(d.network));
    expect(c.scriptHash).toBe(d.scriptHash);
    expect(c.usdcUnit).toBe(d.stablecoins[0]!.policyId + d.stablecoins[0]!.assetName);
    expect(c.cfg.fee).toEqual(d.fee);
    expect(c.cfg.resolvers).toEqual(d.resolvers);
  });

  it("switches coin by symbol and refuses one it does not settle", () => {
    const other = d.stablecoins[1]!;
    expect(anyqrClient(lucidOn(d.network), { stablecoin: other.symbol }).usdcUnit).toBe(
      other.policyId + other.assetName,
    );
    expect(() => anyqrClient(lucidOn(d.network), { stablecoin: "DAI" })).toThrow(/not DAI/);
  });
});

it("refuses a network with no escrow", () => {
  expect(() => anyqrClient(lucidOn("Preview"))).toThrow(/no escrow on Preview/);
});

describe("merchantAddressOf", () => {
  const SCRIPT = DEPLOYMENTS.Preprod.scriptAddress;
  const SCRIPT_CRED = DEPLOYMENTS.Preprod.scriptHash;
  const MERCHANT = "b8b2d0bd362020bc32a48bd9f27dd1e3488019619063db5206c4d861";
  const MERCHANT_ADDR = "addr_test1qzut959axcszp0pj5j9a-merchant";
  const BUYER = "59770994c53c15808b86d3e85946a6a7162f4bef464a7563938764bd";
  const order = (merchant: string | null) =>
    ({
      utxo: { txHash: "c3", outputIndex: 0, address: SCRIPT, assets: {} },
      datum: { order_id: "f70cfa699a51759e", merchant },
    }) as unknown as StoredOrder;
  const tx = (hash: string, step: string, inputs: [string, string, string][]) => ({
    tx_hash: hash,
    metadata: { "674": { msg: ["anyqr/1", step, "f70cfa699a51759e"] } },
    inputs: inputs.map(([bech32, cred, from]) => ({
      payment_addr: { bech32, cred },
      tx_hash: from,
      tx_index: 0,
    })),
  });
  /** set-addr c3 <- accept b2 <- place a1, as Koios would answer. */
  const chain: Record<string, unknown> = {
    c3: tx("c3", "set-addr", [["addr_test1buyer", BUYER, "x"], [SCRIPT, SCRIPT_CRED, "b2"]]),
    b2: tx("b2", "accept", [[MERCHANT_ADDR, MERCHANT, "y"], [SCRIPT, SCRIPT_CRED, "a1"]]),
  };
  const koios = (async (_url: string, init: { body: string }) => {
    const [hash] = JSON.parse(init.body)._tx_hashes;
    return new Response(JSON.stringify(chain[hash] ? [chain[hash]] : []));
  }) as unknown as typeof fetch;

  it("walks back to the accept and takes the address the merchant paid from", async () => {
    await expect(merchantAddressOf(order(MERCHANT), "Preprod", { fetch: koios })).resolves.toBe(
      MERCHANT_ADDR,
    );
  });

  it("refuses an order nobody has accepted", async () => {
    await expect(merchantAddressOf(order(null), "Preprod", { fetch: koios })).rejects.toThrow(
      /not been accepted/,
    );
  });

  it("never takes an address the merchant's key did not spend from", async () => {
    await expect(
      merchantAddressOf(order("ff".repeat(28)), "Preprod", { fetch: koios }),
    ).rejects.toThrow(/spent nothing from the merchant/);
  });
});
