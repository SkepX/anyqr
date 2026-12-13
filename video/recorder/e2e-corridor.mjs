// End-to-end check of a non-UPI corridor on Preprod (not a film take).
//
// The buyer pastes a shop's code on /scan, pays, the merchant accepts, the
// code travels to the desk encrypted on chain, and the desk shows a QR. The
// check that matters: the QR on the desk decodes to exactly the code the
// buyer scanned, because that is what the merchant's bank app will read.
//
//   node e2e-corridor.mjs ID      (QRIS, rupiah: also the no-decimals path)
//   node e2e-corridor.mjs PH      (QR Ph)
//   node e2e-corridor.mjs CO      (Colombia: the longest code, 483 characters)
//
// RESUME=1 picks up an order an earlier run left accepted, instead of
// placing a new one (the buyer taps Resume on the pay screen).
import { createRequire } from "node:module";
import { actor, launch, sleep } from "./lib.mjs";

const CASES = {
  ID: {
    ccy: "IDR",
    corridor: /QRIS · IDR/,
    symbol: "Rp",
    amount: "5000",
    amountShown: "5,000",
    // github.com/muhakmal/qris-parser, a synthetic static code
    code: "00020101021126570011ID.DANA.WWW011893600009150000000002090000000010303UMI51440014ID.CO.QRIS.WWW0215ID10200000000010303UMI5204581253033605802ID5909TEST SHOP6007JAKARTA61051234062070703A0163048827",
    payee: "ID1020000000001",
    name: "TEST SHOP",
    alt: "QRIS QR",
    kind: /QRIS merchant ID/i,
  },
  PH: {
    ccy: "PHP",
    corridor: /QRPh · PHP/,
    symbol: "₱",
    amount: "15",
    amountShown: "15.00",
    // docs.paymongo.com/reference/generate-mpm-qr, the static sample
    code: "00020101021128810011ph.ppmi.p2m0111PAEYPHM2XXX0324txo6s7rUaoPHLJvNcwQEbsG7041275337897818905030105204893153036085802PH591812D Wallet account6004Lipa61050421762300012ph.ppmi.qrph0503R1M0803***88470012ph.ppmi.qrph0127qr_d6750d7621e3c4df7a2474786304201A",
    payee: "PAEYPHM2XXX:txo6s7rUaoPHLJvNcwQEbsG7",
    name: "12D Wallet account",
    alt: "QRPh QR",
    kind: /acquirer and merchant ID/i,
  },
  CO: {
    ccy: "COP",
    corridor: /Nequi · COP/,
    symbol: "$",
    amount: "1500",
    amountShown: "1,500.00",
    // docs.cobre.com/create-a-counterparty-25933229e0.md: 483 characters, the longest sample
    code: "00020101021126320014CO.COM.CRB.LLA0410@CBRNEM3SA49250014CO.COM.CRB.RED0103CRB520400005303170540105802CO5918Pexto Colombia SAS6006BOGOTA610611011185260014CO.COM.CRB.INC01040.0090560016CO.COM.CRB.TRXID0132958b636a7d3e404585c0eda76d7689db91860014CO.COM.CRB.SEC0164a26ed16db9812eb18c4adbae362b1c63c4f4f024e1ecf2f740fece847a0a7b0c80270016CO.COM.CRB.CANAL0103POS81250015CO.COM.CRB.CIVA01020382260014CO.COM.CRB.IVA01040.0083270015CO.COM.CRB.BASE01040.0084250015CO.COM.CRB.CINC0102036304FDA5",
    payee: "@CBRNEM3SA",
    name: "Pexto Colombia SAS",
    alt: "Nequi QR",
    kind: /Bre-B key/i,
  },
};

const which = process.argv[2] ?? "ID";
const RESUME = process.env.RESUME === "1";
const C = CASES[which];
if (!C) throw new Error(`unknown case ${which}`);
const take = `e2e-${which}`;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const browser = await launch();
const B = await actor(browser, take, "buyer", "phone");
const M = await actor(browser, take, "merchant", "desktop");
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  log(ok ? "PASS" : "FAIL", name, detail);
};

/** Decode a QR image (a data: URL) with the same reader the app's scanner uses. */
async function decode(dataUrl) {
  const require = createRequire(new URL("../../app/package.json", import.meta.url));
  const page = await browser.newPage();
  await page.setContent("<div id='r'></div>");
  await page.addScriptTag({ path: require.resolve("html5-qrcode/html5-qrcode.min.js") });
  const text = await page.evaluate(async (url) => {
    const blob = await (await fetch(url)).blob();
    const file = new File([blob], "qr.png", { type: "image/png" });
    return await new window.Html5Qrcode("r").scanFile(file, false);
  }, dataUrl);
  await page.close();
  return text;
}

try {
  // ---- Merchant: a desk that settles this corridor.
  await M.open("/merchant");
  M.slow(true);
  await M.connect("demo merchant");
  const form = M.page.getByLabel("Display name");
  await form.or(M.page.getByText("Your desk settings")).first().waitFor({ timeout: 60_000 });
  if (!(await form.isVisible().catch(() => false))) await M.page.getByText("Your desk settings").first().click();
  await form.waitFor({ state: "visible", timeout: 20_000 });
  await form.fill("Mumbai Liquidity Desk");
  const corridor = M.page.getByRole("button", { name: C.corridor }).first();
  check("desk setup offers the corridor", await corridor.isVisible().catch(() => false));
  if ((await corridor.getAttribute("aria-pressed")) !== "true") await corridor.click();
  await M.page.getByRole("button", { name: /^Save/ }).first().click();
  await sleep(6000);
  await M.page.reload({ waitUntil: "domcontentloaded" });
  await M.see("Waiting for someone to accept", "board", 90_000);
  log("merchant ready");

  // ---- Buyer: the picker, then the shop's code pasted on /scan.
  await B.open("/start");
  B.slow(true);
  const soon = await B.page.getByText("· soon").count();
  check("every country is selectable on /start", soon === 0, `${soon} still marked soon`);
  await B.still("start");
  await B.open(`/home?ccy=${C.ccy}`);
  await B.connect("demo buyer");
  await B.see("Scan any QR");
  await B.open(`/scan?ccy=${C.ccy}`);
  const paste = B.page.locator("form input").first();
  await paste.waitFor({ state: "visible", timeout: 30_000 });
  await paste.fill(C.code);
  await B.page.getByRole("button", { name: "Go", exact: true }).click();
  await B.page.waitForURL(/\/pay\?/, { timeout: 30_000 });
  await B.see(C.name, "payee name", 30_000);
  check("pay screen names the shop", true, C.name);
  check("pay screen shows the scheme's payee", await B.page.getByText(C.payee, { exact: false }).first().isVisible().catch(() => false), C.payee);
  if (RESUME) {
    const resume = B.page.getByRole("button", { name: "Resume", exact: true }).first();
    await resume.waitFor({ state: "visible", timeout: 90_000 });
    await resume.click();
    log("resumed the order left accepted");
  } else {
    await B.page.locator('input[type="number"]').first().fill(C.amount);
    const pay = B.page.getByRole("button", { name: new RegExp(`^Pay ${esc(C.symbol)}`) }).first();
    await pay.waitFor({ state: "visible", timeout: 60_000 });
    await sleep(5000);
    const payLabel = (await pay.innerText()).trim();
    check("pay button writes the amount in the currency's own units", payLabel === `Pay ${C.symbol}${C.amountShown}`, payLabel);
    await B.still("pay");
    await pay.click();
    B.mark("pay");
    await B.see("Waiting for a merchant", "waiting", 420_000);
    log("order placed");

    // ---- Merchant takes it.
    const accept = M.page.getByRole("button", { name: "Accept", exact: true }).first();
    await accept.waitFor({ state: "visible", timeout: 240_000 });
    const row = (await M.page.locator("body").innerText()).match(new RegExp(`${esc(C.symbol)}\\s*${esc(C.amountShown)}`));
    check("board shows the order in the right units", !!row, row?.[0] ?? "");
    await M.still("board");
    await accept.click();
    const send = B.page.getByRole("button", { name: "Send it securely" });
    for (let i = 0; i < 4; i++) {
      if (await send.waitFor({ state: "visible", timeout: 45_000 }).then(() => true, () => false)) break;
      if (await accept.isVisible().catch(() => false)) {
        log("accept bounced; retrying");
        await accept.click();
      }
    }
    await send.waitFor({ state: "visible", timeout: 180_000 });
    log("accepted");
    await send.click();
  }

  // ---- The desk shows the shop's own code.
  if (RESUME) {
    // A fresh browser holds no decryption key: the card offers to derive it.
    const unlock = M.page.getByRole("button", { name: "Unlock with my wallet" }).first();
    const offered = await unlock.waitFor({ state: "visible", timeout: 90_000 }).then(() => true, () => false);
    check("a desk in a new browser is offered its key back", offered);
    if (offered) await unlock.click();
  }
  const paid = M.page.getByRole("button", { name: new RegExp(`I.ve paid ${esc(C.symbol)}`) }).first();
  await paid.waitFor({ state: "visible", timeout: 300_000 });
  const img = M.page.locator(`img[alt="${C.alt}"]`).first();
  await img.waitFor({ state: "visible", timeout: 120_000 });
  const decoded = await decode(await img.getAttribute("src")).catch((e) => `unreadable: ${e.message.split("\n")[0]}`);
  check("the desk's QR decodes to the code the buyer scanned", decoded === C.code, decoded === C.code ? `${decoded.length} characters` : decoded);
  // And as it is drawn on the page, not only as the image file behind it.
  await img.scrollIntoViewIfNeeded();
  const shot = `data:image/png;base64,${(await img.screenshot({ type: "png" })).toString("base64")}`;
  const seen = await decode(shot).catch((e) => `unreadable: ${e.message.split("\n")[0]}`);
  const box = await img.boundingBox();
  check("the QR as drawn on the desk decodes too", seen === C.code, `${Math.round(box.width)} px wide on screen`);
  const card = await M.page.locator("li", { has: img }).first().innerText();
  check("desk names the payee", card.includes(C.payee), C.payee);
  check("desk says what the identifier is", C.kind.test(card));
  check("desk tells the merchant to scan", /Scan the code with your bank app/.test(card));
  check("desk has no UPI label on this order", !/UPI ID/.test(card));
  await img.scrollIntoViewIfNeeded();
  await M.still("pay-card");
  await paid.click();
  log("marked paid");

  // ---- Buyer confirms; the escrow releases.
  const yes = B.page.getByRole("button", { name: "Yes, received" });
  await yes.waitFor({ state: "visible", timeout: 240_000 });
  await yes.click();
  await B.see("Recent", "home again", 300_000);
  check("order settled", true);
  await B.still("settled");
} catch (e) {
  check("ran to the end", false, e.message.split("\n")[0]);
  await B.still("error").catch(() => {});
  await M.still("error").catch(() => {});
  for (const a of [B, M]) {
    const text = await a.page.locator("body").innerText().catch(() => "");
    log(`${a.name} screen:`, text.replace(/\s+/g, " ").slice(0, 600));
  }
  process.exitCode = 1;
} finally {
  await B.stop();
  await M.stop();
  await browser.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; failed: ${failed.map((f) => f.name).join("; ")}` : ""}`);
  if (failed.length) process.exitCode = 1;
}
