// Take 2: nobody accepts. The 10-minute accept window passes and the buyer
// takes the escrow back. No merchant context: nobody here accepts it.
import { actor, launch, sleep } from "./lib.mjs";

const SHOP = { pa: "democafe@anyqr", pn: "Demo Café", am: "20" };
const PAY = `/pay?pa=${encodeURIComponent(SHOP.pa)}&rail=UPI&pn=${encodeURIComponent(SHOP.pn)}&am=${SHOP.am}&ccy=INR`;

const browser = await launch();
const B = await actor(browser, "s2", "buyer", "phone");
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

try {
  await B.open("/home?ccy=IN");
  await B.connect("demo buyer");
  await B.see("Scan any QR");
  await B.open(PAY);
  const pay = B.page.getByRole("button", { name: /^Pay ₹/ }).first();
  await pay.waitFor({ state: "visible" });
  await sleep(4000);
  await B.click(pay, "Pay ₹20.00");
  await B.see("Waiting for a merchant", "waiting", 180_000);
  await B.still("waiting");
  log("placed; waiting out the accept window");
  await B.hold(4000, "waiting");
  B.slow(true);
  await B.see("no merchant accepted in time", "expired", 16 * 60_000);
  B.slow(false);
  await B.hold(3000, "expired");
  await B.still("expired");
  const reclaim = B.page.getByRole("button", { name: /^Reclaim$/ }).first();
  await B.click(reclaim, "Reclaim");
  await B.see("Reclaimed", "reclaimed", 180_000);
  await B.hold(4000, "reclaimed");
  await B.still("reclaimed");
  log("reclaimed");
} catch (e) {
  console.error("FAILED:", e.message);
  await B.still("error").catch(() => {});
  process.exitCode = 1;
} finally {
  await B.stop();
  await browser.close();
}
