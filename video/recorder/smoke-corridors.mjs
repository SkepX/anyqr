// Smoke check of a deployed site, with no wallet and no transaction: the
// picker offers every country, and a published sample code from each one
// pasted on /scan reaches the pay screen naming the right payee.
//
//   SITE=https://anyqr.cash node smoke-corridors.mjs
import { chromium } from "playwright-core";

const SITE = process.env.SITE ?? "https://anyqr-preprod.vercel.app";

// One published sample per country (sources: sdk/src/__tests__/qr-schemes.test.ts).
const SAMPLES = [
  ["INR", "upi://pay?pa=democafe@anyqr&pn=Demo%20Cafe", ["democafe@anyqr", "Demo Cafe"]],
  ["IDR", "00020101021126570011ID.DANA.WWW011893600009150000000002090000000010303UMI51440014ID.CO.QRIS.WWW0215ID10200000000010303UMI5204581253033605802ID5909TEST SHOP6007JAKARTA61051234062070703A0163048827", ["ID1020000000001", "TEST SHOP"]],
  ["VND", "00020101021238570010A00000072701270006970403011300110123456780208QRIBFTTA530370454061800005802VN62340107NPS68690819thanh toan don hang63042E2E", ["970403:0011012345678"]],
  ["THB", "00020101021129370016A000000677010111011300668012345675802TH530376463046197", ["0801234567"]],
  ["PHP", "00020101021128810011ph.ppmi.p2m0111PAEYPHM2XXX0324txo6s7rUaoPHLJvNcwQEbsG7041275337897818905030105204893153036085802PH591812D Wallet account6004Lipa61050421762300012ph.ppmi.qrph0503R1M0803***88470012ph.ppmi.qrph0127qr_d6750d7621e3c4df7a2474786304201A", ["PAEYPHM2XXX:txo6s7rUaoPHLJvNcwQEbsG7", "12D Wallet account"]],
  ["PEN", "0002010102113932acfba6cb922753c690f09280f365d7a25204561153036045802PE5906YAPERO6004Lima6304ECE9", ["acfba6cb922753c690f09280f365d7a2"]],
  ["COP", "00020101021226300014CO.COM.ACH.LLA0408@kamin0149250014CO.COM.ACH.RED0103ACH50290013CO.COM.ACH.CU0108@kamin01520400005303170540410005802CO5905Kamin60051100161051100162140704000008020080270016CO.COM.ACH.CANAL0103APP81250015CO.COM.ACH.CIVA01020282230014CO.COM.ACH.IVA0101083240015CO.COM.ACH.BASE0101084250015CO.COM.ACH.CINC01020285230014CO.COM.ACH.INC0101090300016CO.COM.ACH.TRXID010620004091460014CO.COM.ACH.SEC0124RKF/mxYcjwdvtISAkrIbpqap63042B49", ["@kamin01", "Kamin"]],
  ["USD", "https://pagar.deuna.app/H92p/merchant?id=MD1HRSTT6176UH1", ["MD1HRSTT6176UH1"]],
  ["ARS", "00020101021143530016com.mercadolibre0129https://mpago.la/pos/2602959950150011273265943055204970053030325802AR5917Prueba Perfumeria6004CABA63047720", ["27326594305", "Prueba Perfumeria"]],
];

// CHROME names an installed browser, when Playwright's own is not downloaded.
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
});
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(ok ? "PASS" : "FAIL", name, detail);
};

await page.goto(`${SITE}/`, { waitUntil: "domcontentloaded" });
const head = (await page.locator("h1").first().innerText()).replace(/\s+/g, " ");
check("landing", /Pay any local QR/.test(head), head);

await page.goto(`${SITE}/start`, { waitUntil: "domcontentloaded" });
await page.getByText("Where do we pay out?").waitFor({ timeout: 30_000 });
const rows = page.locator("ul li button");
check("picker lists ten countries", (await rows.count()) === 10, `${await rows.count()} rows`);
check("none is marked soon", (await page.getByText("· soon").count()) === 0);
check("none is disabled", (await page.locator("ul li button[disabled]").count()) === 0);

for (const [ccy, code, expect] of SAMPLES) {
  await page.goto(`${SITE}/scan?ccy=${ccy}`, { waitUntil: "domcontentloaded" });
  const paste = page.locator("form input").first();
  await paste.waitFor({ state: "visible", timeout: 30_000 });
  await paste.fill(code);
  await page.getByRole("button", { name: "Go", exact: true }).click();
  // The shop travels after "#", never in the query string the host logs.
  const arrived = await page.waitForURL(/\/pay[#?]/, { timeout: 20_000 }).then(() => true, () => false);
  if (!arrived) {
    check(`${ccy}: reaches the pay screen`, false, (await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 160));
    continue;
  }
  await page.getByText("Paying", { exact: false }).first().waitFor({ timeout: 30_000 });
  const text = await page.locator("body").innerText();
  const missing = expect.filter((e) => !text.includes(e));
  check(`${ccy}: pay screen names the payee`, missing.length === 0, missing.length ? `missing ${missing.join(", ")}` : expect.join(" · "));
  check(`${ccy}: the shop is not in the query string`, !new URL(page.url()).search.includes("pa="), new URL(page.url()).search);
}

await browser.close();
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exitCode = failed ? 1 : 0;
