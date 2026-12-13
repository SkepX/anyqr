// Take 3: the shop says it never got the money. The merchant proves the
// payment with the bank's UPI alert in Gmail (the person does the Gmail
// part in their own browser, from the Reclaim link this prints), then two
// resolvers review the evidence and release the escrow to the merchant.
//
//   SHOP_PA=<real vpa> SHOP_PN="<shop name>" AMOUNT=<rupees> SHOW_PA=<masked vpa> node s3-dispute.mjs
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { actor, launch, sleep } from "./lib.mjs";

const { SHOP_PA, SHOP_PN = "Sharma General Store", AMOUNT, SHOW_PA } = process.env;
if (!SHOP_PA || !AMOUNT || !SHOW_PA) throw new Error("set SHOP_PA, AMOUNT and SHOW_PA");
const PAY = `/pay?pa=${encodeURIComponent(SHOP_PA)}&rail=UPI&pn=${encodeURIComponent(SHOP_PN)}&am=${AMOUNT}&ccy=INR`;
const mask = [[SHOP_PA, SHOW_PA], ...(process.env.SHOW_NAME ? [[process.env.REAL_NAME, process.env.SHOW_NAME]] : [])];

const browser = await launch();
const B = await actor(browser, "s3", "buyer", "phone", { mask });
const M = await actor(browser, "s3", "merchant", "desktop", { mask });
const R = await actor(browser, "s3", "resolvers", "desktop", { mask });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

try {
  await M.open("/merchant");
  await M.connect("demo merchant");
  // A fresh desk opens its form by itself, a little after connecting;
  // otherwise the settings link opens it. Wait for whichever shows.
  const form = M.page.getByLabel("Display name");
  await form.or(M.page.getByText("Your desk settings")).first().waitFor({ timeout: 60_000 });
  if (!(await form.isVisible().catch(() => false)))
    await M.click(M.page.getByText("Your desk settings").first(), "Your desk settings");
  const name = M.page.getByLabel("Display name");
  await name.waitFor({ state: "visible", timeout: 20_000 });
  await name.fill("Mumbai Liquidity Desk");
  const upi = M.page.getByRole("button", { name: /UPI · INR/ }).first();
  if ((await upi.getAttribute("aria-pressed")) !== "true") await upi.click();
  await M.page.getByRole("button", { name: /^Save/ }).first().click();
  await sleep(6000);
  // The deployed quote boxes read the corridor only on load (fixed in
  // 3940cf1, not deployed): reload so they show it.
  await M.page.reload({ waitUntil: "domcontentloaded" });
  M.mark("reload");
  await M.see("live quotes", "quote board", 60_000);
  await sleep(4000);
  await M.see("Waiting for someone to accept");
  await M.page.evaluate(() => {
    const h = [...document.querySelectorAll("h1,h2,h3,div,p")].find((e) => e.textContent.trim() === "Waiting for someone to accept");
    if (h) window.scrollTo(0, h.getBoundingClientRect().top + window.scrollY - 140);
  });
  M.mark("board");
  log("merchant ready");

  await B.open("/home?ccy=IN");
  await B.connect("demo buyer");
  await B.see("Scan any QR");
  await B.open(PAY);
  const pay = B.page.getByRole("button", { name: /^Pay ₹/ }).first();
  await pay.waitFor({ state: "visible" });
  await sleep(4000);
  await B.still("pay");
  await B.click(pay, `Pay ₹${AMOUNT}`);
  await B.see("Waiting for a merchant", "waiting", 180_000);

  const accept = M.page.getByRole("button", { name: "Accept", exact: true }).first();
  await accept.waitFor({ state: "visible", timeout: 180_000 });
  await M.hold(1500, "order arrives");
  await M.click(accept, "Accept");
  // An accept the chain refuses puts the order back on the board without a
  // word (seen on Preprod, 2026-12-03): try again rather than wait it out.
  for (let i = 0; i < 3; i++) {
    const took = await B.page.getByRole("button", { name: "Send it securely" }).waitFor({ state: "visible", timeout: 30_000 }).then(() => true, () => false);
    if (took) break;
    if (await accept.isVisible().catch(() => false)) {
      log("accept bounced; retrying");
      await M.click(accept, "Accept (retry)");
    }
  }

  const send = B.page.getByRole("button", { name: "Send it securely" });
  await send.waitFor({ state: "visible", timeout: 180_000 });
  await B.hold(1200, "merchant accepted");
  await B.click(send, "Send it securely");

  const paid = M.page.getByRole("button", { name: /I.ve paid ₹/ }).first();
  await paid.waitFor({ state: "visible", timeout: 180_000 });
  await M.hold(2500, "shop QR");
  await M.still("shop-qr");
  await M.click(paid, "I've paid");
  log("marked paid");

  // The buyer says the shop never got it, twice, and the escrow freezes.
  const no = B.page.getByRole("button", { name: /I never got the money/ }).first();
  await no.waitFor({ state: "visible", timeout: 180_000 });
  await B.hold(2000, "did it land");
  await B.still("did-it-land");
  await B.click(no, "No — I never got the money");
  await B.click(B.page.getByRole("button", { name: /Tap again to freeze/ }).first(), "Tap again to freeze");
  await B.see("Disputed: the escrow is frozen", "disputed", 180_000);
  await B.hold(2500, "disputed");
  await B.still("disputed");
  log("disputed");

  // The merchant proves the payment from Gmail.
  await M.see("Prove you paid the shop", "prove", 180_000);
  await M.page.getByText("Prove you paid the shop").first().evaluate((e) => {
    window.scrollTo({ top: e.getBoundingClientRect().top + window.scrollY - 220, behavior: "smooth" });
  });
  await sleep(1200);
  await M.hold(2500, "prove card");
  await M.still("prove");
  const popup = M.context.waitForEvent("page", { timeout: 120_000 });
  await M.click(M.page.getByRole("button", { name: "Prove the payment" }), "Prove the payment");
  const tab = await popup;
  for (let i = 0; i < 40 && tab.url() === "about:blank"; i++) await sleep(250);
  const url = tab.url();
  writeFileSync(join(M.dir, "..", "reclaim-url.txt"), url + "\n");
  log("RECLAIM URL:", url);
  await tab.close();
  await M.see("Finish in the Reclaim tab", "pending", 60_000);
  await M.still("pending");
  await M.hold(3000, "pending");
  for (const a of [B, M, R]) a.slow(true);
  await M.see("Matches this order", "verified", 30 * 60_000);
  for (const a of [B, M, R]) a.slow(false);
  await M.hold(4000, "verified");
  await M.still("verified");
  log("proof verified");

  // The resolvers review it and release the escrow to the merchant.
  await R.open("/admin");
  await R.hold(2000, "admin");
  await R.connect("demo resolver 1");
  await R.see("you are one of them");
  await R.hold(1500, "resolver 1");
  await R.still("resolver1");
  await R.click(R.page.getByRole("button", { name: "Review the evidence" }).first(), "Review the evidence");
  await sleep(6000);
  await R.hold(3000, "evidence");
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

  await B.see("Dispute settled", "settled", 300_000);
  await B.hold(3000, "settled");
  await B.still("settled");
  await M.hold(8000, "desk after");
  await M.still("after");
  log("done");
} catch (e) {
  console.error("FAILED:", e.message);
  for (const a of [B, M, R]) await a.still("error").catch(() => {});
  process.exitCode = 1;
} finally {
  for (const a of [B, M, R]) await a.stop();
  await browser.close();
}
