// Turn a recorded actor (frames + timestamps) into a constant 30 fps MP4,
// and write its events with times relative to the clip's first frame.
//
//   node encode.mjs takes/s1/buyer  →  ../anyqr-demo/assets/takes/s1-buyer.mp4 + .events.json
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve, basename, dirname } from "node:path";

const dir = resolve(process.argv[2]);
const take = basename(dirname(dir));
const who = basename(dir);
const out = resolve(new URL("../anyqr-demo/assets/takes/", import.meta.url).pathname);
mkdirSync(out, { recursive: true });

const frames = JSON.parse(readFileSync(join(dir, "frames.json"), "utf8"));
const events = JSON.parse(readFileSync(join(dir, "events.json"), "utf8"));
const end = Math.max(frames.at(-1).t + 1, ...events.map((e) => e.t));
const t0 = frames[0].t;

// The concat demuxer shows each frame until the next one arrives: a page
// that does not repaint sends no frames, so durations carry the holds.
let list = "";
frames.forEach((f, i) => {
  const next = i + 1 < frames.length ? frames[i + 1].t : end;
  list += `file '${join(dir, "frames", f.file)}'\nduration ${Math.max(0.001, next - f.t).toFixed(4)}\n`;
});
list += `file '${join(dir, "frames", frames.at(-1).file)}'\n`;
const listFile = join(dir, "concat.txt");
writeFileSync(listFile, list);

const mp4 = join(out, `${take}-${who}.mp4`);
execFileSync("ffmpeg", [
  "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", listFile,
  "-vf", "fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p",
  "-c:v", "libx264", "-preset", "slow", "-crf", "14", "-g", "15", "-movflags", "+faststart", mp4,
]);

const rel = events.map((e) => ({ ...e, t: +(e.t - t0).toFixed(3) }));
writeFileSync(join(out, `${take}-${who}.events.json`), JSON.stringify({ t0, end: +(end - t0).toFixed(3), events: rel }, null, 1));
const w = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,nb_frames", "-of", "csv=p=0", mp4]).toString().trim();
console.log(`${mp4}  ${w}  ${(end - t0).toFixed(1)} s, ${rel.length} events`);
for (const e of rel) console.log(`  ${e.t.toFixed(1).padStart(7)}  ${e.type.padEnd(9)} ${e.label ?? e.path ?? e.wallet ?? ""}`);
