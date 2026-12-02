// Rule on a disputed order from the command line, as the resolvers' keys
// on this machine.
//
//   node --env-file=.env scripts/resolve.mjs list
//   node --env-file=.env scripts/resolve.mjs propose <orderId> buyer|merchant --as resolver1 --with resolver2
//   node --env-file=.env scripts/resolve.mjs cosign  <orderId> --as resolver2
//   node --env-file=.env scripts/resolve.mjs submit  <orderId>
//
// Add --site <url> to work against another deployment (default
// https://anyqr.cash). It goes through the site's own dispute API — the
// same path /admin takes — so the server checks the ruling, records it and
// submits it when the last signature arrives.
//
// Why it exists: on Preprod the resolvers are test keys held here, not in
// anyone's browser wallet, so /admin cannot sign for them. Keys come from
// the macOS Keychain (service "anyqr", account "<name>.seed.preprod"),
// falling back to .wallets/<name>.seed. Mainnet resolvers hold their own
// keys and sign in /admin; this refuses to run there.
import { execFileSync } from "node:child_process";
import { paymentCredentialOf } from "@lucid-evolution/lucid";
import { createClient, resolveDispute } from "@qrpay/sdk";
import { loadSeed, mkLucid, network, scanTx, describeSdkError } from "./lib.mjs";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const [cmd, orderId, side] = args.filter((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
const SITE = (flag("site") ?? "https://anyqr.cash").replace(/\/$/, "");

async function api(path, body) {
  const r = await fetch(`${SITE}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${path}: ${json.error ?? r.status}`);
  return json;
}

const config = await api("/api/config");
if (config.network === "Mainnet")
  throw new Error("mainnet resolvers hold their own keys and sign in /admin; this tool is for Preprod's test resolvers");
if (config.network !== network())
  throw new Error(`${SITE} runs on ${config.network} but CARDANO_NETWORK is ${network()}`);

/** A resolver's seed: the Keychain first, the test wallet file second. */
function seedOf(name) {
  try {
    return execFileSync(
      "security",
      ["find-generic-password", "-s", "anyqr", "-a", `${name}.seed.${network().toLowerCase()}`, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  } catch {
    return loadSeed(name);
  }
}

async function walletOf(name) {
  const lucid = await mkLucid();
  lucid.selectWallet.fromSeed(seedOf(name));
  const pkh = paymentCredentialOf(await lucid.wallet().address()).hash;
  if (!config.resolvers.keys.includes(pkh))
    throw new Error(`${name} (${pkh.slice(0, 8)}…) is not one of ${SITE}'s resolvers`);
  return { lucid, pkh };
}

const clientOf = (lucid) =>
  createClient({
    lucid,
    validator: config.validator,
    usdc: config.usdc,
    adminPkh: config.adminPkh,
    resolvers: config.resolvers,
    fee: config.fee ?? undefined,
  });

const short = (k) => `${k.slice(0, 6)}…${k.slice(-4)}`;
const when = (ms) => (ms ? new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "—");

async function orderOf(id) {
  const { orders } = await api("/api/orders/list");
  const o = orders.find((x) => x.orderId === id || x.orderId.startsWith(id));
  if (!o) throw new Error(`no open order ${id} on ${SITE}`);
  if (o.status !== "Disputed") throw new Error(`order ${o.orderId.slice(0, 8)} is ${o.status}, not Disputed`);
  return o;
}

function describe(o, s) {
  const p = s.proposal;
  console.log(`#${o.orderId}  ${o.fiatCurrency} ${(Number(o.fiatAmount) / 100).toFixed(2)} · ${(Number(o.usdcAmount) / 1e6).toFixed(6)} locked`);
  console.log(`  ${s.threshold} of ${s.resolvers.length} must sign · the buyer may take a refund after ${when(s.resolveDeadline)}`);
  console.log(`  proof: ${s.proof.state}${s.proof.state === "verified" ? (s.proof.matches ? " (matches)" : " (does not match)") : ""}`);
  if (!p) console.log("  ruling: none proposed");
  else if (p.submittedTxHash) console.log(`  ruling: for the ${p.toMerchant ? "merchant" : "buyer"}, on chain ${scanTx(p.submittedTxHash)}`);
  else
    console.log(
      `  ruling: ${p.toMerchant ? "pay the merchant" : "refund the buyer"}, waiting on ${p.missing.map(short).join(", ") || "nobody"}` +
        (p.submitError ? ` · last submit failed: ${p.submitError.error.slice(0, 120)}` : ""),
    );
}

if (cmd === "list") {
  const { orders } = await api("/api/orders/list");
  const disputed = orders.filter((o) => o.status === "Disputed");
  if (disputed.length === 0) console.log(`no disputed orders on ${SITE}`);
  for (const o of disputed) describe(o, await api(`/api/disputes/state?orderId=${o.orderId}`));
} else if (cmd === "propose") {
  if (side !== "buyer" && side !== "merchant") throw new Error("say who gets the escrow: buyer or merchant");
  const me = await walletOf(flag("as") ?? "resolver1");
  const others = (flag("with") ?? "").split(",").filter(Boolean);
  const cosigners = [];
  for (const n of others) cosigners.push((await walletOf(n)).pkh);
  if (1 + cosigners.length < config.resolvers.threshold)
    throw new Error(`name ${config.resolvers.threshold - 1} co-signer(s) with --with`);
  const o = await orderOf(orderId);
  const state = await api(`/api/disputes/state?orderId=${o.orderId}`);
  const toMerchant = side === "merchant";
  const targetAddress = toMerchant ? o.merchantAddress : o.userAddress;
  if (!targetAddress) throw new Error(`the ${side}'s address could not be read from the order's history`);
  const built = await resolveDispute(clientOf(me.lucid)).prepare({
    orderId: o.orderId,
    toMerchant,
    targetAddress,
    signers: [me.pkh, ...cosigners],
    evidenceHash: state.proof.state === "verified" ? state.proof.hash : undefined,
  });
  if (built.isErr()) throw new Error(`could not build the ruling: ${describeSdkError(built.error)}`);
  const witness = await built.value.partialSign.withWallet();
  describe(o, await api("/api/disputes/propose", { orderId: o.orderId, txCbor: built.value.toCBOR(), witness }));
} else if (cmd === "cosign") {
  const me = await walletOf(flag("as") ?? "resolver2");
  const o = await orderOf(orderId);
  const { proposal } = await api(`/api/disputes/state?orderId=${o.orderId}`);
  if (!proposal) throw new Error("no ruling has been proposed");
  if (!proposal.missing.includes(me.pkh)) throw new Error("this ruling does not need your signature");
  const witness = await me.lucid.fromTx(proposal.txCbor).partialSign.withWallet();
  describe(o, await api("/api/disputes/cosign", { orderId: o.orderId, proposalId: proposal.id, witness }));
} else if (cmd === "submit") {
  const o = await orderOf(orderId);
  const { proposal } = await api(`/api/disputes/state?orderId=${o.orderId}`);
  if (!proposal) throw new Error("no ruling has been proposed");
  describe(o, await api("/api/disputes/submit", { orderId: o.orderId, proposalId: proposal.id }));
} else {
  console.log("usage: resolve.mjs list | propose <orderId> buyer|merchant --as <resolver> --with <resolver> | cosign <orderId> --as <resolver> | submit <orderId>");
  process.exit(1);
}
