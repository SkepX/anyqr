// Shared pieces of the film generator: devices, titles, cursor, camera, sound.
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


export { P, take, has, r2, ev, PHONE, BROWSER, COL, FONTS, CSS, CURSOR_SVG, Scene, sfx, tap, cursorTrack, push, phonePt, browserPt, fxLanes, write, phoneHtml, browserHtml };
