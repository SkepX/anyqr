import { readFileSync } from "node:fs";
import { applyEscrowParams } from "./escrow.js";
/** Load a plutus.json blueprint from disk. */
export function loadBlueprint(path) {
    return JSON.parse(readFileSync(path, "utf8"));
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
export function pickValidator(blueprint, title) {
    const v = blueprint.validators.find((x) => x.title === title);
    if (!v)
        throw new Error(`validator "${title}" not found in blueprint`);
    return {
        type: "PlutusV3",
        script: v.compiledCode,
    };
}
/**
 * The escrow validator from a blueprint, with its deploy-time parameters
 * applied. See `applyEscrowParams`.
 */
export function escrowValidator(blueprint, params) {
    const v = blueprint.validators.find((x) => x.title === "escrow.escrow.spend");
    if (!v)
        throw new Error('"escrow.escrow.spend" not found in the blueprint');
    return applyEscrowParams(v.compiledCode, params);
}
//# sourceMappingURL=blueprint.js.map