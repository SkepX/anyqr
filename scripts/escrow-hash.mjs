// Print the escrow these settings build: its script hash and address.
//
//   pnpm escrow:hash
//
// The escrow's address depends on ADMIN_ADDRESS, PROTOCOL_FEE_BPS, the
// stablecoins (STABLECOINS, or TUSDC_*) and the resolver set (RESOLVER_*). Run this once the
// mainnet values are final, check the address, and set the hash as
// ESCROW_SCRIPT_HASH in the app and the scripts — from then on both refuse
// to run against anything else.
import { validatorToAddress, validatorToScriptHash } from "@lucid-evolution/lucid";
import { settlementFromEnv, keyHashOfAddress, stablecoinsFromEnv } from "@qrpay/sdk";
import { escrowValidatorFromEnv, network } from "./lib.mjs";

const plutus = new URL("../escrow/plutus.json", import.meta.url).pathname;
const v = await escrowValidatorFromEnv(plutus, { checkHash: false });
const hash = validatorToScriptHash(v);
const s = settlementFromEnv(process.env, network(), keyHashOfAddress(process.env.ADMIN_ADDRESS, "ADMIN_ADDRESS"));
const pinned = process.env.ESCROW_SCRIPT_HASH?.trim().toLowerCase();

console.log(`
  network       ${network()}
  fee           ${process.env.PROTOCOL_FEE_BPS ?? 0} bps to ${process.env.ADMIN_ADDRESS}
  stablecoins   ${stablecoinsFromEnv(process.env, network())
  .map((c, i) => `${c.symbol}${i === 0 ? " (default)" : ""}  ${c.policyId}.${c.assetName}`)
  .join("\n                ")}
  resolvers     ${s.resolvers.threshold} of ${s.resolvers.keys.length}
${s.resolvers.keys.map((k) => `                ${k}`).join("\n")}

  escrow hash   ${hash}
  address       ${validatorToAddress(network(), v)}
  pinned        ${pinned ? (pinned === hash ? "matches ESCROW_SCRIPT_HASH" : `DIFFERS from ESCROW_SCRIPT_HASH (${pinned})`) : "not pinned — set ESCROW_SCRIPT_HASH to the hash above"}
`);
