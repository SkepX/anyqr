// End-to-end check of CIP-0170 authority in the app (not a film take).
//
// Two paths, each ending with scripts/verify-identity.mjs, which needs
// nothing from anyqr's servers, passing all four verification steps on the
// attestation the app just wrote:
//
//   A. first setup: a wallet with no identity in a role sets one up. The app
//      must publish the identity's AUTH_BEGIN (anyqr's credential, signed by
//      the wallet), wait for it, and only then write the identity record,
//      built on coins the AUTH_BEGIN did not spend.
//   B. a merchant whose authority is already on chain publishes a quote. No
//      second AUTH_BEGIN; the quote verifies.
//
//   SITE=http://localhost:3100 node e2e-authority.mjs
//
// Preprod only: it signs with the demo wallets. Path A needs a role the
// wallet has never set up, so it uses the demo merchant's wallet as a BUYER
// (once: after that, that identity exists).
import { execFileSync } from "node:child_process";
import { actor, launch, sleep, SITE } from "./lib.mjs";

const browser = await launch();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  log(ok ? "PASS" : "FAIL", name, detail);
};
const watch = (a) => {
  const seen = { authority: [], errors: [] };
  a.page.on("console", (m) => {
    const t = m.text();
    const hit = t.match(/\[authority\] (AUTH_BEGIN [0-9a-f]{64}|not published.*)/);
    if (hit) log(`${a.name}: [authority] ${hit[1].slice(0, 200)}`);
    if (/\[authority\] AUTH_BEGIN/.test(t)) seen.authority.push(t.match(/[0-9a-f]{64}/)[0]);
    if (/rejected\/stalled/.test(t)) seen.errors.push(t.slice(0, 160));
  });
  return seen;
};
const json = (path) => fetch(`${SITE}${path}`).then((r) => r.json()).catch(() => ({}));
const aidIn = (a, role) =>
  a.page.evaluate(
    (r) => Object.entries(localStorage).find(([k]) => k.startsWith(`anyqr.aid.${r}.`))?.[1] ?? null,
    role,
  );
function verify(name, tx) {
  try {
    const out = execFileSync("node", ["--env-file=../../.env", "../../scripts/verify-identity.mjs", tx], {
      encoding: "utf8",
      env: { ...process.env, ANYQR_SITE: SITE },
    });
    console.log(out);
    check(`${name}: all four CIP-0170 steps verify`, /all four steps verified/.test(out));
  } catch (e) {
    console.log(String(e.stdout ?? e.message));
    check(`${name}: all four CIP-0170 steps verify`, false);
  }
}

log(`site ${SITE}`);

// ONLY=A or ONLY=B runs one path.
const ONLY = process.env.ONLY;

// ---- A. First setup: the merchant's wallet, as a buyer.
if (ONLY !== "B") {
const A = await actor(browser, "e2e-authority", "first-setup", "phone");
const seenA = watch(A);
try {
  await A.open("/home?ccy=INR");
  await A.connect("demo merchant");
  const setUp = A.page.getByRole("button", { name: "Set up", exact: true }).first();
  const anchored = A.page.getByText("Anchored on chain").first();
  await setUp.or(anchored).first().waitFor({ timeout: 120_000 });
  if (await anchored.isVisible().catch(() => false)) {
    log("A: SKIPPED, this wallet already has a buyer identity (path A runs once per wallet and role)");
  } else {
    log("A: setting up a buyer identity");
    await setUp.click();
    await anchored.waitFor({ timeout: 600_000 });
    check("A: the identity anchored", true);
    // A wallet set up before in another browser already has authority, and
    // must not publish a second AUTH_BEGIN; the verification below checks
    // the record is covered either way.
    log(`A: AUTH_BEGIN ${seenA.authority[0] ? `published now, ${seenA.authority[0]}` : "already on chain, none published"}`);
    check("A: at most one AUTH_BEGIN", seenA.authority.length <= 1, seenA.authority.join(", "));
    check("A: no transaction was rejected on a spent coin", seenA.errors.length === 0, seenA.errors[0] ?? "");
    // The card keeps the record's hash; the chain lookup can lag it.
    const tx = await A.page.evaluate(
      () => Object.entries(localStorage).find(([k]) => k.startsWith("anyqr.buyer.identityTx."))?.[1] ?? null,
    );
    check("A: the identity record is on chain", Boolean(tx), tx ?? "");
    if (tx) verify("A (identity record)", tx);
  }
} catch (e) {
  check("A: ran to the end", false, e.message.split("\n")[0]);
  log("A screen:", (await A.page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 400));
} finally {
  await A.stop();
}
}

// ---- B. A quote from a desk whose authority is already on chain.
if (ONLY === "A") {
  await browser.close();
  console.log(failed ? `\n${failed} failed` : "\nall passed");
  process.exit(failed ? 1 : 0);
}
const M = await actor(browser, "e2e-authority", "merchant", "desktop");
const seenM = watch(M);
try {
  await M.open("/merchant");
  await M.connect("demo merchant");
  // A fresh browser holds no desk profile: fill it in, as a merchant would.
  const form = M.page.getByLabel("Display name");
  await form.or(M.page.getByText("Your desk settings")).first().waitFor({ timeout: 60_000 });
  if (await form.isVisible().catch(() => false)) {
    await form.fill("Mumbai Liquidity Desk");
    const upi = M.page.getByRole("button", { name: /UPI · INR/ }).first();
    if ((await upi.getAttribute("aria-pressed")) !== "true") await upi.click();
    await M.page.getByRole("button", { name: /^Save/ }).first().click();
    await sleep(6000);
    await M.page.reload({ waitUntil: "domcontentloaded" });
  }
  await M.see("Your rate", "rate box", 120_000);
  const publish = M.page.getByRole("button", { name: /^(Publish|Update) quote$/ }).first();
  await publish.waitFor({ state: "visible", timeout: 90_000 });
  log("B: publishing a quote");
  await publish.click();
  // The desk links the quote it just published.
  const done = M.page.getByRole("link", { name: /Quote published/ }).first();
  await done.waitFor({ timeout: 600_000 });
  const tx = ((await done.getAttribute("href")) ?? "").match(/[0-9a-f]{64}/)?.[0] ?? null;
  check("B: the new quote is on chain", Boolean(tx), tx ?? "");
  const aid = await aidIn(M, "merchant");
  const auth = aid ? await json(`/api/identity/authority?aid=${aid}`) : {};
  check("B: the desk's authority is on chain", auth.authorised === true, auth.txHash ?? JSON.stringify(auth));
  check("B: no second AUTH_BEGIN", seenM.authority.length === 0, seenM.authority[0] ?? "");
  check("B: no transaction was rejected on a spent coin", seenM.errors.length === 0, seenM.errors[0] ?? "");
  if (tx) verify("B (rate quote)", tx);
} catch (e) {
  check("B: ran to the end", false, e.message.split("\n")[0]);
  log("B screen:", (await M.page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 400));
} finally {
  await M.stop();
  await browser.close();
  console.log(failed ? `\n${failed} failed` : "\nall passed");
  process.exitCode = failed ? 1 : 0;
}
