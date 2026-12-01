import { readFileSync } from "node:fs";
import { applyParamsToScript } from "@lucid-evolution/lucid";
import type { Script, SpendingValidator } from "@lucid-evolution/lucid";

/**
 * Blueprint JSON emitted by `aiken build`. Only the fields we consume are
 * typed — enough for locating the escrow validator.
 */
export interface Blueprint {
  validators: Array<{
    title: string;
    hash: string;
    compiledCode: string;
  }>;
}

/** Load a plutus.json blueprint from disk. */
export function loadBlueprint(path: string): Blueprint {
  return JSON.parse(readFileSync(path, "utf8")) as Blueprint;
}

/**
 * Build a Lucid SpendingValidator for the given handler title.
 * Example title: "escrow.escrow.spend".
 *
 * NOTE: for the escrow this returns the UNAPPLIED script. The escrow takes
 * deploy-time parameters, and an unapplied script has a different hash and
 * a different address from the one anything is actually at. Use
 * `escrowValidator` instead unless you specifically want the raw code.
 */
export function pickValidator(
  blueprint: Blueprint,
  title: string,
): SpendingValidator & Script {
  const v = blueprint.validators.find((x) => x.title === title);
  if (!v) throw new Error(`validator "${title}" not found in blueprint`);
  return {
    type: "PlutusV3",
    script: v.compiledCode,
  };
}

/**
 * The escrow validator, with its deploy-time parameters applied.
 *
 * The escrow is parameterised by where the protocol fee goes and the least
 * it may be, so that the audited source and the deployed script are the
 * same code. Nothing can spend or mint against it until the parameters are
 * supplied — `pickValidator` alone returns an UNAPPLIED script whose hash
 * is not the address anything lives at.
 *
 * The parameters are part of the script's identity: change the fee address
 * and you get a different address, and orders already placed keep settling
 * under the one they were placed with. That is the intended behaviour, not
 * a limitation — a fee cannot be rewritten under an order that is already
 * running.
 */
export function escrowValidator(
  blueprint: Blueprint,
  params: { feePkh: string; minFeeBps: number },
): SpendingValidator & Script {
  const v = blueprint.validators.find((x) => x.title === "escrow.escrow.spend");
  if (!v) throw new Error('"escrow.escrow.spend" not found in the blueprint');
  if (!/^[0-9a-f]{56}$/.test(params.feePkh))
    throw new Error(
      `feePkh must be a 28-byte payment key hash in hex, got ${params.feePkh.slice(0, 16)}…`,
    );
  if (!Number.isInteger(params.minFeeBps) || params.minFeeBps < 0)
    throw new Error(`minFeeBps must be a non-negative integer, got ${params.minFeeBps}`);
  return {
    type: "PlutusV3",
    script: applyParamsToScript(v.compiledCode, [
      params.feePkh,
      BigInt(params.minFeeBps),
    ]),
  };
}
