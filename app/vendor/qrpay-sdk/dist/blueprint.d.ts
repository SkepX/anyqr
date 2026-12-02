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
 * What every order at one deployment settles in, and who settles its
 * disputes. Mirrors the validator's `Settlement` parameter.
 */
export interface Settlement {
    /** The coins an order may lock; each order names one. */
    stablecoins: readonly {
        policyId: string;
        assetName: string;
    }[];
    resolvers: {
        keys: readonly string[];
        threshold: number;
    };
}
/**
 * The escrow validator, with its deploy-time parameters applied.
 *
 * The escrow is parameterised by where the protocol fee goes, the least it
 * may be, and the settlement — the stablecoins an order may lock and the
 * resolver set every order must name. The audited source and the deployed script are then
 * the same code. Nothing can spend or mint against it until the parameters
 * are supplied — `pickValidator` alone returns an UNAPPLIED script whose
 * hash is not the address anything lives at.
 *
 * The parameters are part of the script's identity: change the fee
 * address, the stablecoin or a resolver and you get a different address,
 * and orders already placed keep settling under the one they were placed
 * with. That is the intended behaviour, not a limitation — neither a fee
 * nor a court can be rewritten under an order that is already running.
 */
export declare function escrowValidator(blueprint: Blueprint, params: {
    feePkh: string;
    minFeeBps: number;
    settlement: Settlement;
}): SpendingValidator & Script;
//# sourceMappingURL=blueprint.d.ts.map