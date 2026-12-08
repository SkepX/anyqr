// Rebuild the mainnet escrow from this checkout and compare it with the one
// holding funds: the compiled code in escrow/plutus.json, with the
// parameters anyqr.cash publishes applied, must give the live address.
//
//   (cd escrow && aiken build) && pnpm install
//   node scripts/verify-escrow-hash.mjs [path/to/plutus.json]
import { readFileSync } from "node:fs";
import {
  applyParamsToScript,
  Constr,
  validatorToAddress,
  validatorToScriptHash,
} from "@lucid-evolution/lucid";

const blueprint = JSON.parse(
  readFileSync(process.argv[2] ?? new URL("../escrow/plutus.json", import.meta.url), "utf8"),
);
const compiled = blueprint.validators.find((v) => v.title === "escrow.escrow.spend").compiledCode;
const cfg = await (await fetch("https://anyqr.cash/api/config")).json();

// The validator's three parameters, in order: fee_addr, min_fee_bps and
// Settlement { stablecoins, resolvers, resolver_threshold }.
const script = {
  type: "PlutusV3",
  script: applyParamsToScript(compiled, [
    cfg.adminPkh,
    BigInt(cfg.fee.bps),
    new Constr(0, [
      cfg.stablecoins.map((c) => new Constr(0, [c.policyId, c.assetName])),
      cfg.resolvers.keys,
      BigInt(cfg.resolvers.threshold),
    ]),
  ]),
};

const built = validatorToScriptHash(script);
const address = validatorToAddress("Mainnet", script);
console.log("fee key hash      ", cfg.adminPkh);
console.log("min fee (bps)     ", cfg.fee.bps);
for (const c of cfg.stablecoins) console.log("stablecoin        ", c.symbol, `${c.policyId}.${c.assetName}`);
console.log("resolvers         ", cfg.resolvers.keys.join(" "), `threshold ${cfg.resolvers.threshold}`);
console.log("built hash        ", built);
console.log("built address     ", address);
console.log("live address      ", cfg.scriptAddress);
if (address !== cfg.scriptAddress || validatorToScriptHash(cfg.validator) !== built) {
  console.log("MISMATCH: this checkout is not the code at the live address");
  process.exit(1);
}
console.log("match: this checkout is the code at the live address");
