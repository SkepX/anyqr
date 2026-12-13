// Take 1 (v2): the happy path with identity on both sides.
//
// The merchant sets up their on-chain identity on a fresh desk. The buyer is
// a wallet that has never paid (the "demo resolver 2" test wallet), so its
// first Pay shows the one-time identity step. ONE SHOT: once that wallet
// anchors, the step never shows for it again.
import { actor, launch, sleep } from "./lib.mjs";

const SHOP = { pa: "democafe@anyqr", pn: "Demo Café", am: "20" };
const PAY = `/pay?pa=${encodeURIComponent(SHOP.pa)}&rail=UPI&pn=${encodeURIComponent(SHOP.pn)}&am=${SHOP.am}&ccy=INR`;
const BUYER = process.env.BUYER_WALLET ?? "demo resolver 2";

const browser = await launch();
const B = await actor(browser, "s1", "buyer", "phone");
const M = await actor(browser, "s1", "merchant", "desktop");
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const scrollTo = (a, text, offset) =>
  a.page.getByText(text).first().evaluate((e, o) => window.scrollTo({ top: e.getBoundingClientRect().top + window.scrollY - o, behavior: "smooth" }), offset);

try {
  // ---- Merchant: a fresh desk, then its identity.
  await M.open("/merchant");
  await M.connect("demo merchant");
  const form = M.page.getByLabel("Display name");
  await form.or(M.page.getByText("Your desk settings")).first().waitFor({ timeout: 60_000 });
  if (!(await form.isVisible().catch(() => false)))
    await M.click(M.page.getByText("Your desk settings").first(), "Your desk settings");
  await form.waitFor({ state: "visible", timeout: 20_000 });
  await M.type(form, "Mumbai Liquidity Desk", "Display name");
  const upi = M.page.getByRole("button", { name: /UPI · INR/ }).first();
  if ((await upi.getAttribute("aria-pressed")) !== "true") await M.click(upi, "UPI · INR");
  await M.click(M.page.getByRole("button", { name: /^Save/ }).first(), "Save");
  await sleep(3000);
  // Saving closes the form; the identity section is inside it.
  if (!(await M.page.getByText("Your identity on chain").first().isVisible().catch(() => false)))
    await M.click(M.page.getByText("Your desk settings").first(), "Your desk settings (identity)");
  const setup = M.page.getByRole("button", { name: "Set up my identity" });
  await setup.waitFor({ state: "visible", timeout: 30_000 });
  // Standing and identity sit one above the other: one framing shows both.
  const hasStanding = await M.page.getByText("Your standing").first().waitFor({ timeout: 15_000 }).then(() => true, () => false);
  await scrollTo(M, hasStanding ? "Your standing" : "Your identity on chain", 220);
  await sleep(1500);
  M.mark("identity framed", {
    standing: hasStanding ? await M.box(M.page.getByText("Your standing").first()) : null,
    identity: await M.box(M.page.getByText("Your identity on chain").first()),
    standingText: hasStanding ? (await M.page.locator("body").innerText()).match(/(bronze|silver|gold|new)[^\n]*settled[^\n]*/i)?.[0] : null,
  });
  await M.hold(4500, "standing");
  await M.still("standing");
  await M.hold(3000, "identity before");
  await M.click(setup, "Set up my identity");
  await M.see("Anchored ✓", "identity anchored", 120_000);
  await M.hold(4000, "identity anchored");
  await M.still("identity-anchored");

  // Back to a clean desk. Publish today's rate quote: an attestation signed
  // by the same identity.
  await M.page.reload({ waitUntil: "domcontentloaded" });
  M.mark("reload");
  await M.see("Your rate", "rate box", 90_000);
  await sleep(3000);
  await scrollTo(M, "Your rate", 160);
  await sleep(1200);
  const publish = M.page.getByRole("button", { name: "Publish quote" });
  if (await publish.isVisible().catch(() => false)) {
    M.mark("rate framed", { box: await M.box(M.page.getByText("Your rate").first()) });
    await M.hold(3000, "rate before");
    await M.still("rate-before");
    await M.click(publish, "Publish quote");
    await M.page.getByRole("button", { name: "Publishing…" }).waitFor({ state: "visible", timeout: 20_000 }).catch(() => {});
    await M.page.getByRole("button", { name: "Publishing…" }).waitFor({ state: "hidden", timeout: 180_000 });
    await M.hold(2500, "quote published");
    await M.still("rate-published");
    // The read-back lags the chain by a block or two.
    for (let i = 0; i < 6; i++) {
      await sleep(20_000);
      await M.page.reload({ waitUntil: "domcontentloaded" });
      M.mark("reload");
      if (await M.page.getByText(/Live at/).first().waitFor({ timeout: 25_000 }).then(() => true, () => false)) break;
    }
    log("quote live:", await M.page.getByText(/Live at/).first().isVisible().catch(() => false));
  }
  await M.see("live quotes", "quote board", 90_000);
  await sleep(3000);
  await scrollTo(M, "Your rate", 160).catch(() => {});
  await sleep(1200);
  M.mark("rate live framed", { box: await M.box(M.page.getByText("Your rate").first()) });
  await M.hold(3500, "rate live");
  await M.still("rate-live");
  await M.see("Waiting for someone to accept");
  M.mark("board");
  log("merchant ready");

  // ---- Buyer: landing, the country list, then a first payment.
  await B.open("/");
  await B.hold(2500, "landing");
  await B.still("landing");
  await B.click(B.page.getByText("Start paying").first(), "Start paying");
  await B.page.waitForURL(/\/start/);
  await B.hold(2500, "countries top");
  await B.still("countries");
  await B.page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" }));
  await B.hold(2500, "countries bottom");
  await B.page.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));
  await sleep(1000);
  await B.click(B.page.getByRole("button", { name: /India/ }).first(), "India");
  await B.click(B.page.getByRole("link", { name: /Continue/ }).first(), "Continue");
  await B.page.waitForURL(/\/home/);
  await B.connect(BUYER);
  await B.see("Scan any QR");
  await B.hold(3000, "wallet home");
  await B.still("home");
  await B.open(PAY);
  const pay = B.page.getByRole("button", { name: /^Pay ₹/ }).first();
  await pay.waitFor({ state: "visible" });
  await B.page.waitForFunction(() => /tUSDM/.test(document.body.innerText) && /quote/i.test(document.body.innerText), null, { timeout: 60_000 }).catch(() => {});
  await B.hold(3000, "pay screen");
  await B.still("pay");
  await B.click(pay, "Pay ₹20.00");
  // The one-time identity step.
  await B.see("Set up your payment identity", "identity step", 120_000);
  await B.hold(5000, "identity step");
  await B.still("identity-step");
  await B.click(B.page.getByRole("button", { name: "Continue" }), "Continue (identity)");
  await B.hold(2500, "setting up");
  await B.see("Waiting for a merchant", "waiting", 420_000);
  await B.still("waiting");
  log("identity anchored, order placed");

  // ---- Merchant takes it.
  const accept = M.page.getByRole("button", { name: "Accept", exact: true }).first();
  await accept.waitFor({ state: "visible", timeout: 240_000 });
  await scrollTo(M, "Waiting for someone to accept", 160);
  await sleep(1000);
  await M.hold(1500, "order arrives");
  M.mark("order", { id: (await M.page.locator("body").innerText()).match(/#([0-9a-f]{8,})/)?.[1] });
  await M.click(accept, "Accept");
  const send = B.page.getByRole("button", { name: "Send it securely" });
  for (let i = 0; i < 3; i++) {
    if (await send.waitFor({ state: "visible", timeout: 45_000 }).then(() => true, () => false)) break;
    if (await accept.isVisible().catch(() => false)) {
      log("accept bounced; retrying");
      await M.click(accept, "Accept (retry)");
    }
  }
  await send.waitFor({ state: "visible", timeout: 180_000 });
  M.mark("accepted");
  log("accepted");
  await B.hold(1500, "merchant accepted");
  await B.click(send, "Send it securely");

  const paid = M.page.getByRole("button", { name: /I.ve paid ₹/ }).first();
  await paid.waitFor({ state: "visible", timeout: 180_000 });
  await M.hold(2500, "shop QR");
  await M.click(paid, "I've paid ₹20.00");
  log("marked paid");

  const yes = B.page.getByRole("button", { name: "Yes, received" });
  await yes.waitFor({ state: "visible", timeout: 180_000 });
  await B.hold(2000, "did it land");
  await B.click(yes, "Yes, received");
  await B.see("Recent", "home again", 240_000);
  await B.see("Anchored on chain", "identity card", 60_000).catch(() => {});
  B.mark("aid", { text: await B.page.getByText(/^E[A-Za-z0-9_-]{43}$/).first().innerText().catch(() => null), box: await B.box(B.page.getByText("Anchored on chain").first()).catch(() => null) });
  await B.hold(5000, "paid");
  await B.still("paid");
  await M.page.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));
  await M.hold(15_000, "settled on the desk");
  await M.still("settled");
  // The standing after the trade (the buyer's stamp may take a block to show).
  try {
    await M.click(M.page.getByText("Your desk settings").first(), "Your desk settings (after)");
    await M.page.getByText("Your standing").first().waitFor({ timeout: 20_000 });
    await scrollTo(M, "Your standing", 220);
    await sleep(1500);
    M.mark("standing after", { box: await M.box(M.page.getByText("Your standing").first()), standingText: (await M.page.locator("body").innerText()).match(/(bronze|silver|gold|new)[^\n]*settled[^\n]*/i)?.[0] });
    await M.hold(4000, "standing after");
    await M.still("standing-after");
  } catch (e) {
    log("standing after: skipped", e.message.slice(0, 80));
  }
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
