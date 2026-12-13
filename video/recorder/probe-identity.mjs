// Off camera: what the identity UI shows, before recording it.
//  - merchant: "Set up my identity" on a fresh browser (a signature, no fee)
//  - new buyer (demo resolver 2): the one-time step after Pay, WITHOUT continuing
import { chromium } from "playwright-core";
const S = "https://anyqr-preprod.vercel.app";
const out = new URL("./probe/", import.meta.url).pathname;
import { mkdirSync } from "node:fs";
mkdirSync(out, { recursive: true });
const b = await chromium.launch({ headless: true });
const t0 = Date.now(); const T = () => ((Date.now() - t0) / 1000).toFixed(1);
async function connect(p, wallet) {
  const btn = p.getByRole("button", { name: /connect wallet/i }).first();
  const entry = p.getByRole("button", { name: new RegExp(`^\\s*${wallet}`, "i") }).first();
  for (let i = 0; i < 5; i++) { await btn.click(); if (await entry.waitFor({ timeout: 4000 }).then(() => 1, () => 0)) break; await btn.click().catch(() => {}); await p.waitForTimeout(1500); }
  await entry.click(); await p.waitForTimeout(3000);
}
{
  const c = await b.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const p = await c.newPage();
  await p.goto(S + "/merchant"); await connect(p, "demo merchant");
  const form = p.getByLabel("Display name");
  await form.or(p.getByText("Your desk settings")).first().waitFor({ timeout: 60000 });
  if (!(await form.isVisible().catch(() => false))) await p.getByText("Your desk settings").first().click();
  await form.fill("Mumbai Liquidity Desk");
  const upi = p.getByRole("button", { name: /UPI · INR/ }).first();
  if ((await upi.getAttribute("aria-pressed")) !== "true") await upi.click();
  await p.getByRole("button", { name: /^Save/ }).first().click();
  await p.waitForTimeout(3000);
  const setup = p.getByRole("button", { name: "Set up my identity" });
  console.log(T(), "set up button visible:", await setup.isVisible().catch(() => false));
  await setup.scrollIntoViewIfNeeded(); await p.screenshot({ path: out + "m1-before.png" });
  await setup.click();
  for (let i = 0; i < 40; i++) {
    await p.waitForTimeout(1500);
    const txt = await p.locator("body").innerText();
    const m = txt.match(/Anchored ✓[^\n]*|Anchor my identity|Checking whether this identity[^\n]*|Setting up…/);
    if (i % 4 === 0) console.log(T(), "identity state:", m?.[0]);
    if (/Anchored ✓|Anchor my identity/.test(m?.[0] ?? "")) break;
  }
  await p.getByText("Your identity on chain").first().scrollIntoViewIfNeeded();
  await p.screenshot({ path: out + "m2-after.png" });
  const txt = await p.locator("body").innerText();
  console.log("standing:", txt.match(/(bronze|silver|gold|new)[^\n]*settled[^\n]*/i)?.[0], "| rate:", txt.match(/Live at[^\n]*|You have no live quote[^\n]*/)?.[0]);
  await c.close();
}
{
  const c = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  const p = await c.newPage();
  await p.goto(S + "/home?ccy=IN"); await connect(p, "demo resolver 2");
  await p.getByText("Scan any QR").first().waitFor({ timeout: 60000 });
  await p.waitForTimeout(3000); await p.screenshot({ path: out + "b1-home.png" });
  await p.goto(S + "/pay?pa=democafe%40anyqr&rail=UPI&pn=Demo%20Caf%C3%A9&am=20&ccy=INR");
  const pay = p.getByRole("button", { name: /^Pay ₹/ }).first();
  await pay.waitFor(); await p.waitForTimeout(5000); await p.screenshot({ path: out + "b2-pay.png" });
  console.log(T(), "pay enabled:", await pay.isEnabled());
  await pay.click();
  const step = p.getByText("Set up your payment identity").first();
  const ok = await step.waitFor({ timeout: 90000 }).then(() => 1, () => 0);
  console.log(T(), "identity step shown:", !!ok, "| body:", (await p.locator("body").innerText()).split("\n").filter((l) => /identity|Continue|Checking|wrong/i.test(l)).join(" | ").slice(0, 300));
  await p.screenshot({ path: out + "b3-step.png" });
  await c.close();
}
await b.close();
