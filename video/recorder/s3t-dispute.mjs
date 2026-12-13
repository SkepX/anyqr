// Take 3 (the cut that ships): the shop says it never got the money, the
// merchant's desk asks for proof, and two resolvers release the escrow to
// the merchant. No bank-alert proof on this order: the film says the proof
// was shown in the Telegram support chat.
import { actor, launch, sleep } from "./lib.mjs";

const SHOP = { pa: "cornerstore@anyqr", pn: "Corner Store", am: "15" };
const PAY = `/pay?pa=${encodeURIComponent(SHOP.pa)}&rail=UPI&pn=${encodeURIComponent(SHOP.pn)}&am=${SHOP.am}&ccy=INR`;

const browser = await launch();
const B = await actor(browser, "s3", "buyer", "phone");
const M = await actor(browser, "s3", "merchant", "desktop");
const R = await actor(browser, "s3", "resolvers", "desktop");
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
  await B.click(pay, "Pay");
  await B.see("Waiting for a merchant", "waiting", 180_000);

  const accept = M.page.getByRole("button", { name: "Accept", exact: true }).first();
  await accept.waitFor({ state: "visible", timeout: 180_000 });
  await M.hold(1500, "order arrives");
  M.mark("order", { id: (await M.page.locator("body").innerText()).match(/#([0-9a-f]{8,})/)?.[1] });
  await M.click(accept, "Accept");
  const send = B.page.getByRole("button", { name: "Send it securely" });
  for (let i = 0; i < 3; i++) {
    if (await send.waitFor({ state: "visible", timeout: 40_000 }).then(() => true, () => false)) break;
    if (await accept.isVisible().catch(() => false)) {
      log("accept bounced; retrying");
      await M.click(accept, "Accept (retry)");
    }
  }
  await send.waitFor({ state: "visible", timeout: 120_000 });
  await B.hold(1200, "merchant accepted");
  await B.click(send, "Send it securely");

  const paid = M.page.getByRole("button", { name: /I.ve paid ₹/ }).first();
  await paid.waitFor({ state: "visible", timeout: 180_000 });
  await M.hold(2500, "shop QR");
  await M.click(paid, "I've paid");
  log("marked paid");

  const no = B.page.getByRole("button", { name: /I never got the money/ }).first();
  await no.waitFor({ state: "visible", timeout: 180_000 });
  await B.hold(2500, "did it land");
  await B.still("did-it-land");
  await B.click(no, "No — I never got the money");
  await sleep(900);
  await B.click(B.page.getByRole("button", { name: /Tap again to freeze/ }).first(), "Tap again to freeze");
  await B.see("Disputed: the escrow is frozen", "disputed", 180_000);
  await B.hold(3000, "disputed");
  await B.still("disputed");
  log("disputed");

  // The merchant's desk asks for proof.
  await M.see("Prove you paid the shop", "prove", 180_000);
  await M.page.getByText("Prove you paid the shop").first().evaluate((e) => {
    window.scrollTo({ top: e.getBoundingClientRect().top + window.scrollY - 260, behavior: "smooth" });
  });
  await sleep(1500);
  M.mark("prove framed", { box: await M.box(M.page.getByText("Prove you paid the shop").first()) });
  await M.hold(4500, "prove card");
  await M.still("prove");

  // The resolvers.
  await R.open("/admin");
  await R.hold(2500, "admin");
  await R.connect("demo resolver 1");
  await R.see("you are one of them");
  await R.hold(2500, "resolver 1");
  await R.still("resolver1");
  await R.click(R.page.getByLabel("Pay the merchant").first(), "Pay the merchant");
  await R.click(R.page.getByRole("checkbox").first(), "co-signer 9b5a62…ef54");
  await R.hold(800, "chosen");
  await R.click(R.page.getByRole("button", { name: "Sign and propose" }).first(), "Sign and propose");
  await R.see("Proposed:", "proposed", 120_000);
  await R.hold(3000, "proposed");
  await R.still("proposed");
  await R.disconnect();
  await R.connect("demo resolver 2");
  const cosign = R.page.getByRole("button", { name: "Co-sign this ruling" }).first();
  await cosign.waitFor({ state: "visible", timeout: 60_000 });
  await R.hold(2000, "waiting on you");
  await R.still("waiting-on-you");
  await R.click(cosign, "Co-sign this ruling");
  await R.see("Ruled for the merchant", "ruled", 180_000);
  await R.hold(4000, "ruled");
  await R.still("ruled");
  log("ruled");

  await B.see("Dispute settled", "settled", 300_000);
  await B.hold(3500, "settled");
  await B.still("settled");
  await M.page.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));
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
