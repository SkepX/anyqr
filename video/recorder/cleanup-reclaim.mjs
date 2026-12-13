// Reclaim any lapsed demo-buyer orders, off camera, so a take starts clean.
import { chromium } from "playwright-core";
const b = await chromium.launch({ headless: true });
const c = await b.newContext({ viewport: { width: 390, height: 844 } });
const p = await c.newPage();
await p.goto("https://anyqr-preprod.vercel.app/home?ccy=IN");
await p.getByRole("button", { name: /connect wallet/i }).first().click();
await p.getByRole("button", { name: /^\s*demo buyer/i }).first().click();
await p.getByText("Scan any QR").first().waitFor({ timeout: 60_000 });
await p.goto("https://anyqr-preprod.vercel.app/pay?pa=democafe%40anyqr&rail=UPI&pn=Demo%20Caf%C3%A9&am=20&ccy=INR");
await p.waitForTimeout(8000);
const locked = await p.getByText("Locked funds from earlier orders").isVisible().catch(() => false);
console.log("locked funds shown:", locked);
for (let i = 0; i < 5; i++) {
  const r = p.getByRole("button", { name: /^Reclaim$/ }).first();
  if (!(await r.isVisible().catch(() => false))) break;
  await r.click();
  await p.waitForTimeout(25_000);
  console.log("reclaim clicked", i + 1);
}
console.log((await p.locator("body").innerText()).split("\n").filter((l) => /reclaim|locked/i.test(l)).slice(0, 6).join(" | "));
await b.close();
