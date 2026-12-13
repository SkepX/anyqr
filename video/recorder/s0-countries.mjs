// Take 0: the landing page and the country picker, for the film's opening.
//
// Recorded on its own (no wallet, no transaction) so the opening can be
// re-shot whenever the corridor list changes, without spending the one-shot
// first-payment take.
import { actor, launch, sleep } from "./lib.mjs";

const browser = await launch();
const B = await actor(browser, "s0", "buyer", "phone");

try {
  await B.open("/");
  await B.hold(2500, "landing");
  await B.still("landing");
  await B.click(B.page.getByText("Start paying").first(), "Start paying");
  await B.page.waitForURL(/\/start/);
  // The click left the pointer over a row, which draws it as hovered.
  await B.page.mouse.move(2, 2);
  await B.hold(3500, "countries top");
  await B.still("countries");
  await B.page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" }));
  await B.hold(3000, "countries bottom");
  await B.still("countries-bottom");
  await B.page.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));
  await sleep(1500);
  console.log("soon labels:", await B.page.getByText("· soon").count());
} catch (e) {
  console.error("FAILED:", e.message);
  process.exitCode = 1;
} finally {
  await B.stop();
  await browser.close();
}
