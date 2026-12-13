// The film: countries in the opening, one payment told straight through,
// then three questions (who is on the other side, what if nobody accepts,
// what if the shop says no), the bank-alert proof illustrated, and one piece
// of music from the first frame to the last chord.
//
// Footage scenes are placed from each take's event log; the designed scenes
// (hook, identity, proof) take their numbers from the same takes, so the
// identifier, the order id and the standing on screen are the real ones.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import {
  P, take, has, r2, ev, PHONE, BROWSER, FONTS, CSS, Scene, sfx, tap, cursorTrack, push,
  phonePt, browserPt, fxLanes, write, phoneHtml, browserHtml,
} from "./film-lib.mjs";

const durations = {};
const B1 = take("s1-buyer");
const M1 = take("s1-merchant");
const find = (t, type, label) => t.events.find((e) => e.type === type && (label == null || e.label === label));
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");

// Real values the designed scenes show.
const ORDER = find(M1, "order")?.id?.slice(0, 8) ?? "order";
const AID = find(B1, "aid")?.text ?? null;
const STANDING = find(M1, "identity framed")?.standingText ?? null;
const STANDING_AFTER = find(M1, "standing after")?.standingText ?? null;

/** A designed (non-footage) scene file. */
function design(id, css, body, js, dur, audio = []) {
  writeFileSync(
    `${P}compositions/${id}.html`,
    `<template>
  <style>${FONTS}
#root{position:absolute;inset:0;background:#fafaf7;overflow:hidden;color:#0a0a0a;font-family:'Geist',sans-serif}
.who{position:absolute;font-family:'Geist Mono',monospace;font-size:28px;font-weight:500;letter-spacing:.08em;text-transform:uppercase;color:#57564f}
.big{position:absolute;font-family:'Instrument Serif',serif;line-height:1.04;letter-spacing:-.02em}
.big .w{display:inline-block}
.hi{background-image:linear-gradient(#c6ff00,#c6ff00);background-repeat:no-repeat;background-position:0 86%;background-size:calc(var(--hi,0) * 100%) 58%;padding:0 8px;margin:0 -8px}
.cap{position:absolute;font-size:38px;line-height:1.35;color:#57564f}
${css}
  </style>
  <div id="root" data-composition-id="${id}" data-width="1920" data-height="1080">
${body}
${fxLanes(audio).map((h) => "    " + h).join("\n")}
  </div>
  <script>
    const tl = gsap.timeline({ paused: true });
    ${js.join("\n    ")}
    window.__timelines["${id}"] = tl;
  </script>
</template>
`,
  );
  durations[id] = dur;
}
const fx = (list, id, name, t, vol) => {
  const SF = { click: ["click", 0.073, 0.366], pop: ["pop", 0.12, 0.72], whoosh: ["whoosh-short", 0.162, 0.575] }[name];
  list.push({ id: `${id}-fx${list.length + 1}`, file: SF[0], at: Math.max(0, t + 1 / 30 - SF[1]), dur: SF[2], vol });
};
const words = (text, hi) =>
  text.split(" ").map((w) => `<span class="w${hi && w.replace(/[.,?]/g, "") === hi ? " hi" : ""}">${w}</span>`).join(" ");
const wordsIn = (sel, at) =>
  `gsap.utils.toArray("${sel} .w").forEach((w,i)=>tl.fromTo(w,{opacity:0,filter:"blur(6px)"},{opacity:1,filter:"blur(0px)",duration:.14,ease:"power2.out"},${r2(at)}+i*.075));`;
const blurIn = (sel, at) => `tl.fromTo("${sel}",{opacity:0,filter:"blur(6px)"},{opacity:1,filter:"blur(0px)",duration:.2,ease:"power2.out"},${r2(at)});`;
const blurOut = (sel, at) => `tl.fromTo("${sel}",{opacity:1,filter:"blur(0px)"},{opacity:0,filter:"blur(8px)",duration:.18,ease:"power2.in",immediateRender:false},${r2(at)});`;
const hiIn = (sel, at) => `tl.fromTo("${sel} .hi",{"--hi":0},{"--hi":1,duration:.35,ease:"power3.out"},${r2(at)});`;

// ================================================================ hook
// The countries anyqr reads QR codes from (the app's own list: all ten are
// read), then India's card becomes the shop's QR and the phone rises.
{
  const COUNTRIES = [
    ["🇮🇳", "India", "UPI · ₹", true], ["🇧🇷", "Brazil", "PIX · R$", true],
    ["🇮🇩", "Indonesia", "QRIS · Rp", true], ["🇻🇳", "Vietnam", "VietQR · ₫", true],
    ["🇹🇭", "Thailand", "PromptPay · ฿", true], ["🇵🇭", "Philippines", "QRPh · ₱", true],
    ["🇵🇪", "Peru", "Yape · S/", true], ["🇨🇴", "Colombia", "Nequi · $", true],
    ["🇪🇨", "Ecuador", "DeUna · $", true], ["🇦🇷", "Argentina", "MercadoPago · $", true],
  ];
  const GX = [960, 1380], GY = 150, CW = 400, CH = 132, GAP = 150;
  const chips = COUNTRIES.map(([flag, name, rail, live], i) => {
    const x = GX[i % 2], y = GY + Math.floor(i / 2) * GAP;
    return `    <div class="chipc${live ? " live" : ""}" id="hook-c${i}" style="left:${x}px;top:${y}px"><span class="fl">${flag}</span><span class="nm">${name}</span><span class="tg">${live ? "live" : "soon"}</span><span class="rl">${rail}</span></div>`;
  });
  // The picker is its own take (s0), re-shot when the corridor list changes.
  const startT = ev(take("s0-buyer"), "hold", "countries top").t;
  const CARD = { L: 150, T: 150 };
  const js = [];
  const audio = [];
  // Frame 0 is the thumbnail: the title and the first two countries are already there.
  js.push(hiIn("#hook-title", 0.4));
  COUNTRIES.forEach((c, i) => {
    if (i < 2) return;
    js.push(`tl.fromTo("#hook-c${i}",{opacity:0,scale:.92},{opacity:1,scale:1,duration:.22,ease:"power3.out"},${r2(0.7 + (i - 2) * 0.09)});`);
  });
  fx(audio, "hook", "pop", 0.75, 0.5);
  js.push(blurIn("#hook-live", 0.7));
  // Everything but India leaves; India's card becomes the shop's QR.
  js.push(blurOut("#hook-title", 4.7), blurOut("#hook-live", 4.7));
  COUNTRIES.forEach((c, i) => {
    if (i === 0) return;
    js.push(`tl.fromTo("#hook-c${i}",{opacity:1},{opacity:0,duration:.2,ease:"power2.in",immediateRender:false},${r2(4.7 + i * 0.02)});`);
  });
  js.push(`tl.fromTo("#hook-c0",{opacity:1,scale:1},{opacity:0,scale:1.25,duration:.3,ease:"power2.in",immediateRender:false},4.95);`);
  js.push(`tl.fromTo("#hook-card",{x:${GX[0] + CW / 2 - (CARD.L + 280)},y:${GY + CH / 2 - (CARD.T + 390)},scale:.3,opacity:0},{x:0,y:0,scale:1,opacity:1,duration:.65,ease:"expo.out",immediateRender:false},5.0);`);
  fx(audio, "hook", "whoosh", 5.05, 0.5);
  js.push(`tl.fromTo("#hook-phone",{y:1000},{y:0,duration:.7,ease:"expo.out"},5.5);`);
  fx(audio, "hook", "whoosh", 5.55, 0.45);
  js.push(wordsIn("#hook-t2", 5.9));
  // Scan: the card carries into the phone.
  js.push(blurOut("#hook-t2", 9.0));
  js.push(`tl.fromTo("#hook-card",{x:0,y:0,scale:1,opacity:1,filter:"blur(0px)"},{x:1090,y:60,scale:.18,opacity:0,filter:"blur(6px)",duration:.55,ease:"power3.in",immediateRender:false},9.25);`);
  fx(audio, "hook", "whoosh", 9.3, 0.5);
  design(
    "hook",
    `#hook-title{left:150px;top:300px;width:780px;font-size:124px}
#hook-live{left:150px;top:590px;width:760px}
.chipc{position:absolute;width:${CW}px;height:${CH}px;background:#fff;border:1.5px solid #d9d7cf;border-radius:16px}
.chipc.live{border-color:#0a0a0a;box-shadow:0 10px 24px rgba(0,0,0,.10)}
.chipc .fl{position:absolute;left:20px;top:16px;font-size:44px;line-height:1}
.chipc .nm{position:absolute;left:84px;top:16px;font-size:36px;font-weight:600;letter-spacing:-.01em}
.chipc .rl{position:absolute;left:84px;top:72px;font-family:'Geist Mono',monospace;font-size:28px;color:#57564f}
.chipc .tg{position:absolute;right:18px;top:20px;font-family:'Geist Mono',monospace;font-size:28px;color:#a8a6a0}
.chipc.live .tg{color:#0a0a0a;background:#c6ff00;padding:0 10px;border-radius:6px}
#hook-card{position:absolute;left:${CARD.L}px;top:${CARD.T}px;width:560px;height:780px;background:#fff;border:1.5px solid #0a0a0a;border-radius:22px;box-shadow:0 30px 60px rgba(0,0,0,.16);display:flex;flex-direction:column;align-items:center;padding:52px 56px 0;opacity:0}
#hook-shop{font-size:46px;font-weight:600;letter-spacing:-.02em}
#hook-sub{font-family:'Geist Mono',monospace;font-size:30px;color:#57564f;margin-top:10px}
#hook-qr{width:420px;height:420px;margin-top:40px}
#hook-qr img{width:100%;height:100%;display:block}
#hook-amt{font-family:'Geist Mono',monospace;font-size:56px;font-weight:500;margin-top:36px}
#hook-t2{left:770px;top:420px;width:440px;font-size:80px}
#hook-phone{position:absolute;left:${PHONE.L}px;top:${PHONE.T}px;width:418px;height:872px;background:#0a0a0a;border-radius:52px;padding:14px;box-shadow:0 30px 60px rgba(0,0,0,.18)}
#hook-screen{width:390px;height:844px;border-radius:40px;overflow:hidden;background:#fafaf7;position:relative}
#hook-screen video{position:absolute;left:0;top:0;width:390px;height:844px;display:block}`,
    `    <div id="hook-title" class="big"><span class="w">Pay</span> <span class="w">any</span> <span class="w">local</span> <span class="w">QR</span><br /><span class="w">with</span> <span class="w hi">stablecoins</span></div>
    <div id="hook-live" class="cap">Reads the local QR in ten countries. Merchants are joining country by country, starting with India.</div>
${chips.join("\n")}
    <div id="hook-card" data-layout-allow-overflow>
      <div id="hook-shop">Demo Café</div>
      <div id="hook-sub">democafe@anyqr · UPI</div>
      <div id="hook-qr"><img src="assets/qr-democafe.svg" alt="" /></div>
      <div id="hook-amt">₹20.00</div>
    </div>
    <div id="hook-t2" class="big">${words("Any shop. Any local QR.")}</div>
    <div id="hook-phone" data-layout-allow-overflow><div id="hook-screen">
      <video id="hook-v" class="clip" src="assets/takes/s0-buyer.mp4" muted playsinline data-hf-media-start-basis="local" data-start="5.4" data-duration="4.6" data-media-start="${r2(startT + 0.2)}"></video>
    </div></div>`,
    js,
    10,
    audio,
  );
}

// ================================================================ buyer
// The pay screen, Pay, the one-time identity step, then the escrow locks.
{
  const sc = new Scene("buyer");
  const screen = [];
  const open = ev(B1, "open", /\/pay/).t;
  const clk = ev(B1, "click", "Pay ₹20.00");
  const step = ev(B1, "see", "identity step");
  const cont = ev(B1, "click", "Continue (identity)");
  const wait = ev(B1, "see", "waiting").t;
  const a = sc.seg(screen, "s1-buyer", open + 1.2, clk.t + 0.7, 0, 0.6);
  const b = sc.seg(screen, "s1-buyer", clk.t + 0.7, step.t + 0.3, a.end, Math.max(1, (step.t - clk.t) / 1.6));
  const c = sc.seg(screen, "s1-buyer", step.t + 0.3, cont.t + 0.6, b.end, Math.max(0.6, (cont.t - step.t) / 6.5));
  const d = sc.seg(screen, "s1-buyer", cont.t + 0.6, cont.t + 2.4, c.end);
  const e = sc.seg(screen, "s1-buyer", wait - 0.5, wait + 5.5, d.end);
  tap(sc, screen, a, clk);
  tap(sc, screen, c, cont);
  sc.who = "Buyer";
  sc.title("Scan the shop’s QR", { at: 0.1, out: a.map(clk.t) + 0.5, sub: "anyqr reads the amount and prices it in USDM at the best merchant quote." });
  // Each title stays with its own screen: the escrow line waits for the order screen.
  sc.title("First payment? Set up your identity", { at: b.end - 0.2, out: e.at - 0.1, hi: "identity", sub: "Once per wallet. It gives this wallet a history that merchants can see." });
  sc.title("Then it locks in escrow", { at: e.at, out: e.end, hi: "escrow", sub: "An Aiken contract on Cardano holds it. Not anyqr, not the merchant." });
  const [px, py] = phonePt(195, 330);
  push(sc, "buyer-cam", { at: 0.6, dur: 0.9, k: 1.32, px, py });
  push(sc, "buyer-cam", { at: a.map(clk.t) - 1.0, dur: 0.7, k: 1, px: 0, py: 0, fx: 0, fy: 0 });
  if (step.box) {
    const [sx, sy] = phonePt(195, step.box.y + 120);
    push(sc, "buyer-cam", { at: b.end + 0.3, dur: 0.9, k: 1.4, px: sx, py: sy, fx: 1449, fy: 540 });
    push(sc, "buyer-cam", { at: c.map(cont.t) + 0.5, dur: 0.7, k: 1, px: 0, py: 0, fx: 0, fy: 0 });
  }
  sfx(sc, "pop", e.at + 0.5, 0.55);
  sc.end = e.end;
  durations.buyer = write(sc, "buyer.html", `    <div class="cam" id="buyer-cam">\n${phoneHtml("buyer-phone", screen)}\n    </div>`);
}

// ================================================================ identity
// Its own chapter, after the first payment is done: the question, then one
// diagram that grows (wallet, identifier, chain, then what carries it).
// `hold` is extra time on the question card (see the music, below).
const IDENTITY = { card: 3.0, T0: 2.5, body: 12 }; // the diagram starts under the card as it lifts
function buildIdentity(hold) {
  const card = r2(IDENTITY.card + hold), T0 = r2(IDENTITY.T0 + hold);
  const js = [], audio = [];
  const aid = AID ?? "E" + "•".repeat(43);
  const caps = [
    [0.5, 4.1, "Your wallet derives it. Same wallet, same identity, on any device."],
    [4.1, 7.5, "It is anchored on Cardano as a CIP-0170 attestation."],
    [7.5, 12, "Orders, rate quotes and reputation stamps are each signed by one."],
  ].map(([at, out, text]) => [r2(at + T0), r2(out + T0), text]);
  // The chapter card, as in the other two chapters: it lifts away.
  js.push(`gsap.utils.toArray("#identity-ch .w").forEach((w,i)=>tl.fromTo(w,{opacity:0,filter:"blur(6px)"},{opacity:1,filter:"blur(0px)",duration:.14,ease:"power2.out"},0.1+i*.08));`);
  js.push(`tl.fromTo("#identity-ch .hi",{"--hi":0},{"--hi":1,duration:.35,ease:"power3.out"},0.7);`);
  js.push(`tl.fromTo("#identity-ch",{yPercent:0},{yPercent:-100,duration:.5,ease:"power3.inOut",immediateRender:false},${r2(card - 0.5)});`);
  fx(audio, "identity", "whoosh", card - 0.35, 0.5);
  js.push(wordsIn("#identity-title", T0 + 0.1), hiIn("#identity-title", T0 + 0.5));
  caps.forEach(([at, out], i) => {
    js.push(blurIn(`#identity-cap${i}`, at));
    if (i < caps.length - 1) js.push(blurOut(`#identity-cap${i}`, out - 0.2));
  });
  const node = (id, at) => js.push(`tl.fromTo("#${id}",{opacity:0,y:14},{opacity:1,y:0,duration:.3,ease:"power3.out"},${r2(at + T0)});`);
  const line = (id, at) => js.push(`tl.fromTo("#${id}",{scaleX:0},{scaleX:1,duration:.4,ease:"power2.inOut"},${r2(at + T0)});`, blurIn(`#${id}-l`, at + T0 + 0.15));
  node("identity-n1", 0.3);
  line("identity-a1", 1.2);
  node("identity-n2", 1.55);
  fx(audio, "identity", "pop", T0 + 1.6, 0.5);
  line("identity-a2", 4.2);
  node("identity-n3", 4.55);
  fx(audio, "identity", "pop", T0 + 4.6, 0.5);
  [0, 1, 2].forEach((i) => {
    js.push(`tl.fromTo("#identity-s${i}",{scaleY:0},{scaleY:1,duration:.25,ease:"power2.out"},${r2(T0 + 7.6 + i * 0.45)});`);
    node(`identity-u${i}`, 7.75 + i * 0.45);
    fx(audio, "identity", "pop", T0 + 7.8 + i * 0.45, 0.4);
  });
  design(
    "identity",
    `.chapter{position:absolute;inset:0;z-index:30;background:#fafaf7;display:flex;align-items:center;justify-content:center;text-align:center}
.chapter .big{position:relative;font-size:140px;max-width:1500px}
#identity-who{left:150px;top:110px}
#identity-title{left:150px;top:168px;width:1500px;font-size:112px}
.cap{left:150px;top:316px;width:1500px}
.node{position:absolute;background:#fff;border:1.5px solid #0a0a0a;border-radius:16px;padding:22px 26px;box-shadow:0 14px 30px rgba(0,0,0,.10)}
.node .eb{font-family:'Geist Mono',monospace;font-size:28px;font-weight:500;letter-spacing:.08em;text-transform:uppercase;color:#57564f;margin-bottom:14px}
.pill{display:inline-flex;align-items:center;gap:12px;border:1.5px solid #0a0a0a;border-radius:999px;padding:8px 20px;font-family:'Geist Mono',monospace;font-size:30px}
.pill i{width:14px;height:14px;border-radius:50%;background:#c6ff00;display:block}
.aid{font-family:'Geist Mono',monospace;font-size:30px;line-height:1.3;word-break:break-all}
.ok{font-size:34px;color:#1f7a3e;text-decoration:underline}
.mono{font-family:'Geist Mono',monospace;font-size:28px;color:#57564f;margin-top:8px}
.arrow{position:absolute;height:3px;background:#0a0a0a;transform-origin:left center}
.arrow::after{content:"";position:absolute;right:-2px;top:-8px;border-left:14px solid #0a0a0a;border-top:9.5px solid transparent;border-bottom:9.5px solid transparent}
.albl{position:absolute;font-family:'Geist Mono',monospace;font-size:28px;color:#57564f}
.stem{position:absolute;width:3px;background:#0a0a0a;transform-origin:center top}
.use{position:absolute;background:#fff;border:1.5px solid #0a0a0a;border-radius:12px;padding:14px 22px;font-size:32px;white-space:nowrap}
.use b{font-family:'Geist Mono',monospace;font-weight:500;margin-left:14px;color:#57564f}`,
    `    <div id="identity-ch" class="chapter clip" data-start="0" data-duration="${card}"><div class="big">${words("Who is on the other side?", "Who")}</div></div>
    <div id="identity-who" class="who">Identity</div>
    <div id="identity-title" class="big">${words("One identity per wallet", "identity")}</div>
${caps.map(([, , text], i) => `    <div id="identity-cap${i}" class="cap" style="opacity:0">${text}</div>`).join("\n")}
    <div id="identity-n1" class="node" style="left:150px;top:500px;width:400px;height:170px"><div class="eb">Wallet</div><span class="pill"><i></i>addr_…as8fe</span></div>
    <div id="identity-a1" class="arrow" style="left:566px;top:585px;width:128px"></div>
    <div id="identity-a1-l" class="albl" style="left:572px;top:538px">derives</div>
    <div id="identity-n2" class="node" style="left:712px;top:500px;width:560px;height:170px"><div class="eb">KERI identifier</div><div class="aid">${esc(aid)}</div></div>
    <div id="identity-a2" class="arrow" style="left:1288px;top:585px;width:128px"></div>
    <div id="identity-a2-l" class="albl" style="left:1290px;top:538px">anchors</div>
    <div id="identity-n3" class="node" style="left:1434px;top:500px;width:336px;height:170px"><div class="eb">On Cardano</div><div class="ok">Anchored on chain ✓</div></div>
    <div id="identity-s0" class="stem" style="left:800px;top:670px;height:110px"></div>
    <div id="identity-s1" class="stem" style="left:990px;top:670px;height:190px"></div>
    <div id="identity-s2" class="stem" style="left:1180px;top:670px;height:110px"></div>
    <div id="identity-u0" class="use" style="left:520px;top:780px">Order<b>#${esc(ORDER)}</b></div>
    <div id="identity-u1" class="use" style="left:760px;top:860px">Rate quote<b>merchants · 2.00%</b></div>
    <div id="identity-u2" class="use" style="left:1110px;top:780px">Reputation stamp<b>per settled trade</b></div>`,
    js,
    r2(T0 + IDENTITY.body),
    audio,
  );
}

// ================================================================ merchant
// Straight from the lock: the order reaches a desk, the merchant accepts,
// the shop's code travels to them, and they pay the shop.
{
  const sc = new Scene("merchant");
  const view = [], screen = [];
  const arrive = ev(M1, "hold", "order arrives").t;
  const acc = ev(M1, "click", "Accept");
  const accepted = find(M1, "accepted")?.t ?? acc.t + 2;
  const qr = ev(M1, "hold", "shop QR").t;
  const paid = ev(M1, "click", /I've paid/);
  const accB = ev(B1, "hold", "merchant accepted").t;
  const send = ev(B1, "click", "Send it securely");
  const bp = (x, y) => browserPt(x, y);

  sc.who = "Merchant";
  sc.js.push(`tl.fromTo("#merchant-br",{x:900,opacity:0},{x:0,opacity:1,duration:.8,ease:"expo.out"},0.1);`);
  sfx(sc, "whoosh", 0.2, 0.5);
  // The order lands; Accept. The chip carries the locked payment in from
  // where the buyer's phone stood in the scene before.
  const t = 0.1;
  const LEAD = 2.6; // the board, empty until the chip lands (the row shows 1.1 s before `arrive`)
  const m1 = sc.seg(view, "s1-merchant", arrive - LEAD, acc.t + 1.4, t);
  const chipAt = t + 0.3;
  const CHIP = { x: 1130, y: 500 };
  sc.html.push(`<div id="merchant-chip" class="chip clip" data-start="${r2(chipAt)}" data-duration="2.2">#${ORDER} · ₹20.00<b>in escrow</b></div>`);
  sc.js.push(`tl.fromTo("#merchant-chip",{x:${CHIP.x},y:${CHIP.y},scale:.7,opacity:0},{x:${CHIP.x},y:${CHIP.y},scale:1,opacity:1,duration:.25,ease:"power3.out",immediateRender:false},${r2(chipAt + 0.05)});`);
  sc.js.push(`tl.fromTo("#merchant-chip",{x:${CHIP.x},y:${CHIP.y},scale:1},{x:${r2(BROWSER.L + 0.8 * 300)},y:${r2(BROWSER.T + 0.8 * 330)},scale:.8,duration:.7,ease:"power3.inOut",immediateRender:false},${r2(chipAt + 0.45)});`);
  sc.js.push(`tl.fromTo("#merchant-chip",{opacity:1},{opacity:0,duration:.2,immediateRender:false},${r2(chipAt + 1.85)});`);
  sfx(sc, "pop", chipAt + 0.12, 0.7);
  const clicks = [];
  const p1at = m1.end + 1.4;
  const m2 = sc.seg(view, "s1-merchant", accepted - 0.4, accepted - 0.4 + (p1at - m1.end) + 0.2, m1.end);
  const p1 = sc.seg(screen, "s1-buyer", accB - 0.5, send.t + 1.8, p1at);
  tap(sc, screen, p1, send);
  const m3 = sc.seg(view, "s1-merchant", qr - 1.2, paid.t + 2.2, Math.max(m2.end, p1.end + 0.3));
  if (m3.at > m2.end) sc.seg(view, "s1-merchant", accepted + (m2.end - m2.at) - 0.4, accepted + (m3.at - m2.at) - 0.4, m2.end);
  clicks.push({ t: m1.map(acc.t + 0.05), e: acc }, { t: m3.map(paid.t + 0.05), e: paid });
  cursorTrack(sc, view, clicks);
  sfx(sc, "whoosh", p1.at - 0.2, 0.45);
  sfx(sc, "whoosh", p1.end - 0.3, 0.4);
  sc.js.push(`tl.set("#merchant-phone",{x:-1800,scale:.82,transformOrigin:"0 0"},0);`);
  sc.js.push(`tl.fromTo("#merchant-phone",{x:-1800},{x:-1080,duration:.6,ease:"expo.out",immediateRender:false},${r2(p1.at - 0.35)});`);
  sc.js.push(`tl.fromTo("#merchant-phone",{x:-1080},{x:-1800,duration:.45,ease:"power3.in",immediateRender:false},${r2(p1.end - 0.5)});`);
  {
    const [px, py] = bp(acc.box.x + acc.box.w / 2, acc.box.y + acc.box.h / 2);
    push(sc, "merchant-cam", { at: m1.at + LEAD - 0.3, dur: 1.0, k: 1.8, px: px - 260, py, fx: 1180, fy: 560 });
    push(sc, "merchant-cam", { at: m2.at + 0.4, dur: 0.7, k: 1, px: 0, py: 0, fx: 0, fy: 0 });
  }
  {
    const [px, py] = bp(paid.box.x + paid.box.w / 2, paid.box.y + paid.box.h / 2);
    push(sc, "merchant-cam", { at: m3.at + 0.2, dur: 1.0, k: 1.7, px: px - 120, py: py - 60, fx: 1200, fy: 560 });
  }
  sc.title("A local merchant accepts", { at: m1.at + 0.8, out: m2.end - 0.1, sub: "Every desk on the UPI · INR corridor sees it. The first to accept takes it.", hi: "accepts", w: 470, size: 76, y: 290 });
  sc.title("The QR goes only to them", { at: m3.at, out: m3.map(paid.t) - 0.2, w: 470, size: 76, y: 290, sub: "Encrypted to the merchant’s key." });
  sc.title("They pay the shop in rupees", { at: m3.map(paid.t) - 0.1, out: m3.end + 0.4, w: 470, size: 76, y: 290, hi: "rupees" });
  sc.end = m3.end + 0.4;
  durations.merchant = write(
    sc,
    "merchant.html",
    `    <div class="cam" id="merchant-cam">\n${browserHtml("merchant-br", "anyqr-preprod.vercel.app/merchant", view)}\n    </div>\n${phoneHtml("merchant-phone", screen)}`,
    640,
  );
}

// ================================================================ settle
// The buyer confirms; the escrow pays the merchant; the buyer's identity card.
{
  const sc = new Scene("settle");
  const screen = [], view = [];
  const land = ev(B1, "hold", "did it land").t;
  const yes = ev(B1, "click", "Yes, received");
  const home = ev(B1, "see", "home again").t;
  const paidHold = ev(B1, "hold", "paid").t;
  const aidBox = find(B1, "aid")?.box;
  const p1 = sc.seg(screen, "s1-buyer", land - 0.3, yes.t + 0.8, 0, 0.6);
  const p2a = sc.seg(screen, "s1-buyer", yes.t + 0.8, yes.t + 2.6, p1.end);
  const p2 = sc.seg(screen, "s1-buyer", paidHold + 1.6, paidHold + 8.0, p2a.end);
  tap(sc, screen, p1, yes);
  const deskFrom = ev(M1, "hold", "settled on the desk").t - 0.2;
  const m = sc.seg(view, "s1-merchant", deskFrom, deskFrom + 9, p2.end + 0.1, 1.5);
  sc.who = "Buyer";
  sc.title("Did the shop get it?", { at: 0.1, out: p1.map(yes.t) - 0.3, sub: "The buyer is standing at the counter, so they can just ask." });
  sc.title("Yes. The escrow pays out", { at: p1.map(yes.t) - 0.2, out: p2.at + 0.2, hi: "pays", sub: "Straight to the merchant, in USDM." });
  sc.title("The trade is on their record", { at: p2.at + 0.3, out: p2.end - 0.5, hi: "record", sub: "The buyer’s identity signs a reputation stamp for the merchant." });
  if (aidBox) {
    const [px, py] = phonePt(195, aidBox.y - 20);
    push(sc, "settle-cam", { at: p2.at + 0.9, dur: 0.9, k: 1.45, px, py, fx: 1449, fy: 500 });
    push(sc, "settle-cam", { at: p2.end - 1.3, dur: 0.6, k: 1, px: 0, py: 0, fx: 0, fy: 0 });
  }
  sc.who = "Merchant";
  sc.title("Merchant paid", { at: m.at + 0.3, out: m.end, w: 470, size: 76, y: 290, hi: "paid", sub: "Their balance and earnings update on the desk." });
  sc.js.push(`tl.fromTo("#settle-phone",{y:0},{y:1200,duration:.5,ease:"power3.in",immediateRender:false},${r2(p2.end - 0.65)});`);
  sfx(sc, "whoosh", p2.end - 0.4, 0.5);
  sfx(sc, "pop", p1.map(yes.t) + 0.3, 0.6);
  sc.js.push(`tl.fromTo("#settle-br",{x:900,opacity:0},{x:0,opacity:1,duration:.8,ease:"expo.out",immediateRender:false},${r2(m.at - 0.2)});`);
  const [bx, by] = browserPt(560, 150);
  push(sc, "settle-cam", { at: m.at + 0.8, dur: 1.0, k: 1.9, px: bx, py: by, fx: 1150, fy: 420 });
  sc.end = m.end;
  durations.settle = write(
    sc,
    "settle.html",
    `    <div class="cam" id="settle-cam">\n${browserHtml("settle-br", "anyqr-preprod.vercel.app/merchant", view)}\n${phoneHtml("settle-phone", screen)}\n    </div>`,
    640,
  );
}

// ================================================================ trust
// The second half of "who is on the other side": the merchant's standing,
// their identity on chain, and the quote that identity signs.
{
  const sc = new Scene("trust");
  const view = [];
  const framed = find(M1, "identity framed");
  const standT = ev(M1, "hold", "standing").t;
  const setup = ev(M1, "click", "Set up my identity");
  const anchored = ev(M1, "see", "identity anchored");
  const pub = find(M1, "click", "Publish quote");
  const published = find(M1, "hold", "quote published");
  const liveT = ev(M1, "hold", "rate live").t;
  const bp = (x, y) => browserPt(x, y);

  sc.who = "Merchant";
  sc.js.push(`tl.fromTo("#trust-br",{x:900,opacity:0},{x:0,opacity:1,duration:.8,ease:"expo.out"},0.1);`);
  sfx(sc, "whoosh", 0.2, 0.5);
  // Standing, then identity.
  const s1 = sc.seg(view, "s1-merchant", standT - 0.2, standT + 4.3, 0.1);
  const s2 = sc.seg(view, "s1-merchant", setup.t - 2.4, setup.t + 1.2, s1.end);
  const s3 = sc.seg(view, "s1-merchant", anchored.t - 0.4, anchored.t + 3.6, s2.end);
  if (framed?.standing) {
    const [px, py] = bp(framed.standing.x + 330, framed.standing.y + 50);
    push(sc, "trust-cam", { at: 0.9, dur: 1.0, k: 2.0, px, py, fx: 1240, fy: 430 });
  }
  if (framed?.identity) {
    const [px, py] = bp(framed.identity.x + 330, framed.identity.y + 95);
    push(sc, "trust-cam", { at: s2.at - 0.1, dur: 0.9, k: 2.0, px, py, fx: 1240, fy: 480 });
  }
  sc.title("Merchants build a standing", { at: 0.3, out: s1.end - 0.1, w: 470, size: 76, y: 290, hi: "standing", sub: "Computed from counterparties’ signed stamps. Anyone can recompute it." });
  sc.title("Their identity is on chain too", { at: s2.at, out: s3.end, w: 470, size: 76, y: 290, hi: "identity", sub: "Name, corridors and encryption key, as a CIP-0170 attestation." });
  let t = s3.end;
  const clicks = [{ t: s2.map(setup.t + 0.05), e: setup }];
  // Today's quote, signed by the same identity.
  if (pub && published) {
    const q1 = sc.seg(view, "s1-merchant", pub.t - 2.2, pub.t + 1.4, t);
    const q2 = sc.seg(view, "s1-merchant", liveT - 0.2, liveT + 3.3, q1.end);
    clicks.push({ t: q1.map(pub.t + 0.05), e: pub });
    const rf = find(M1, "rate framed")?.box ?? pub.box;
    const [px, py] = bp(rf.x + 330, rf.y + 110);
    push(sc, "trust-cam", { at: q1.at - 0.1, dur: 0.9, k: 1.9, px, py, fx: 1240, fy: 480 });
    sc.title("They sign a rate quote", { at: q1.at, out: q2.end, w: 470, size: 76, y: 290, hi: "quote", sub: "2.00% over the market rate, valid for a day. Buyers get the best one." });
    sfx(sc, "pop", q2.at + 0.4, 0.55);
    t = q2.end;
  }
  cursorTrack(sc, view, clicks);
  sc.end = t;
  durations.trust = write(
    sc,
    "trust.html",
    `    <div class="cam" id="trust-cam">\n${browserHtml("trust-br", "anyqr-preprod.vercel.app/merchant", view)}\n    </div>`,
    640,
  );
}

// ================================================================ reclaim
if (has("s2-buyer")) {
  const B2 = take("s2-buyer");
  const sc = new Scene("reclaim");
  const screen = [];
  const clk = ev(B2, "click", "Pay ₹20.00");
  const wait = ev(B2, "see", "waiting").t;
  const exp = ev(B2, "see", "expired").t;
  const rc = ev(B2, "click", "Reclaim");
  const done = ev(B2, "see", "reclaimed").t;
  sc.chapter("What if nobody accepts?", { at: 0, out: 2.8, hi: "nobody" });
  const a = sc.seg(screen, "s2-buyer", clk.t - 1.0, wait + 3, 2.4, 1.5);
  tap(sc, screen, a, clk);
  const b = sc.seg(screen, "s2-buyer", exp - 0.3, rc.t + 0.6, a.end);
  tap(sc, screen, b, rc);
  const c = sc.seg(screen, "s2-buyer", rc.t + 0.6, done + 3.5, b.end, 2.5);
  sc.who = "Buyer";
  sc.title("Your money waits in escrow", { at: 2.8, out: a.end - 0.1, hi: "escrow", sub: "Merchants have 10 minutes to accept." });
  sc.title("10 minutes later", { at: a.end, out: b.map(rc.t) - 0.4, enter: "grey", sub: "Nobody took it." });
  sfx(sc, "whoosh", 2.45, 0.5);
  sfx(sc, "pop", b.map(rc.t) + 0.2, 0.6);
  sc.title("Take it back", { at: b.map(rc.t) - 0.3, out: c.end, hi: "back", sub: "One tap. The contract returns it to your wallet." });
  sc.end = c.end;
  durations.reclaim = write(sc, "reclaim.html", `    <div class="cam" id="reclaim-cam">\n${phoneHtml("reclaim-phone", screen)}\n    </div>`);
}

// ================================================================ dispute
// The shop says no; the desk asks for proof; how a bank-alert proof works
// (illustrated: no live proof on this order); the Telegram route; resolvers.
if (has("s3-merchant") && has("s3-resolvers") && has("s3-buyer")) {
  const B3 = take("s3-buyer"), M3 = take("s3-merchant"), R3 = take("s3-resolvers");
  const sc = new Scene("dispute");
  const screen = [], view = [], rview = [];
  const land = ev(B3, "hold", "did it land").t;
  const no = ev(B3, "click", /never got the money/);
  const freeze = ev(B3, "click", /Tap again/);
  const disputed = ev(B3, "see", "disputed").t;
  const settledB = ev(B3, "see", "settled").t;
  const framed = ev(M3, "prove framed");
  const proveHold = ev(M3, "hold", "prove card").t;
  const rStart = ev(R3, "hold", "resolver 1").t;
  const payM = ev(R3, "click", "Pay the merchant");
  const co = ev(R3, "click", /co-signer/);
  const propose = ev(R3, "click", "Sign and propose");
  const proposed = ev(R3, "see", "proposed").t;
  const r2c = ev(R3, "hold", "waiting on you").t;
  const cosign = ev(R3, "click", "Co-sign this ruling");
  const ruled = ev(R3, "see", "ruled").t;

  sc.chapter("What if the shop says it never got the money?", { at: 0, out: 3.6, hi: "never" });
  sfx(sc, "whoosh", 3.25, 0.5);
  const b1 = sc.seg(screen, "s3-buyer", land - 0.2, freeze.t + 1.6, 3.2, 0.85);
  tap(sc, screen, b1, no);
  tap(sc, screen, b1, freeze);
  const b2 = sc.seg(screen, "s3-buyer", disputed - 0.6, disputed + 3.4, b1.end);
  sc.who = "Buyer";
  sc.title("The buyer says no", { at: 3.6, out: b1.map(freeze.t) + 0.4, sub: "Asked at the counter, the shop says the money never came." });
  sc.title("The escrow freezes", { at: b1.map(freeze.t) + 0.5, out: b2.end - 0.4, hi: "freezes", sub: "Neither side can move it now. The resolvers decide who gets it." });
  sfx(sc, "pop", b2.map(disputed), 0.6);

  // Merchant: the desk asks for proof.
  const m1 = sc.seg(view, "s3-merchant", proveHold - 0.4, proveHold + 4.4, b2.end);
  sc.js.push(`tl.fromTo("#dispute-phone",{y:0},{y:1200,duration:.5,ease:"power3.in",immediateRender:false},${r2(b2.end - 0.6)});`);
  sc.js.push(`tl.fromTo("#dispute-br",{x:900,opacity:0},{x:0,opacity:1,duration:.8,ease:"expo.out",immediateRender:false},${r2(m1.at - 0.3)});`);
  sfx(sc, "whoosh", m1.at - 0.15, 0.45);
  {
    const [px, py] = browserPt(framed.box.x + 300, framed.box.y + 70);
    push(sc, "dispute-cam", { at: m1.at + 0.7, dur: 1.0, k: 1.75, px, py, fx: 1240, fy: 500 });
  }
  sc.who = "Merchant";
  sc.title("The merchant shows proof", { at: m1.at, out: m1.end, w: 470, size: 76, y: 290, hi: "proof", sub: "The bank’s own UPI alert for this payment." });

  // How the bank-alert proof works. An illustration: a sample alert in the
  // bank's real wording, not this order's.
  const pf = m1.end, PF = 10.5;
  const REF = "633815204471";
  const marks = [["Rs.15.00", "Amount", "₹15.00"], ["cornerstore@anyqr", "Shop", "cornerstore@anyqr"], ["03-12-26", "Date", "03-12-26"], [REF, "UPI reference", "not used before"]];
  const body = `Dear Customer, Greetings from HDFC Bank! <mark id="dispute-mk0">Rs.15.00</mark> is debited from your account ending 1234 towards VPA <mark id="dispute-mk1">cornerstore@anyqr</mark> (Corner Store) on <mark id="dispute-mk2">03-12-26</mark>. UPI transaction reference no.: <mark id="dispute-mk3">${REF}</mark>.`;
  sc.html.push(
    `<div id="dispute-proof" class="proof clip" data-start="${r2(pf)}" data-duration="${PF}" data-layout-allow-overlap>
      <div class="who" style="left:150px;top:96px">Illustration · sample alert</div>
      <div id="dispute-pt" class="title" style="left:150px;top:150px;width:1500px;font-size:104px">${words("Proved from the bank’s own email", "bank’s")}</div>
      <div id="dispute-ps" class="sub" style="left:150px;top:290px;width:1500px;font-size:38px">Reclaim reads four facts from the alert in Gmail. Nothing else in the inbox is shared.</div>
      <div id="dispute-mail" class="mail"><div class="from">From&nbsp; alerts@hdfcbank.bank.in</div><div class="body">${body}</div></div>
${marks.map(([, label, value], i) => `      <div id="dispute-f${i}" class="fact" style="top:${470 + i * 98}px"><span>${label}</span><b>${value}</b><i>✓</i></div>`).join("\n")}
      <div id="dispute-pok" class="pok">✓ Proof recorded. Your payment matches this order.</div>
    </div>`,
  );
  sc.js.push(`tl.fromTo("#dispute-proof",{yPercent:100},{yPercent:0,duration:.5,ease:"power3.out",immediateRender:false},${r2(pf)});`);
  sc.js.push(`gsap.utils.toArray("#dispute-pt .w").forEach((w,i)=>tl.fromTo(w,{opacity:0,filter:"blur(6px)"},{opacity:1,filter:"blur(0px)",duration:.14,ease:"power2.out"},${r2(pf + 0.45)}+i*.075));`);
  sc.js.push(`tl.fromTo("#dispute-pt .hi",{"--hi":0},{"--hi":1,duration:.35,ease:"power3.out"},${r2(pf + 1.0)});`);
  sc.js.push(`tl.fromTo("#dispute-ps",{opacity:0,filter:"blur(6px)"},{opacity:1,filter:"blur(0px)",duration:.2,ease:"power2.out"},${r2(pf + 0.9)});`);
  sc.js.push(`tl.fromTo("#dispute-mail",{opacity:0,y:20},{opacity:1,y:0,duration:.35,ease:"power3.out"},${r2(pf + 0.7)});`);
  marks.forEach((m, i) => {
    const at = pf + 2.2 + i * 0.95;
    sc.js.push(`tl.fromTo("#dispute-mk${i}",{"--mk":0},{"--mk":1,duration:.3,ease:"power2.out"},${r2(at)});`);
    sc.js.push(`tl.fromTo("#dispute-f${i}",{opacity:0,x:-24},{opacity:1,x:0,duration:.3,ease:"power3.out"},${r2(at + 0.15)});`);
    sfx(sc, "pop", at + 0.2, 0.45);
  });
  sc.js.push(`tl.fromTo("#dispute-pok",{opacity:0,filter:"blur(6px)"},{opacity:1,filter:"blur(0px)",duration:.25,ease:"power2.out"},${r2(pf + 6.3)});`);
  sc.js.push(`tl.fromTo("#dispute-proof",{yPercent:0},{yPercent:-100,duration:.5,ease:"power3.inOut",immediateRender:false},${r2(pf + PF - 0.5)});`);
  sfx(sc, "whoosh", pf + 0.05, 0.5);

  // Telegram: the other way to prove it, and this order's.
  const tg = pf + PF - 0.5;
  sc.chapter("No bank alert? Prove it in our Telegram support chat", { at: tg, out: tg + 5.0, hi: "Telegram" });
  sc.html.push(`<div id="dispute-tgsub" class="sub clip" data-hold data-start="${r2(tg + 1.0)}" data-duration="3.5" style="z-index:31;left:0;width:1920px;top:770px;text-align:center;font-size:40px">Show the resolvers you really paid, and they release the payment.</div>`);
  sc.js.push(`tl.fromTo("#dispute-tgsub",{opacity:0,filter:"blur(6px)"},{opacity:1,filter:"blur(0px)",duration:.2,ease:"power2.out"},${r2(tg + 1.0)});`);
  sc.js.push(`tl.fromTo("#dispute-tgsub",{opacity:1},{opacity:0,duration:.15,ease:"power2.in",immediateRender:false},${r2(tg + 4.35)});`);
  sfx(sc, "whoosh", tg + 4.65, 0.5);
  sc.js.push(`tl.fromTo("#dispute-br",{x:0,opacity:1},{x:0,opacity:0,duration:.1,immediateRender:false},${r2(pf + 0.6)});`);
  push(sc, "dispute-cam", { at: pf + 0.8, dur: 0.05, k: 1, px: 0, py: 0, fx: 0, fy: 0 });

  // Resolvers.
  const r1 = sc.seg(rview, "s3-resolvers", rStart - 0.3, propose.t + 0.6, tg + 4.7);
  const r1b = sc.seg(rview, "s3-resolvers", proposed - 0.5, proposed + 3.0, r1.end);
  const r2s = sc.seg(rview, "s3-resolvers", r2c - 0.4, cosign.t + 1.2, r1b.end);
  const r3 = sc.seg(rview, "s3-resolvers", ruled - 0.5, Math.min(R3.end - 0.2, ruled + 4.2), r2s.end);
  cursorTrack(sc, rview, [
    { t: r1.map(payM.t + 0.05), e: payM },
    { t: r1.map(co.t + 0.05), e: co },
    { t: r1.map(propose.t + 0.05), e: propose },
    { t: r2s.map(cosign.t + 0.05), e: cosign },
  ]);
  sc.js.push(`tl.fromTo("#dispute-rb",{x:900,opacity:0},{x:0,opacity:1,duration:.8,ease:"expo.out",immediateRender:false},${r2(r1.at - 0.1)});`);
  {
    const [px, py] = browserPt(payM.box.x - 180, payM.box.y - 40);
    push(sc, "dispute-cam", { at: r1.at + 0.9, dur: 1.0, k: 2.25, px, py, fx: 690, fy: 560 });
  }
  sfx(sc, "pop", r1b.map(proposed), 0.6);
  sfx(sc, "pop", r3.map(ruled), 0.75);
  sc.who = "Resolver 1";
  sc.title("Two of three resolvers must agree", { at: r1.at, out: r1b.end - 0.1, w: 470, size: 76, y: 290, hi: "agree", sub: "Resolver 1 proposes: pay the merchant." });
  sc.who = "Resolver 2";
  sc.title("Resolver 2 co-signs", { at: r2s.at, out: r3.map(ruled) - 0.1, w: 470, size: 76, y: 290, hi: "co-signs", sub: "Only then can the escrow move." });
  sc.who = "Resolvers";
  sc.title("Released to the merchant", { at: r3.map(ruled), out: r3.end + 0.2, w: 470, size: 76, y: 290, hi: "Released", sub: "Only to the buyer or the merchant, in full." });

  const bEnd = sc.seg(screen, "s3-buyer", settledB - 0.3, settledB + 3.3, r3.end + 0.7);
  sc.js.push(`tl.fromTo("#dispute-rb",{x:0,opacity:1},{x:-1900,opacity:1,duration:.55,ease:"power3.in",immediateRender:false},${r2(r3.end + 0.1)});`);
  push(sc, "dispute-cam", { at: r3.end + 0.1, dur: 0.55, k: 1, px: 0, py: 0, fx: 0, fy: 0, ease: "power2.in" });
  sc.js.push(`tl.fromTo("#dispute-phone",{y:1200},{y:0,duration:.7,ease:"expo.out",immediateRender:false},${r2(bEnd.at - 0.3)});`);
  sfx(sc, "whoosh", bEnd.at - 0.2, 0.45);
  sc.who = "Buyer";
  sc.title("Dispute settled", { at: bEnd.at, out: bEnd.end, hi: "settled", sub: "Every step is on chain, for anyone to check." });
  sc.end = bEnd.end;
  durations.dispute = write(
    sc,
    "dispute.html",
    `    <div class="cam" id="dispute-cam">\n${browserHtml("dispute-br", "anyqr-preprod.vercel.app/merchant", view)}\n${browserHtml("dispute-rb", "anyqr-preprod.vercel.app/admin", rview)}\n${phoneHtml("dispute-phone", screen)}\n    </div>`,
    640,
  );
  // The proof card's own styles, appended to the scene's stylesheet.
  const f = `${P}compositions/dispute.html`;
  writeFileSync(
    f,
    readFileSync(f, "utf8").replace(
      "  </style>",
      `.proof{position:absolute;inset:0;z-index:29;background:#fafaf7}
.proof .title,.proof .sub,.proof .who{position:absolute}
.mail{position:absolute;left:150px;top:450px;width:930px;background:#fff;border:1.5px solid #0a0a0a;border-radius:16px;padding:30px 34px;box-shadow:0 20px 44px rgba(0,0,0,.12)}
.mail .from{font-family:'Geist Mono',monospace;font-size:28px;color:#57564f;border-bottom:1.5px solid #d9d7cf;padding-bottom:18px;margin-bottom:20px}
.mail .body{font-size:40px;line-height:1.5}
.mail mark{background:linear-gradient(#c6ff00,#c6ff00) no-repeat 0 50%/calc(var(--mk,0)*100%) 100%;color:inherit;padding:0 4px;margin:0 -4px}
.fact{position:absolute;left:1150px;width:620px;display:flex;align-items:baseline;gap:18px;font-size:36px;border-bottom:1.5px solid #d9d7cf;padding-bottom:14px}
.fact span{width:240px;color:#57564f}
.fact b{font-family:'Geist Mono',monospace;font-weight:500;font-size:30px;flex:1}
.fact i{font-style:normal;color:#1f7a3e;font-size:36px}
.pok{position:absolute;left:1150px;top:880px;width:640px;font-size:36px;color:#1f7a3e;font-weight:500}
  </style>`,
    ),
  );
}

// ================================================================ root + music
// One piece of music, start to finish (recorder/music.py cuts it from the
// catalog track): it starts on the groove at frame 0 and its own last chord
// lands on the end card's mark. The identity chapter's question card holds
// for the fraction of a bar that makes those two meet.
const MUSIC = { file: "main.wav", hit: 190, len: 195, vol: 0.55 };
const OUTRO = { dur: 9, mark: 4.5 };
const before = ["hook", "buyer", "merchant", "settle", "trust", "reclaim", "dispute"].reduce((s, k) => s + (durations[k] ?? 0), 0);
const hold = r2(MUSIC.hit - OUTRO.mark - before - IDENTITY.T0 - IDENTITY.body);
// Outside this range the cut no longer fits the music: the card keeps its
// own length and the music fades under the end card instead.
const fits = hold >= 0 && hold <= 2.5;
if (!fits) console.warn(`music: the last chord cannot land on the mark (the question card would hold ${hold}s longer); re-cut it in music.py`);
buildIdentity(fits ? hold : 0);

const order = [["hook"], ["buyer"], ["merchant"], ["settle"], ["identity"], ["trust"], ["reclaim"], ["dispute"], ["outro", OUTRO.dur]];
let at = 0;
const hosts = [];
const starts = {};
for (const [id, fixed] of order) {
  const d = fixed ?? durations[id];
  if (!d) continue;
  starts[id] = at;
  hosts.push(`      <div id="${id}" data-composition-id="${id}" data-composition-src="compositions/${id}.html"
        data-start="${r2(at)}" data-duration="${r2(d)}" data-track-index="0" data-track-kind="graphics" data-width="1920" data-height="1080"></div>`);
  at += d;
}
const total = at;

// The one music clip. When the chord lands on the mark it rings out by
// itself; otherwise it fades under the end card.
hosts.push(
  `      <audio id="bed" class="clip" src="assets/bgm/${MUSIC.file}" data-start="0" data-duration="${r2(Math.min(total, MUSIC.len))}" data-media-start="0" data-volume="${MUSIC.vol}" data-fade-in="0.1"${fits ? "" : ' data-fade-out="2"'} data-track-index="6"></audio>`,
);
const root = readFileSync(`${P}index.html`, "utf8").replace(
  /(<div id="root"[^>]*data-duration=")[^"]*("[^>]*>)[\s\S]*?(\n    <\/div>\n    <script>)/,
  `$1${r2(total)}$2\n${hosts.join("\n")}$3`,
);
writeFileSync(`${P}index.html`, root);
writeFileSync(`${P}assets/takes/durations.json`, JSON.stringify(durations, null, 1));
console.log(durations, "total", r2(total), "| aid", AID, "| order", ORDER, "| standing", STANDING, "→", STANDING_AFTER);
console.log("starts", Object.fromEntries(Object.entries(starts).map(([k, v]) => [k, r2(v)])), "| question card holds", fits ? hold : 0, "s longer", "| last chord at", MUSIC.hit, "mark at", r2(starts.outro + OUTRO.mark));
