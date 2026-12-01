import { describe, expect, it } from "vitest";
import {
  NETWORKS,
  adaSymbol,
  blockfrostUrl,
  explorerAddressUrl,
  explorerTxUrl,
  networkId,
  parseNetwork,
  type Network,
} from "../network.js";

describe("parseNetwork", () => {
  it("accepts the canonical names", () => {
    for (const n of NETWORKS) expect(parseNetwork(n)).toBe(n);
  });

  it("is case-insensitive and tolerates whitespace", () => {
    expect(parseNetwork("mainnet")).toBe("Mainnet");
    expect(parseNetwork("  PREPROD ")).toBe("Preprod");
    expect(parseNetwork("preview")).toBe("Preview");
  });

  it("refuses to guess", () => {
    // The failure mode this exists to prevent: a typo defaulting to a
    // testnet while the deployment believes it is on mainnet.
    for (const bad of [undefined, null, "", "main", "mainet", "testnet", "Preprod2"])
      expect(() => parseNetwork(bad)).toThrow(/CARDANO_NETWORK must be one of/);
  });
});

describe("derived endpoints", () => {
  const cases: Array<[Network, string, string, 0 | 1, string]> = [
    ["Mainnet", "https://cardano-mainnet.blockfrost.io/api/v0", "https://cardanoscan.io", 1, "ADA"],
    ["Preprod", "https://cardano-preprod.blockfrost.io/api/v0", "https://preprod.cardanoscan.io", 0, "tADA"],
    ["Preview", "https://cardano-preview.blockfrost.io/api/v0", "https://preview.cardanoscan.io", 0, "tADA"],
  ];

  it.each(cases)("%s resolves its endpoints", (net, bf, scan, id, sym) => {
    expect(blockfrostUrl(net)).toBe(bf);
    expect(explorerTxUrl(net, "abc")).toBe(`${scan}/transaction/abc`);
    expect(explorerAddressUrl(net, "addr1")).toBe(`${scan}/address/addr1`);
    expect(networkId(net)).toBe(id);
    expect(adaSymbol(net)).toBe(sym);
  });

  it("gives every network a distinct Blockfrost host", () => {
    const urls = NETWORKS.map(blockfrostUrl);
    expect(new Set(urls).size).toBe(NETWORKS.length);
  });

  it("marks only mainnet as network id 1", () => {
    expect(NETWORKS.filter((n) => networkId(n) === 1)).toEqual(["Mainnet"]);
  });
});
