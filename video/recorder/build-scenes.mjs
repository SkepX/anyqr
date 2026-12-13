// Writes the film's footage scenes from the recorded takes.
//
// Every cut, cursor move, tap and push-in is placed from the take's own
// event log (encode.mjs), so a re-recorded take only needs a rebuild. The
// output is plain HyperFrames HTML: timed elements written out, one paused
// timeline per scene.
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const P = new URL("../anyqr-demo/", import.meta.url).pathname;
const take = (k) => {
  const j = JSON.parse(readFileSync(`${P}assets/takes/${k}.events.json`, "utf8"));
  // Takes encoded before t0 was stored: assume they started together.
  return Array.isArray(j) ? { t0: 0, end: Math.max(...j.map((e) => e.t)) + 1, events: j } : j;
};
const has = (k) => existsSync(`${P}assets/takes/${k}.events.json`);
const r2 = (n) => Math.round(n * 1000) / 1000;

/** The nth event of a type whose label (or path) matches. */
function ev(t, type, label, nth = 0) {
  const hits = t.events.filter(
    (e) => e.type === type && (label == null || e.label === label || (label instanceof RegExp && label.test(e.label ?? e.path ?? ""))),
  );
  if (!hits[nth]) throw new Error(`no ${type} ${label} in take`);
  return hits[nth];
}

// ---------------------------------------------------------------- layout
const PHONE = { L: 1240, T: 104 }; // 418 x 872, screen at +14,+14
const BROWSER = { L: 660, T: 150, S: 0.8 }; // 1440 x 952 at 0.8 → 1152 x 762
const COL = { L: 150, W: 940 }; // the title column

const FONTS = `
@font-face{font-family:'Geist';font-style:normal;font-weight:100 900;font-display:block;src:url('assets/fonts/Geist-normal-latin.woff2') format('woff2');unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD;}
@font-face{font-family:'Geist';font-style:normal;font-weight:100 900;font-display:block;src:url('assets/fonts/Geist-normal-latinext.woff2') format('woff2');unicode-range:U+0100-02BA,U+20A0-20AB,U+20AD-20C4;}
@font-face{font-family:'Geist Mono';font-style:normal;font-weight:100 900;font-display:block;src:url('assets/fonts/GeistMono-normal-latin.woff2') format('woff2');unicode-range:U+0000-00FF,U+2000-206F;}
@font-face{font-family:'Geist Mono';font-style:normal;font-weight:100 900;font-display:block;src:url('assets/fonts/GeistMono-normal-latinext.woff2') format('woff2');unicode-range:U+0100-02BA,U+20A0-20AB,U+20AD-20C4;}
@font-face{font-family:'Instrument Serif';font-style:normal;font-weight:400;font-display:block;src:url('assets/fonts/InstrumentSerif-normal-latin.woff2') format('woff2');unicode-range:U+0000-00FF,U+2000-206F;}
@font-face{font-family:'Instrument Serif';font-style:normal;font-weight:400;font-display:block;src:url('assets/fonts/InstrumentSerif-normal-latinext.woff2') format('woff2');unicode-range:U+0100-02BA,U+20A0-20AB,U+20AD-20C4;}`;

const CSS = `${FONTS}
#root{position:absolute;inset:0;background:#fafaf7;overflow:hidden;color:#0a0a0a;font-family:'Geist',sans-serif}
.cam{position:absolute;inset:0;transform-origin:0 0}
.phone{position:absolute;left:${PHONE.L}px;top:${PHONE.T}px;width:418px;height:872px;background:#0a0a0a;border-radius:52px;padding:14px;box-shadow:0 30px 60px rgba(0,0,0,.18)}
.phone .screen{position:relative;width:390px;height:844px;border-radius:40px;overflow:hidden;background:#fafaf7}
.screen video,.view video{position:absolute;left:0;top:0;width:100%;height:100%;display:block}
.brw{position:absolute;left:0;top:0;width:1920px;height:1080px}
.browser{position:absolute;left:${BROWSER.L}px;top:${BROWSER.T}px;width:1440px;height:952px;background:#fff;border:1.5px solid #0a0a0a;border-radius:14px;overflow:hidden;box-shadow:0 30px 60px rgba(0,0,0,.16);transform-origin:0 0;transform:scale(${BROWSER.S})}
.browser .bar{height:52px;background:#f2f1ec;border-bottom:1.5px solid #d9d7cf;display:flex;align-items:center;padding:0 20px;gap:9px}
.bar i{width:13px;height:13px;border-radius:50%;background:#d9d7cf;display:block}
.bar .url{margin-left:24px;width:640px;height:32px;border-radius:8px;background:#fff;border:1px solid #d9d7cf;font-family:'Geist Mono',monospace;font-size:17px;color:#57564f;display:flex;align-items:center;padding:0 14px}
.browser .view{position:relative;width:1440px;height:900px;overflow:hidden;background:#fafaf7}
.cursor{position:absolute;left:0;top:0;width:30px;height:42px;z-index:20}
.ring{position:absolute;left:0;top:0;width:84px;height:84px;margin:-42px 0 0 -42px;border-radius:50%;border:5px solid #c6ff00;opacity:0;z-index:19}
.tap{position:absolute;left:0;top:0;width:56px;height:56px;margin:-28px 0 0 -28px;border-radius:50%;background:rgba(10,10,10,.2);border:2px solid #fff;opacity:0;z-index:20}
.title{position:absolute;z-index:5;isolation:isolate;font-family:'Instrument Serif',serif;font-size:92px;line-height:1.04;letter-spacing:-.02em}
.title .w{display:inline-block}
.title .hi{background-image:linear-gradient(#c6ff00,#c6ff00);background-repeat:no-repeat;background-position:0 86%;background-size:calc(var(--hi,0) * 100%) 58%;padding:0 8px;margin:0 -8px}
.col{position:absolute;left:0;top:0;height:1080px;z-index:4;background:#fafaf7}
#merchant-phone,#settle-phone{z-index:6}
.who{position:absolute;z-index:5;font-family:'Geist Mono',monospace;font-size:28px;font-weight:500;letter-spacing:.08em;text-transform:uppercase;color:#57564f}
.sub{position:absolute;z-index:5;font-size:34px;color:#57564f;line-height:1.35}
.tblock{position:absolute;z-index:5}
.tblock .title{position:relative}
.tblock .sub{position:relative;margin-top:26px}
.chapter{position:absolute;inset:0;z-index:30;background:#fafaf7;display:flex;align-items:center;justify-content:center;text-align:center}
.chapter .title{position:relative;font-size:140px;max-width:1500px}
.chip{position:absolute;z-index:25;left:0;top:0;padding:14px 22px;background:#fff;border:1.5px solid #0a0a0a;border-radius:12px;font-family:'Geist Mono',monospace;font-size:36px;font-weight:500;box-shadow:0 14px 30px rgba(0,0,0,.14);white-space:nowrap}
.chip b{background:#c6ff00;padding:0 8px;margin-left:10px;font-weight:500}`;

const CURSOR_SVG = `<svg viewBox="0 0 30 42" width="30" height="42"><path d="M2 2 L2 33 L10 25.5 L15.5 38.5 L21 36 L15.6 23.4 L26 23.4 Z" fill="#0a0a0a" stroke="#fff" stroke-width="2.4" stroke-linejoin="round"/></svg>`;

// ---------------------------------------------------------------- scene
class Scene {
  constructor(id) {
    this.id = id;
    this.html = [];
    this.js = [];
    this.n = 0;
    this.end = 0;
  }
  uid(p) {
    return `${this.id}-${p}${++this.n}`;
  }
  /** A run of a take, played into a device screen: returns its scene span. */
  seg(host, src, from, to, at, rate = 1) {
    const dur = r2((to - from) / rate);
    const id = this.uid("v");
    host.push(
      `<video id="${id}" class="clip" src="assets/takes/${src}.mp4" muted playsinline data-hf-media-start-basis="local" data-start="${r2(at)}" data-duration="${dur}" data-media-start="${r2(from)}"${rate !== 1 ? ` data-playback-rate="${rate}"` : ""}></video>`,
    );
    this.end = Math.max(this.end, at + dur);
    return { at, end: at + dur, from, to, rate, map: (t) => at + (t - from) / rate };
  }
  /** A title (and its subtitle) in the left column. `hi` is the one word on the lime band. */
  title(text, { at, out, x = COL.L, y = 380, w = COL.W, size, hi, sub, enter = "blur" }) {
    if (this.who) (this.roles ??= []).push({ who: this.who, at, out, x, y: y - 62 });
    const id = this.uid("t");
    const words = text.split(" ").map((wd) => {
      const isHi = hi && wd.replace(/[.,]/g, "") === hi;
      return `<span class="w${isHi ? " hi" : ""}">${wd}</span>`;
    });
    const subHtml = sub ? `<div id="${id}-s" class="sub">${sub}</div>` : "";
    this.html.push(
      `<div id="${id}-b" class="tblock clip" data-start="${r2(at)}" data-duration="${r2(out - at)}" style="left:${x}px;top:${y}px;width:${w}px"><div id="${id}" class="title"${size ? ` style="font-size:${size}px"` : ""}>${words.join(" ")}</div>${subHtml}</div>`,
    );
    this.js.push(
      enter === "grey"
        ? `gsap.utils.toArray("#${id} .w").forEach((w,i)=>tl.fromTo(w,{color:"#d9d7cf"},{color:"#0a0a0a",duration:.18,ease:"power1.out"},${r2(at + 0.05)}+i*.08));`
        : `gsap.utils.toArray("#${id} .w").forEach((w,i)=>tl.fromTo(w,{opacity:0,filter:"blur(6px)"},{opacity:1,filter:"blur(0px)",duration:.14,ease:"power2.out"},${r2(at + 0.05)}+i*.075));`,
    );
    if (hi) this.js.push(`tl.fromTo("#${id} .hi",{"--hi":0},{"--hi":1,duration:.35,ease:"power3.out"},${r2(at + 0.45)});`);
    this.js.push(`tl.fromTo("#${id}",{opacity:1,filter:"blur(0px)"},{opacity:0,filter:"blur(8px)",duration:.18,ease:"power2.in",immediateRender:false},${r2(out - 0.2)});`);
    if (sub) {
      this.js.push(`tl.fromTo("#${id}-s",{opacity:0,filter:"blur(6px)"},{opacity:1,filter:"blur(0px)",duration:.2,ease:"power2.out"},${r2(at + 0.5)});`);
      this.js.push(`tl.fromTo("#${id}-s",{opacity:1},{opacity:0,duration:.15,ease:"power2.in",immediateRender:false},${r2(out - 0.2)});`);
    }
    this.end = Math.max(this.end, out);
  }
  chapter(text, { at, out, hi }) {
    const id = this.uid("c");
    const words = text.split(" ").map((wd) => `<span class="w${hi && wd.replace(/[.,?]/g, "") === hi ? " hi" : ""}">${wd}</span>`);
    this.html.push(
      `<div id="${id}" class="chapter clip" data-start="${r2(at)}" data-duration="${r2(out - at)}"><div class="title">${words.join(" ")}</div></div>`,
    );
    this.js.push(`gsap.utils.toArray("#${id} .w").forEach((w,i)=>tl.fromTo(w,{opacity:0,filter:"blur(6px)"},{opacity:1,filter:"blur(0px)",duration:.14,ease:"power2.out"},${r2(at + 0.1)}+i*.08));`);
    if (hi) this.js.push(`tl.fromTo("#${id} .hi",{"--hi":0},{"--hi":1,duration:.35,ease:"power3.out"},${r2(at + 0.7)});`);
    // The card lifts away to reveal the device behind it.
    this.js.push(`tl.fromTo("#${id}",{yPercent:0},{yPercent:-100,duration:.5,ease:"power3.inOut",immediateRender:false},${r2(out - 0.5)});`);
    this.end = Math.max(this.end, out);
  }
}

// Sound effects: each lands its peak one frame after the picture.
const SFX = { click: [0.073, 0.366], pop: [0.12, 0.72], whoosh: [0.162, 0.575], impact: [0.073, 2.116] };
const SFX_FILE = { click: "click", pop: "pop", whoosh: "whoosh-short", impact: "impact-bass-1" };
function sfx(sc, name, t, vol = 1) {
  const [peak, dur] = SFX[name];
  const at = Math.max(0, t + 1 / 30 - peak);
  const id = sc.uid("fx");
  sc.audio = sc.audio ?? [];
  sc.audio.push({ id, file: SFX_FILE[name], at, dur, vol });
}

/** A tap on the phone screen at a take's click. */
function tap(sc, host, seg, e) {
  if (!e.box) return;
  const id = sc.uid("tap");
  const x = r2(e.box.x + e.box.w / 2), y = r2(e.box.y + e.box.h / 2);
  const t = seg.map(e.t + 0.05);
  host.push(`<div id="${id}" class="tap" style="left:${x}px;top:${y}px"></div>`);
  sc.js.push(`tl.fromTo("#${id}",{opacity:0,scale:.5},{opacity:1,scale:1,duration:.09,ease:"power2.out"},${r2(t - 0.09)});`);
  sfx(sc, "click", t, 1.6);
  sc.js.push(`tl.fromTo("#${id}",{opacity:1,scale:1},{opacity:0,scale:1.25,duration:.3,ease:"power2.out",immediateRender:false},${r2(t + 0.12)});`);
}

/** The desktop cursor: travels to each click, dips and rings on it. */
function cursorTrack(sc, host, clicks) {
  const cid = sc.uid("cur");
  const rid = sc.uid("ring");
  host.push(`<div id="${cid}" class="cursor">${CURSOR_SVG}</div><div id="${rid}" class="ring"></div>`);
  sc.js.push(`tl.set("#${rid}",{opacity:0,scale:.3},0);`);
  let px = 1300, py = 820;
  sc.js.push(`tl.set("#${cid}",{x:${px},y:${py}},0);`);
  for (const { t, e } of clicks) {
    const x = r2(e.box.x + e.box.w * 0.5), y = r2(e.box.y + e.box.h * 0.55);
    const dist = Math.hypot(x - px, y - py);
    const travel = Math.min(0.75, 0.3 + dist / 2400);
    sc.js.push(`tl.fromTo("#${cid}",{x:${px},y:${py}},{x:${x},y:${y},duration:${r2(travel)},ease:"power2.inOut"},${r2(t - travel - 0.12)});`);
    sc.js.push(`tl.to("#${cid}",{scale:.86,duration:.06,ease:"power2.out",yoyo:true,repeat:1,transformOrigin:"0 0"},${r2(t - 0.03)});`);
    sfx(sc, "click", t, 1.6);
    sc.js.push(`tl.fromTo("#${rid}",{x:${x},y:${y},opacity:.95,scale:.3},{x:${x},y:${y},opacity:0,scale:1.15,duration:.34,ease:"power2.out"},${r2(t)});`);
    px = x; py = y;
  }
}

/** Push the camera so a point of the frame-space scene lands at (fx,fy), scaled k. */
const cams = {};
function push(sc, camId, { at, dur = 0.8, k, px, py, fx = px, fy = py, ease = "power2.inOut" }) {
  const x = r2(fx - px * k), y = r2(fy - py * k);
  if (!cams[camId]) {
    cams[camId] = { scale: 1, x: 0, y: 0 };
    sc.js.push(`tl.set("#${camId}",{scale:1,x:0,y:0},0);`);
  }
  const from = cams[camId];
  sc.js.push(`tl.fromTo("#${camId}",{scale:${from.scale},x:${from.x},y:${from.y}},{scale:${k},x:${x},y:${y},duration:${dur},ease:"${ease}",immediateRender:false},${r2(at)});`);
  cams[camId] = { scale: k, x, y };
}
const phonePt = (sx, sy) => [PHONE.L + 14 + sx, PHONE.T + 14 + sy];
const browserPt = (bx, by) => [BROWSER.L + BROWSER.S * bx, BROWSER.T + BROWSER.S * (52 + by)];

/** Effects in time order; one that overlaps a lane's last clip takes the next lane. */
function fxLanes(list) {
  const ends = [];
  return [...list].sort((a, b) => a.at - b.at).map((f) => {
    let lane = ends.findIndex((e) => e <= f.at);
    if (lane < 0) lane = ends.length;
    ends[lane] = f.at + f.dur;
    return `<audio id="${f.id}" class="clip" src="assets/sfx/${f.file}.mp3" data-hf-media-start-basis="local" data-start="${r2(f.at)}" data-duration="${f.dur}" data-volume="${f.vol}" data-track-index="${7 + lane}"></audio>`;
  });
}

function write(sc, file, inner, col = 0) {
  const dur = r2(sc.end);
  const runs = [];
  for (const r of sc.roles ?? []) {
    const last = runs.at(-1);
    if (last && last.who === r.who && last.y === r.y && r.at - last.out < 0.8) last.out = r.out;
    else runs.push({ ...r });
  }
  for (const r of runs) {
    const id = sc.uid("w");
    sc.html.push(`<div id="${id}" class="who clip" data-start="${r2(r.at)}" data-duration="${r2(r.out - r.at)}" style="left:${r.x}px;top:${r.y}px">${r.who}</div>`);
    sc.js.push(`tl.fromTo("#${id}",{opacity:0},{opacity:1,duration:.2,ease:"power1.out"},${r2(r.at + 0.05)});`);
    sc.js.push(`tl.fromTo("#${id}",{opacity:1},{opacity:0,duration:.15,ease:"power2.in",immediateRender:false},${r2(r.out - 0.2)});`);
  }
  if (col) inner += `\n    <div class="col" style="width:${col}px"></div>`;
  const out = `<template>
  <style>${CSS}
  </style>
  <div id="root" data-composition-id="${sc.id}" data-width="1920" data-height="1080">
${inner}
${sc.html.map((h) => "    " + h).join("\n")}
${fxLanes(sc.audio ?? []).map((h) => "    " + h).join("\n")}
  </div>
  <script>
    const tl = gsap.timeline({ paused: true });
    ${sc.js.join("\n    ")}
    window.__timelines["${sc.id}"] = tl;
  </script>
</template>
`;
  writeFileSync(`${P}compositions/${file}`, out);
  return dur;
}

const phoneHtml = (id, screen) => `    <div class="phone" id="${id}" data-layout-allow-overflow><div class="screen">\n      ${screen.join("\n      ")}\n    </div></div>`;
const browserHtml = (id, url, view, hidden = true) =>
  `    <div class="brw" id="${id}" data-layout-allow-overflow${hidden ? ' style="opacity:0"' : ""}><div class="browser"><div class="bar"><i></i><i></i><i></i><div class="url" data-layout-ignore>${url}</div></div><div class="view">\n      ${view.join("\n      ")}\n    </div></div></div>`;

const durations = {};

// ================================================================ s1
const B1 = take("s1-buyer");
const M1 = take("s1-merchant");
const abs = (t, tk) => t + tk.t0; // event time → wall clock
const rel = (wall, tk) => wall - tk.t0;

// hook: the wallet home behind the rising phone.
{
  const home = ev(B1, "see", "Scan any QR").t;
  const f = `${P}compositions/hook.html`;
  writeFileSync(f, readFileSync(f, "utf8").replace(/data-media-start="[^"]*"/, `data-media-start="${r2(home + 0.3)}"`));
}

// buyer: the pay screen, Pay, the escrow locks.
{
  const sc = new Scene("buyer");
  const screen = [];
  const open = ev(B1, "open", /\/pay/).t;
  const clk = ev(B1, "click", "Pay ₹20.00");
  const wait = ev(B1, "see", "waiting").t;
  // Held at half speed: the screen is still and the line needs the time.
  const a = sc.seg(screen, "s1-buyer", open + 1.2, clk.t + 0.7, 0, 0.55);
  const b = sc.seg(screen, "s1-buyer", clk.t + 0.7, wait + 1.5, a.end, 2.5);
  const c = sc.seg(screen, "s1-buyer", wait + 1.5, wait + 9.5, b.end);
  tap(sc, screen, a, clk);
  sc.who = "Buyer";
  sc.title("Scan the shop’s QR", { at: 0.1, out: a.map(clk.t) - 0.6, sub: "anyqr reads the amount and prices it in tUSDM at the best merchant quote." });
  sc.title("One tap locks it in escrow", { at: a.map(clk.t) - 0.4, out: c.end - 2.6, hi: "escrow", sub: "An Aiken contract on Cardano holds it. Not anyqr, not the merchant." });
  sc.title("Now a merchant picks it up", { at: c.end - 2.5, out: c.end, enter: "grey" });
  const [px, py] = phonePt(195, 330);
  push(sc, "buyer-cam", { at: 0.6, dur: 0.9, k: 1.32, px, py });
  push(sc, "buyer-cam", { at: a.map(clk.t) - 1.0, dur: 0.7, k: 1, px: 0, py: 0, fx: 0, fy: 0 });
  sc.end = c.end;
  durations.buyer = write(sc, "buyer.html", `    <div class="cam" id="buyer-cam">\n${phoneHtml("buyer-phone", screen)}\n    </div>`);
}

// merchant: the order arrives, Accept, the QR, "I've paid".
{
  const sc = new Scene("merchant");
  const view = [];
  const screen = [];
  const arrive = ev(M1, "hold", "order arrives").t;
  const acc = ev(M1, "click", "Accept");
  const qr = ev(M1, "hold", "shop QR").t;
  const paid = ev(M1, "click", /I've paid/);
  const accB = ev(B1, "hold", "merchant accepted").t;
  const send = ev(B1, "click", "Send it securely");

  const order = M1.events.find((e) => e.type === "order")?.id?.slice(0, 8) ?? "order";
  const usd = B1.events.find((e) => e.type === "quote")?.usd ?? "0.219";
  // 1.0+: the order lands on the board; Accept.
  const m1 = sc.seg(view, "s1-merchant", arrive - 2.6, acc.t + 1.4, 0.2);
  // The buyer's phone visits to send the shop's QR; the desk waits under it.
  const p1at = m1.end + 1.6;
  const m2 = sc.seg(view, "s1-merchant", acc.t + 1.4, acc.t + 1.4 + (p1at - m1.end) + 0.2, m1.end);
  const p1 = sc.seg(screen, "s1-buyer", accB - 0.5, send.t + 1.8, p1at);
  tap(sc, screen, p1, send);
  const m3 = sc.seg(view, "s1-merchant", qr - 1.2, paid.t + 2.2, Math.max(m2.end, p1.end + 0.3));
  if (m3.at > m2.end) sc.seg(view, "s1-merchant", acc.t + 1.4 + (m2.end - m2.at), acc.t + 1.4 + (m3.at - m2.at), m2.end);
  cursorTrack(sc, view, [
    { t: m1.map(acc.t + 0.05), e: acc },
    { t: m3.map(paid.t + 0.05), e: paid },
  ]);
  sc.html.push(`<div id="merchant-chip" class="chip clip" data-start="0" data-duration="2.2">#${order} · ₹20.00<b>in escrow</b></div>`);
  // The chip carries the order from the phone's place into the desk.
  sc.js.push(`tl.fromTo("#merchant-chip",{x:1290,y:520,scale:.7,opacity:0},{x:1290,y:520,scale:1,opacity:1,duration:.25,ease:"power3.out"},0.05);`);
  sc.js.push(`tl.fromTo("#merchant-chip",{x:1290,y:520,scale:1},{x:${r2(BROWSER.L + 0.8 * 300)},y:${r2(BROWSER.T + 0.8 * 300)},scale:.8,duration:.7,ease:"power3.inOut",immediateRender:false},0.45);`);
  sc.js.push(`tl.fromTo("#merchant-chip",{opacity:1},{opacity:0,duration:.2,immediateRender:false},1.85);`);
  sc.js.push(`tl.fromTo("#merchant-br",{x:900,opacity:0},{x:0,opacity:1,duration:.8,ease:"expo.out"},0.2);`);
  sfx(sc, "pop", 0.12, 0.7);
  sfx(sc, "whoosh", 0.3, 0.55);
  sfx(sc, "whoosh", p1.at - 0.2, 0.45);
  sfx(sc, "whoosh", p1.end + 0.1, 0.4);
  sc.js.push(`tl.set("#merchant-phone",{x:-1800,scale:.82,transformOrigin:"0 0"},0);`);
  sc.js.push(`tl.fromTo("#merchant-phone",{x:-1800},{x:-1080,duration:.6,ease:"expo.out",immediateRender:false},${r2(p1.at - 0.35)});`);
  sc.js.push(`tl.fromTo("#merchant-phone",{x:-1080},{x:-1800,duration:.45,ease:"power3.in",immediateRender:false},${r2(p1.end - 0.1)});`);
  // Push in on each control the merchant uses, then back out.
  const at = (e) => browserPt(e.box.x + e.box.w / 2, e.box.y + e.box.h / 2);
  {
    const [px, py] = at(acc);
    push(sc, "merchant-cam", { at: m1.at + 0.9, dur: 1.0, k: 1.8, px: px - 260, py, fx: 1180, fy: 560 });
    push(sc, "merchant-cam", { at: m2.at + 0.4, dur: 0.7, k: 1, px: 0, py: 0, fx: 0, fy: 0 });
  }
  {
    const [px, py] = at(paid);
    push(sc, "merchant-cam", { at: m3.at + 0.2, dur: 1.0, k: 1.7, px: px - 120, py: py - 60, fx: 1200, fy: 560 });
  }
  sc.who = "Merchant";
  sc.title("A local merchant accepts", { at: 1.0, out: m2.end - 0.1, sub: "Every desk on the UPI · INR corridor sees it. The first to accept takes it.", hi: "accepts", w: 470, size: 76, y: 290 });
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

// settle: the buyer confirms; the merchant is paid.
{
  const sc = new Scene("settle");
  const screen = [];
  const view = [];
  const land = ev(B1, "hold", "did it land").t;
  const yes = ev(B1, "click", "Yes, received");
  const home = ev(B1, "see", "home again").t;
  const p1 = sc.seg(screen, "s1-buyer", land - 0.3, yes.t + 0.8, 0, 0.6);
  // The confirmation waits on the chain (~30 s): show it start, then cut
  // to the wallet home.
  const p2a = sc.seg(screen, "s1-buyer", yes.t + 0.8, yes.t + 2.6, p1.end);
  const p2 = sc.seg(screen, "s1-buyer", home - 0.6, home + 3.5, p2a.end);
  tap(sc, screen, p1, yes);
  const deskFrom = ev(M1, "hold", "settled on the desk").t - 0.2;
  const m = sc.seg(view, "s1-merchant", deskFrom, Math.min(M1.end - 0.5, deskFrom + 9), p2.end + 0.6, 1.5);
  sc.who = "Buyer";
  sc.title("Did the shop get it?", { at: 0.1, out: p1.map(yes.t) - 0.3, sub: "The buyer is standing at the counter, so they can just ask." });
  sc.title("Yes. The escrow pays out", { at: p1.map(yes.t) - 0.2, out: p2.end + 0.4, hi: "pays", sub: "Straight to the merchant, in tUSDM. About a minute end to end." });
  sc.who = "Merchant";
  sc.title("Merchant paid", { at: m.at + 0.3, out: m.end, w: 470, size: 76, y: 290, hi: "paid", sub: "Their balance and earnings update on the desk." });
  sc.js.push(`tl.fromTo("#settle-phone",{y:0},{y:1200,duration:.5,ease:"power3.in",immediateRender:false},${r2(p2.end + 0.1)});`);
  sfx(sc, "whoosh", p2.end + 0.35, 0.5);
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

// ================================================================ s2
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

// ================================================================ s3
// The dispute: the shop says no, the merchant's desk asks for proof, and two
// resolvers release the escrow to the merchant. (A Gmail bank-alert scene
// slots in before the Telegram card when a take with a verified proof exists.)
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

  // Buyer: "No", twice; the escrow freezes.
  const b1 = sc.seg(screen, "s3-buyer", land - 0.2, freeze.t + 1.6, 3.2, 0.85);
  tap(sc, screen, b1, no);
  tap(sc, screen, b1, freeze);
  const b2 = sc.seg(screen, "s3-buyer", disputed - 0.6, disputed + 3.4, b1.end);
  sc.who = "Buyer";
  sc.title("The buyer says no", { at: 3.6, out: b1.map(freeze.t) + 0.4, sub: "Asked at the counter, the shop says the money never came." });
  sc.title("The escrow freezes", { at: b1.map(freeze.t) + 0.5, out: b2.end + 0.3, hi: "freezes", sub: "Neither side can move it now. The resolvers decide who gets it." });
  sfx(sc, "pop", b2.map(disputed), 0.6);

  // Merchant: the desk asks for proof.
  const m1 = sc.seg(view, "s3-merchant", proveHold - 0.4, proveHold + 4.4, b2.end + 0.5);
  sc.js.push(`tl.fromTo("#dispute-phone",{y:0},{y:1200,duration:.5,ease:"power3.in",immediateRender:false},${r2(b2.end)});`);
  sc.js.push(`tl.fromTo("#dispute-br",{x:900,opacity:0},{x:0,opacity:1,duration:.8,ease:"expo.out",immediateRender:false},${r2(m1.at - 0.3)});`);
  sfx(sc, "whoosh", m1.at - 0.15, 0.45);
  {
    const [px, py] = browserPt(framed.box.x + 300, framed.box.y + 70);
    push(sc, "dispute-cam", { at: m1.at + 0.7, dur: 1.0, k: 1.75, px, py, fx: 1240, fy: 500 });
  }
  sc.who = "Merchant";
  sc.title("The merchant shows proof", { at: m1.at, out: m1.end, w: 470, size: 76, y: 290, hi: "proof", sub: "The bank’s own UPI alert for this payment." });

  // Telegram: the other way to prove it.
  const tg = m1.end;
  sc.chapter("No bank alert? Prove it in our Telegram support chat", { at: tg, out: tg + 4.6, hi: "Telegram" });
  sc.html.push(`<div id="dispute-tgsub" class="sub clip" data-start="${r2(tg + 1.0)}" data-duration="3.1" style="z-index:31;left:0;width:1920px;top:770px;text-align:center;font-size:40px">Show the resolvers you really paid, and they release the payment.</div>`);
  sc.js.push(`tl.fromTo("#dispute-tgsub",{opacity:0,filter:"blur(6px)"},{opacity:1,filter:"blur(0px)",duration:.2,ease:"power2.out"},${r2(tg + 1.0)});`);
  sc.js.push(`tl.fromTo("#dispute-tgsub",{opacity:1},{opacity:0,duration:.15,ease:"power2.in",immediateRender:false},${r2(tg + 3.95)});`);
  sfx(sc, "whoosh", tg - 0.05, 0.5);
  sfx(sc, "whoosh", tg + 4.25, 0.5);
  sc.js.push(`tl.fromTo("#dispute-br",{x:0,opacity:1},{x:0,opacity:0,duration:.1,immediateRender:false},${r2(tg + 0.6)});`);
  push(sc, "dispute-cam", { at: tg + 0.8, dur: 0.05, k: 1, px: 0, py: 0, fx: 0, fy: 0 });

  // Resolver 1 proposes.
  const r1 = sc.seg(rview, "s3-resolvers", rStart - 0.3, propose.t + 0.6, tg + 4.3);
  const r1b = sc.seg(rview, "s3-resolvers", proposed - 0.5, proposed + 3.0, r1.end);
  // Resolver 2 co-signs; the ruling lands.
  const r2s = sc.seg(rview, "s3-resolvers", r2c - 0.4, cosign.t + 1.2, r1b.end);
  const r3 = sc.seg(rview, "s3-resolvers", ruled - 0.5, ruled + 4.2, r2s.end);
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
  durations.disputeRuled = r2(r3.map(ruled));
  sfx(sc, "pop", r1b.map(proposed), 0.6);
  sfx(sc, "pop", r3.map(ruled), 0.75);
  sc.who = "Resolver 1";
  sc.title("Two of three resolvers must agree", { at: r1.at, out: r1b.end - 0.1, w: 470, size: 76, y: 290, hi: "agree", sub: "Resolver 1 proposes: pay the merchant." });
  sc.who = "Resolver 2";
  sc.title("Resolver 2 co-signs", { at: r2s.at, out: r3.map(ruled) - 0.1, w: 470, size: 76, y: 290, hi: "co-signs", sub: "Only then can the escrow move." });
  sc.who = "Resolvers";
  sc.title("Released to the merchant", { at: r3.map(ruled), out: r3.end + 0.2, w: 470, size: 76, y: 290, hi: "Released", sub: "Only to the buyer or the merchant, in full." });

  // Buyer: settled.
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
}

// ---------------------------------------------------------------- root
const order = [["hook", 7], ["buyer"], ["merchant"], ["settle"], ["reclaim"], ["dispute"], ["outro", 10]];
let at = 0;
const hosts = [];
for (const [id, fixed] of order) {
  const d = fixed ?? durations[id];
  if (!d) continue;
  hosts.push(`      <div id="${id}" data-composition-id="${id}" data-composition-src="compositions/${id}.html"
        data-start="${r2(at)}" data-duration="${r2(d)}" data-track-index="0" data-track-kind="graphics" data-width="1920" data-height="1080"></div>`);
  at += d;
}
// The music bed (assets/bgm/bed.mp3, a crossfaded loop): it thins under
// the dispute and comes back when the resolvers rule.
const starts = {};
{
  let t = 0;
  for (const [id, fixed] of order) {
    const d = fixed ?? durations[id];
    if (!d) continue;
    starts[id] = t;
    t += d;
  }
}
const BED = 0.5, LOW = 0.16;
const bed = [];
// The quiet stretch crossfades with its neighbours, so it takes its own lane.
const cue = (id, from, to, vol, fadeIn, fadeOut, lane = 6) =>
  bed.push(`      <audio id="${id}" class="clip" src="assets/bgm/bed.mp3" data-start="${r2(from)}" data-duration="${r2(to - from)}" data-media-start="${r2(from)}" data-volume="${vol}" data-fade-in="${fadeIn}" data-fade-out="${fadeOut}" data-track-index="${lane}"></audio>`);
if (starts.dispute != null && durations.disputeRuled) {
  const low = starts.dispute + 0.2, up = starts.dispute + durations.disputeRuled;
  cue("bed-a", 0, low + 0.6, BED, 0.4, 0.8);
  cue("bed-b", low, up + 0.4, LOW, 0.6, 0.4, 9);
  cue("bed-c", up, at, BED, 0.5, 1.5);
} else cue("bed-a", 0, at, BED, 0.4, 1.5);
hosts.push(...bed);
const root = readFileSync(`${P}index.html`, "utf8").replace(
  /(<div id="root"[^>]*data-duration=")[^"]*("[^>]*>)[\s\S]*?(\n    <\/div>\n    <script>)/,
  `$1${r2(at)}$2\n${hosts.join("\n")}$3`,
);
writeFileSync(`${P}index.html`, root);
writeFileSync(`${P}assets/takes/durations.json`, JSON.stringify(durations, null, 1));
console.log(durations, "total", r2(at));
