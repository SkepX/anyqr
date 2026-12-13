import { chromium } from "playwright-core";
import { mkdirSync } from "node:fs";
const S = "https://anyqr-preprod.vercel.app";
const out = new URL("./probe/", import.meta.url).pathname; mkdirSync(out, { recursive: true });
const b = await chromium.launch({ headless: true });
const c = await b.newContext({ viewport: { width: 1440, height: 900 } });
const p = await c.newPage();
await p.goto(S + "/merchant");
await p.waitForTimeout(5000);
await p.getByRole("button", { name: /connect wallet/i }).first().click();
await p.getByRole("button", { name: /^\s*demo merchant/i }).first().click();
const form = p.getByLabel("Display name");
await form.or(p.getByText("Your desk settings")).first().waitFor({ timeout: 60000 });
if (!(await form.isVisible().catch(() => false))) await p.getByText("Your desk settings").first().click();
await form.fill("Mumbai Liquidity Desk");
const upi = p.getByRole("button", { name: /UPI · INR/ }).first();
if ((await upi.getAttribute("aria-pressed")) !== "true") await upi.click();
await p.getByRole("button", { name: /^Save/ }).first().click();
await p.waitForTimeout(3000);
await p.getByText("Your desk settings").first().click();
await p.waitForTimeout(2500);
const sec = async () => { const txt = await p.locator("body").innerText(); const i = txt.indexOf("YOUR IDENTITY ON CHAIN"); return i < 0 ? "(no identity section)" : txt.slice(i, i + 380).replace(/\n+/g, " | "); };
console.log("opened ::", await sec());
const txt0 = await p.locator("body").innerText();
console.log("standing ::", txt0.match(/YOUR STANDING\n[^\n]*/)?.[0]?.replace("\n", " "));
const setup = p.getByRole("button", { name: "Set up my identity" });
if (await setup.isVisible().catch(() => false)) {
  const t0 = Date.now();
  await setup.click();
  for (let i = 0; i < 30; i++) { await p.waitForTimeout(1500); const t = await sec(); if (/Anchored ✓|Anchor my identity/.test(t)) { console.log(((Date.now() - t0) / 1000).toFixed(1), "s ::", t); break; } if (i % 5 === 4) console.log("...", t.slice(280, 380)); }
}
await p.getByText("Your identity on chain").first().scrollIntoViewIfNeeded().catch(() => {});
await p.screenshot({ path: out + "m-identity.png" });
const y = await p.evaluate(() => ({ h: document.body.scrollHeight, y: scrollY }));
console.log("page", JSON.stringify(y));
await b.close();
