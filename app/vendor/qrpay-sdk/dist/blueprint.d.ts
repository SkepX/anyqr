import type { Script, SpendingValidator } from "@lucid-evolution/lucid";
import { type EscrowParams } from "./escrow.js";
export type { EscrowParams, Settlement } from "./escrow.js";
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
export declare function loadBlueprint(path: string): Blueprint;
/**
 * Build a Lucid SpendingValidator for the given handler title.
 * Example title: "escrow.escrow.spend".
 *
 * NOTE: for the escrow this returns the UNAPPLIED script. The escrow takes
 * deploy-time parameters, and an unapplied script has a different hash and
 * a different address from the one anything is actually at. Use
 * `escrowValidator` instead unless you specifically want the raw code.
 */
export declare function pickValidator(blueprint: Blueprint, title: string): SpendingValidator & Script;
/**
 * The escrow validator from a blueprint, with its deploy-time parameters
 * applied. See `applyEscrowParams`.
 */
export declare function escrowValidator(blueprint: Blueprint, params: EscrowParams): SpendingValidator & Script;
//# sourceMappingURL=blueprint.d.ts.map