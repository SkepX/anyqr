import { readFileSync } from "node:fs";
import { applyParamsToScript, Constr } from "@lucid-evolution/lucid";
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
export function escrowValidator(blueprint, params) {
    const v = blueprint.validators.find((x) => x.title === "escrow.escrow.spend");
    if (!v)
        throw new Error('"escrow.escrow.spend" not found in the blueprint');
    if (!/^[0-9a-f]{56}$/.test(params.feePkh))
        throw new Error(`feePkh must be a 28-byte payment key hash in hex, got ${params.feePkh.slice(0, 16)}…`);
    if (!Number.isInteger(params.minFeeBps) || params.minFeeBps < 0)
        throw new Error(`minFeeBps must be a non-negative integer, got ${params.minFeeBps}`);
    const { stablecoins, resolvers } = params.settlement;
    if (stablecoins.length === 0)
        throw new Error("name at least one stablecoin");
    for (const c of stablecoins) {
        if (!/^[0-9a-f]{56}$/.test(c.policyId))
            throw new Error("a stablecoin policy id must be 56 lowercase hex characters");
        if (!/^(?:[0-9a-f]{2}){0,32}$/.test(c.assetName))
            throw new Error("a stablecoin asset name must be lowercase hex, at most 32 bytes");
    }
    if (new Set(stablecoins.map((c) => c.policyId + c.assetName)).size !== stablecoins.length)
        throw new Error("a stablecoin is listed twice");
    // The same rules the minting policy applies to every order, checked
    // here so a bad deployment fails at configuration rather than at the
    // first order anyone places.
    const keys = resolvers.keys.map((k) => k.toLowerCase());
    if (keys.length === 0 || keys.some((k) => !/^[0-9a-f]{56}$/.test(k)))
        throw new Error("resolvers must be 56-hex payment key hashes, at least one");
    if (new Set(keys).size !== keys.length)
        throw new Error("a resolver is named twice");
    if (!Number.isInteger(resolvers.threshold) || resolvers.threshold < 1 || resolvers.threshold > keys.length)
        throw new Error(`the resolver threshold must be between 1 and ${keys.length}`);
    return {
        type: "PlutusV3",
        script: applyParamsToScript(v.compiledCode, [
            params.feePkh,
            BigInt(params.minFeeBps),
            new Constr(0, [
                stablecoins.map((c) => new Constr(0, [c.policyId, c.assetName])),
                keys,
                BigInt(resolvers.threshold),
            ]),
        ]),
    };
}
//# sourceMappingURL=blueprint.js.map