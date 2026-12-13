#!/usr/bin/env python3
"""The film's music: one track, start to finish.

The catalog track (assets/bgm/d-tech-upbeat.mp3, 120 bpm, 179 s) is 16 s
shorter than it needs to be twice over, so its 16-second phrase is played
again in two places. The track repeats itself every 16 s almost sample for
sample (waveform correlation 0.97 at both joins), so a join on a bar line is
not a cut in the music. Nothing else is changed: no other track, no fades
between songs, and it ends on its own last chord.

    python3 music.py            # writes ../anyqr-demo/assets/bgm/main.wav

Where things land in the output (build-v2.mjs reads HIT and LEN as MUSIC):
  0.0     the groove, from bar 5 of the track (its sparse 8 s intro is skipped)
  HIT     the last chord, which the build lands on the end card's mark
  LEN     end of the file, after the chord has rung out
"""
import subprocess
import sys
import wave
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
SRC = HERE / "../anyqr-demo/assets/bgm/d-tech-upbeat.mp3"
OUT = HERE / "../anyqr-demo/assets/bgm/main.wav"

SR = 44100
START = 16.0  # a bar line inside the groove
JUMPS = [(88.0, 72.0), (150.0, 134.0)]  # at the first, go back to the second: 16 s each
CHORD = 174.0  # the track's last chord
XF = 0.05  # crossfade, ending 10 ms before the bar line so the downbeat is clean
LEAD = 0.01


def s(t):
    return int(round(t * SR))


raw = subprocess.run(
    ["ffmpeg", "-v", "error", "-i", str(SRC), "-ac", "2", "-ar", str(SR), "-f", "f32le", "-"],
    capture_output=True,
    check=True,
).stdout
x = np.frombuffer(raw, dtype=np.float32).reshape(-1, 2)
end = len(x) / SR

n = s(XF)
fade = np.linspace(0.0, 1.0, n, dtype=np.float32)[:, None]
out = x[s(START) : s(JUMPS[0][0] - LEAD)].copy()
shift = -START  # output time = track time + shift
for i, (a, b) in enumerate(JUMPS):
    # How alike the two sides of the join are, over the bar around it.
    wa, wb = x[s(a - 1) : s(a + 1)].mean(axis=1), x[s(b - 1) : s(b + 1)].mean(axis=1)
    corr = float(np.corrcoef(wa, wb)[0, 1])
    if corr < 0.9:
        sys.exit(f"join {a} -> {b}: the two phrases differ (correlation {corr:.2f}); pick another bar")
    stop = JUMPS[i + 1][0] - LEAD if i + 1 < len(JUMPS) else end
    nxt = x[s(b - LEAD - XF) : s(stop)]
    # Linear: the two sides are the same phrase, so they add in phase.
    out[-n:] = out[-n:] * (1 - fade) + nxt[:n] * fade
    out = np.concatenate([out, nxt[n:]])
    shift += a - b
    print(f"join at {a + shift - (a - b):7.2f}s: track {a:.0f}s -> {b:.0f}s, correlation {corr:.3f}")

HIT = CHORD + shift
LEN = len(out) / SR
pcm = (np.clip(out, -1, 1) * 32767).astype("<i2")
with wave.open(str(OUT), "wb") as w:
    w.setnchannels(2)
    w.setsampwidth(2)
    w.setframerate(SR)
    w.writeframes(pcm.tobytes())
print(f"wrote {OUT.name}: LEN {LEN:.3f}s, HIT (last chord) at {HIT:.3f}s")
