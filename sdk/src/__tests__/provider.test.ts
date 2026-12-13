import { describe, expect, it } from "vitest";
import type { Provider } from "@lucid-evolution/lucid";
import { FallbackProvider } from "../provider.js";

const HASH = "ab".repeat(32);
/** What Demeter answered for an unsigned transaction, as Lucid returned it. */
const REFUSAL = {
  contents: { contents: { contents: { era: "ShelleyBasedEraConway", error: ["MissingVKeyWitnessesUTXOW"] } } },
};

const answering = (submit: () => Promise<unknown>) => ({ submitTx: submit }) as unknown as Provider;
const refusing = (message: string) =>
  answering(async () => {
    throw new Error(message);
  });

describe("FallbackProvider.submitTx", () => {
  it("returns the primary's hash and never asks the fallback", async () => {
    let asked = false;
    const p = new FallbackProvider(
      answering(async () => HASH),
      answering(async () => {
        asked = true;
        return HASH;
      }),
      () => {},
    );
    await expect(p.submitTx("00")).resolves.toBe(HASH);
    expect(asked).toBe(false);
  });

  it("reads a refusal the primary returned instead of threw as a refusal", async () => {
    const p = new FallbackProvider(answering(async () => REFUSAL), answering(async () => HASH), () => {});
    await expect(p.submitTx("00")).resolves.toBe(HASH);
  });

  it("throws when both refuse, one of them without throwing", async () => {
    const p = new FallbackProvider(answering(async () => REFUSAL), refusing("MissingVKeyWitnessesUTXOW"), () => {});
    await expect(p.submitTx("00")).rejects.toThrow(/MissingVKeyWitnessesUTXOW/);
  });

  it("keeps the primary's reason when the fallback fails too", async () => {
    const p = new FallbackProvider(refusing("BadInputsUTxO"), refusing("TxCmdTxSubmitConnectionError"), () => {});
    await expect(p.submitTx("00")).rejects.toThrow(/BadInputsUTxO.*TxCmdTxSubmitConnectionError/);
  });

  it("never passes on a refusal from the fallback either", async () => {
    const p = new FallbackProvider(refusing("429"), answering(async () => REFUSAL), () => {});
    await expect(p.submitTx("00")).rejects.toThrow(/transaction refused/);
  });
});
