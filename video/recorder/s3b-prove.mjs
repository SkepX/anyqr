// Take 3b: the proof, picked up on the order take 3 disputed. The merchant
// asks again (the first Reclaim tab was closed before it found the alert),
// the person finishes it in Gmail, two resolvers release the escrow to the
// merchant, and the buyer's wallet shows the order settled.
//
// The merchant's decryption key is derived from a wallet signature, so a
// fresh browser with the same demo wallet can open the shop's address again.
//
//   SHOP_PA=<real vpa> SHOW_PA=<masked vpa> REAL_NAME=… SHOW_NAME=… node s3b-prove.mjs
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { actor, launch, sleep } from "./lib.mjs";

const { SHOP_PA, SHOW_PA, REAL_NAME, SHOW_NAME } = process.env;
if (!SHOP_PA || !SHOW_PA) throw new Error("set SHOP_PA and SHOW_PA");
const mask = [[SHOP_PA, SHOW_PA], ...(SHOW_NAME ? [[REAL_NAME, SHOW_NAME]] : [])];

const browser = await launch();
const B = await actor(browser, "s3b", "buyer", "phone", { mask });
const M = await actor(browser, "s3b", "merchant", "desktop", { mask });
const R = await actor(browser, "s3b", "resolvers", "desktop", { mask });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

try {
  await M.open("/merchant");
  await M.connect("demo merchant");
  const form = M.page.getByLabel("Display name");
  await form.or(M.page.getByText("Your desk settings")).first().waitFor({ timeout: 60_000 });
  if (!(await form.isVisible().catch(() => false)))
    await M.click(M.page.getByText("Your desk settings").first(), "Your desk settings");
  await form.waitFor({ state: "visible", timeout: 20_000 });
  await form.fill("Mumbai Liquidity Desk");
  const upi = M.page.getByRole("button", { name: /UPI · INR/ }).first();
  if ((await upi.getAttribute("aria-pressed")) !== "true") await upi.click();
  await M.page.getByRole("button", { name: /^Save/ }).first().click();
  await sleep(6000);
  await M.page.reload({ waitUntil: "domcontentloaded" });
  M.mark("reload");
  await M.see("Prove you paid the shop", "prove", 120_000);
  await M.page.getByText("Prove you paid the shop").first().evaluate((e) => {
    window.scrollTo({ top: e.getBoundingClientRect().top + window.scrollY - 220, behavior: "smooth" });
  });
  await sleep(1500);
  await M.hold(2500, "prove card");
  await M.still("prove");
  const popup = M.context.waitForEvent("page", { timeout: 120_000 });
  await M.click(M.page.getByRole("button", { name: /^(Try again|Prove the payment)$/ }).first(), "Prove the payment");
  const tab = await popup;
  for (let i = 0; i < 40 && tab.url() === "about:blank"; i++) await sleep(250);
  const url = tab.url();
  writeFileSync(join(M.dir, "..", "reclaim-url.txt"), url + "\n");
  log("RECLAIM URL:", url);
  await tab.close();
  await M.see("Finish in the Reclaim tab", "pending", 60_000);
  await M.hold(3000, "pending");
  M.slow(true);
  await M.see("matches this order", "verified", 30 * 60_000);
  M.slow(false);
  await M.hold(4000, "verified");
  await M.still("verified");
  log("proof verified");

  await R.open("/admin");
  await R.hold(2000, "admin");
  await R.connect("demo resolver 1");
  await R.see("you are one of them");
  await R.hold(1500, "resolver 1");
  await R.still("resolver1");
  await R.click(R.page.getByRole("button", { name: "Review the evidence" }).first(), "Review the evidence");
  await sleep(6000);
  await R.hold(3500, "evidence");
  await R.still("evidence");
  await R.click(R.page.getByLabel("Pay the merchant").first(), "Pay the merchant");
  await R.click(R.page.getByRole("checkbox").first(), "co-signer 9b5a62…ef54");
  await R.click(R.page.getByRole("button", { name: "Sign and propose" }).first(), "Sign and propose");
  await R.see("Proposed:", "proposed", 120_000);
  await R.hold(2500, "proposed");
  await R.still("proposed");
  await R.disconnect();
  await R.connect("demo resolver 2");
  const cosign = R.page.getByRole("button", { name: "Co-sign this ruling" }).first();
  await cosign.waitFor({ state: "visible", timeout: 60_000 });
  await R.hold(1500, "waiting on you");
  await R.still("waiting-on-you");
  await R.click(cosign, "Co-sign this ruling");
  await R.see("Ruled for the merchant", "ruled", 180_000);
  await R.hold(4000, "ruled");
  await R.still("ruled");
  log("ruled");

  // The buyer's wallet afterwards.
  await B.open("/home?ccy=IN");
  await B.connect("demo buyer");
  await B.see("Recent", "home", 60_000);
  await sleep(8000);
  await B.hold(4000, "settled");
  await B.still("settled");
  log("done");
} catch (e) {
  console.error("FAILED:", e.message);
  for (const a of [B, M, R]) await a.still("error").catch(() => {});
  process.exitCode = 1;
} finally {
  for (const a of [B, M, R]) await a.stop();
  await browser.close();
}
