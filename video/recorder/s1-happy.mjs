// Take 1: the happy path. A buyer pays a café's ₹20 UPI QR; a merchant
// accepts, pays the café, and is paid in tUSDM once the buyer confirms.
import { actor, launch, sleep } from "./lib.mjs";

const SHOP = { pa: "democafe@anyqr", pn: "Demo Café", am: "20" };
const PAY = `/pay?pa=${encodeURIComponent(SHOP.pa)}&rail=UPI&pn=${encodeURIComponent(SHOP.pn)}&am=${SHOP.am}&ccy=INR`;

const browser = await launch();
const B = await actor(browser, "s1", "buyer", "phone");
const M = await actor(browser, "s1", "merchant", "desktop");
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

try {
  // The merchant's desk is open and watching before anything is placed.
  await M.open("/merchant");
  await M.connect("demo merchant");
  // A fresh browser has no desk profile: open the settings and take UPI · INR.
  // A fresh desk opens its form by itself, a little after connecting;
  // otherwise the settings link opens it. Wait for whichever shows.
  const form = M.page.getByLabel("Display name");
  await form.or(M.page.getByText("Your desk settings")).first().waitFor({ timeout: 60_000 });
  if (!(await form.isVisible().catch(() => false)))
    await M.click(M.page.getByText("Your desk settings").first(), "Your desk settings");
  const name = M.page.getByLabel("Display name");
  await name.waitFor({ state: "visible", timeout: 20_000 });
  await M.type(name, "Mumbai Liquidity Desk", "Display name");
  const upi = M.page.getByRole("button", { name: /UPI · INR/ }).first();
  if ((await upi.getAttribute("aria-pressed")) !== "true") await M.click(upi, "UPI · INR");
  await M.click(M.page.getByRole("button", { name: /^Save/ }).first(), "Save");
  await sleep(6000);
  // The deployed quote boxes read the corridor only on load (fixed in
  // 3940cf1, not deployed): reload so they show it.
  await M.page.reload({ waitUntil: "domcontentloaded" });
  M.mark("reload");
  await M.see("live quotes", "quote board", 60_000);
  await sleep(4000);
  await M.see("Waiting for someone to accept");
  // Frame the order board, where the order will land.
  await M.page.evaluate(() => {
    const h = [...document.querySelectorAll("h1,h2,h3,div,p")].find((e) => e.textContent.trim() === "Waiting for someone to accept");
    if (h) window.scrollTo(0, h.getBoundingClientRect().top + window.scrollY - 140);
  });
  await sleep(800);
  M.mark("board");
  await M.still("desk");
  log("merchant ready");

  // The buyer.
  await B.open("/");
  await B.hold(2500, "landing");
  await B.still("landing");
  await B.click(B.page.getByText("Start paying").first(), "Start paying");
  await B.page.waitForURL(/\/start/);
  await B.hold(1200, "country");
  await B.click(B.page.getByRole("button", { name: /India/ }).first(), "India");
  await B.still("country");
  await B.click(B.page.getByRole("link", { name: /Continue/ }).first(), "Continue");
  await B.page.waitForURL(/\/home/);
  await B.hold(1500, "home, no wallet");
  await B.connect("demo buyer");
  await B.see("Scan any QR");
  await B.hold(2500, "wallet home");
  await B.still("home");
  await B.open(PAY);
  const pay = B.page.getByRole("button", { name: /^Pay ₹/ }).first();
  await pay.waitFor({ state: "visible" });
  await B.page.waitForFunction(() => /tUSDM/.test(document.body.innerText) && /quote/i.test(document.body.innerText), null, { timeout: 60_000 }).catch(() => {});
  await B.hold(2500, "pay screen");
  await B.still("pay");
  B.mark("quote", { usd: (await B.page.locator("body").innerText()).match(/=\s*([\d.]+)\s*tUSDM/)?.[1] });
  await B.click(pay, "Pay ₹20.00");
  await B.see("Waiting for a merchant", "waiting", 180_000);
  await B.still("waiting");
  log("order placed");

  // The merchant takes it.
  const accept = M.page.getByRole("button", { name: "Accept", exact: true }).first();
  await accept.waitFor({ state: "visible", timeout: 180_000 });
  await M.hold(1500, "order arrives");
  await M.still("incoming");
  M.mark("order", { id: (await M.page.locator("body").innerText()).match(/#([0-9a-f]{8,})/)?.[1] });
  await M.click(accept, "Accept");
  await M.see("Waiting for the shop", "waiting for QR", 180_000);
  await M.still("accepted");
  log("accepted");

  // The buyer sends the shop's QR, encrypted to the merchant.
  const send = B.page.getByRole("button", { name: "Send it securely" });
  await send.waitFor({ state: "visible", timeout: 180_000 });
  await B.hold(1500, "merchant accepted");
  await B.still("accepted");
  await B.click(send, "Send it securely");

  // The merchant pays the shop and says so.
  const paid = M.page.getByRole("button", { name: /I.ve paid ₹/ }).first();
  await paid.waitFor({ state: "visible", timeout: 180_000 });
  await M.hold(2500, "shop QR");
  await M.still("shop-qr");
  await M.click(paid, "I've paid ₹20.00");
  await M.see("Waiting for buyer", "waiting for buyer", 120_000).catch(() => {});
  await M.still("marked-paid");
  log("marked paid");

  // The buyer confirms; the escrow pays the merchant.
  const yes = B.page.getByRole("button", { name: "Yes, received" });
  await yes.waitFor({ state: "visible", timeout: 180_000 });
  await B.hold(2000, "did it land");
  await B.still("did-it-land");
  await B.click(yes, "Yes, received");
  await B.see("Recent", "home again", 180_000);
  await B.hold(4000, "paid");
  await B.still("paid");
  await M.page.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));
  await M.hold(15_000, "settled on the desk");
  await M.still("settled");
  log("settled");
} catch (e) {
  console.error("FAILED:", e.message);
  await B.still("error").catch(() => {});
  await M.still("error").catch(() => {});
  process.exitCode = 1;
} finally {
  await B.stop();
  await M.stop();
  await browser.close();
}
