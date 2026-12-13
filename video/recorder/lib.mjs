// Records the real Preprod app for the demo film.
//
// Each actor is a separate browser context (its own wallet, its own
// storage) whose page is captured with the CDP screencast at device
// resolution. Every frame is saved with its timestamp, and every click or
// moment the film cuts on is logged with the element's box, so the edit
// can rebuild a cursor and cut on real events.
import { chromium } from "playwright-core";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SITE = process.env.SITE ?? "https://anyqr-preprod.vercel.app";
const TAKES = new URL("./takes/", import.meta.url).pathname;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const now = () => Date.now() / 1000;

export async function launch() {
  // CHROME names an installed browser, when Playwright's own is not downloaded.
  return chromium.launch({
    headless: true,
    args: ["--hide-scrollbars"],
    ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  });
}

const SIZES = {
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 },
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 },
};

/**
 * Replace private strings (a real UPI ID) in what the page shows, before
 * it paints, so they never reach a captured frame. Display only: the app's
 * state keeps the real value.
 */
const maskScript = (pairs) => {
  const swap = (node) => {
    for (const [from, to] of pairs) if (node.nodeValue.includes(from)) node.nodeValue = node.nodeValue.split(from).join(to);
  };
  const walk = (root) => {
    const it = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (it.nextNode()) swap(it.currentNode);
  };
  new MutationObserver((ms) => {
    for (const m of ms) {
      if (m.type === "characterData") swap(m.target);
      for (const n of m.addedNodes) n.nodeType === 3 ? swap(n) : n.nodeType === 1 && walk(n);
    }
  }).observe(document, { subtree: true, childList: true, characterData: true });
};

export async function actor(browser, take, name, kind, { mask = [] } = {}) {
  const dir = join(TAKES, take, name);
  mkdirSync(join(dir, "frames"), { recursive: true });
  mkdirSync(join(dir, "stills"), { recursive: true });
  const context = await browser.newContext({ ...SIZES[kind], colorScheme: "light", locale: "en-IN", timezoneId: "Asia/Kolkata" });
  if (mask.length) await context.addInitScript(maskScript, mask);
  const page = await context.newPage();
  const frames = [];
  const events = [];
  let n = 0;
  let cdp = null;

  const save = () => {
    writeFileSync(join(dir, "frames.json"), JSON.stringify(frames));
    writeFileSync(join(dir, "events.json"), JSON.stringify(events, null, 1));
  };

  // Chrome's screencast always delivers frames at 1x, which goes soft
  // the moment the film pushes in. Screenshots honour the device scale, and
  // headless Chrome takes them at ~30 fps, so the camera is a loop of them,
  // capped at FPS and skipping frames identical to the last.
  // Long waits (the 10-minute accept window, a Gmail sign-in) are cut in
  // the edit, and a spinner defeats the duplicate check: at full rate they
  // filled the disk. slow(true) drops to one frame every 2 s.
  const FPS = 20;
  let interval = 1000 / FPS;
  let rolling = false;
  let loop = null;
  async function startCam() {
    cdp = await context.newCDPSession(page);
    rolling = true;
    let prev = "";
    loop = (async () => {
      while (rolling) {
        const t = now();
        try {
          // Playwright's own screenshot: device scale, and it follows the
          // scroll. A raw CDP clip got both wrong once a page scrolled.
          const data = (await page.screenshot({ type: "jpeg", quality: 86, animations: "allow", caret: "initial", scale: "device" })).toString("base64");
          if (data !== prev) {
            const file = `${String(n++).padStart(6, "0")}.jpg`;
            writeFileSync(join(dir, "frames", file), Buffer.from(data, "base64"));
            frames.push({ file, t });
            prev = data;
          }
        } catch {
          /* mid-navigation: the next tick catches up */
        }
        const wait = interval - (now() - t) * 1000;
        if (wait > 0) await sleep(wait);
      }
    })();
  }

  const a = {
    name,
    kind,
    page,
    context,
    dir,
    async open(path) {
      await page.goto(SITE + path, { waitUntil: "domcontentloaded" });
      if (!cdp) await startCam();
      this.mark("open", { path });
    },
    mark(type, extra = {}) {
      events.push({ t: now(), type, ...extra });
      save();
    },
    async box(locator) {
      const b = await locator.boundingBox();
      return b && { x: b.x, y: b.y, w: b.width, h: b.height };
    },
    /** Click like a person: the cursor travels, then the click lands. */
    async click(locator, label) {
      await locator.waitFor({ state: "visible", timeout: 120_000 });
      await locator.scrollIntoViewIfNeeded();
      await sleep(600);
      const box = await this.box(locator);
      this.mark("click", { label, box });
      await locator.click();
      await sleep(400);
    },
    async type(locator, text, label) {
      await this.click(locator, label);
      await locator.fill("");
      this.mark("type", { label, text });
      await locator.pressSequentially(text, { delay: 70 });
    },
    async see(text, label = text, timeout = 180_000) {
      const loc = page.getByText(text, { exact: false }).first();
      await loc.waitFor({ state: "visible", timeout });
      this.mark("see", { label, box: await this.box(loc) });
      return loc;
    },
    async still(label) {
      const file = `${String(events.length).padStart(3, "0")}-${label}.png`;
      await page.screenshot({ path: join(dir, "stills", file) });
      this.mark("still", { label, file });
    },
    async hold(ms, label = "hold") {
      this.mark("hold", { label, ms });
      await sleep(ms);
    },
    async connect(wallet) {
      const btn = page.getByRole("button", { name: /connect wallet/i }).first();
      const entry = page.getByRole("button", { name: new RegExp(`^\\s*${wallet}`, "i") }).first();
      const key = wallet.replace(/\s+/g, "");
      // The demo wallets register a moment after load, and the chooser lists
      // what it found on its one scan. Wait for the wallet to register; if
      // the scan still ran first, a reload (chunks now cached) fixes the order.
      for (let i = 0; ; i++) {
        await page.waitForFunction((k) => !!window.cardano?.[k], key, { timeout: 30_000 }).catch(() => {});
        await sleep(1500);
        await this.click(btn, "Connect wallet");
        if (await entry.waitFor({ state: "visible", timeout: 5000 }).then(() => true, () => false)) break;
        if (i >= 4) throw new Error(`${wallet} never appeared in the wallet list`);
        await page.reload({ waitUntil: "domcontentloaded" });
        this.mark("reload");
      }
      await this.click(entry, wallet);
      await sleep(2500);
      this.mark("connected", { wallet });
    },
    async disconnect() {
      await this.click(page.getByRole("button", { name: /addr_/ }).first(), "wallet menu");
      await this.click(page.getByRole("button", { name: /^disconnect$/i }).first(), "Disconnect");
      await sleep(1000);
    },
    slow(on) {
      interval = on ? 2000 : 1000 / FPS;
      this.mark(on ? "slow" : "fast");
    },
    async stop() {
      rolling = false;
      if (loop) await loop;
      save();
      await context.close();
    },
  };
  return a;
}
