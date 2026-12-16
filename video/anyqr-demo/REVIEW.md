# REVIEW — anyqr demo v4 (2026-12-03)

## What it is

About 3 min 14 s, 1920×1080, 30 fps. Footage is the real Preprod app
(anyqr-preprod.vercel.app), recorded from live transactions with the UI text of commit d886fad
(no em dashes). Built by `recorder/build-v2.mjs`.

v4 changes two things the person asked for, and nothing else in the footage:

- **The first payment runs straight through.** Scan, the one-time identity step, lock, a merchant
  accepts, pays the shop, the buyer confirms, the merchant is paid. In v3 the identity diagram
  and the merchant's standing sat between the lock and the accept, which read as a detour
  ("identity part is bit confusing right after they lock the money"). Identity is now its own
  chapter after the payment, opened by a question card like the other two chapters.
- **One piece of music.** v3 changed track five times ("it keeps changing"). v4 plays one track
  from the first frame to its own last chord, which lands on the end card's mark.

| Scene | Take | What is real |
| --- | --- | --- |
| hook | s0 buyer | the ten countries are the app's own list, all selectable; the caption is "Reads the local QR in ten countries. Merchants are joining country by country, starting with India."; the counter card is drawn (fictional `democafe@anyqr`); the phone shows the app's country picker |
| buyer | s1 buyer | a wallet that had never paid: Pay, the one-time identity step, anchor, escrow locked |
| merchant | s1 merchant + buyer | the order reaches the desk, accept, encrypted QR hand-off, "I've paid" |
| settle | s1 both | buyer confirms, the buyer's identity card, merchant balance |
| identity | designed | "Who is on the other side?", then a diagram with the real identifier, order id and wallet from take s1 |
| trust | s1 merchant | standing, "Set up my identity" (already anchored, recovered), a rate quote published on chain |
| reclaim | s2 buyer | nobody accepts, real 10-minute wait (cut), Reclaim |
| dispute | s3 all three | buyer disputes, desk asks for proof, **illustrated** bank-alert proof, Telegram card, resolver 1 proposes, resolver 2 co-signs, ruled for the merchant |
| outro | designed | claim + end card |

## Creative calls

- **Order of telling.** The merchant's standing and quote were recorded before the order arrived
  and are shown after it settled. Nothing on screen claims an order of events: the chapter asks
  who the merchant is, and the footage answers it.
- **Reclaim (bank-alert proof) is an illustration, labelled "Illustration · sample alert".** It
  uses HDFC's real alert wording with sample values and the app's own success line. The live proof
  failed six times on 2026-12-03 inside Reclaim's hosted browser (it streams a remote browser as
  an image; Gmail stayed blank after sign-in, and the AI route dropped the connection after
  finding the alert). The order on screen carries no proof, and the admin page truthfully says
  "None yet" and "Ruled without a payment proof"; the Telegram card explains this order's route.
- The new buyer is the "demo resolver 2" test wallet (the only funded wallet that had never
  anchored a buyer identity). Its wallet chooser entry is never on screen.
- Identity diagram: "Rate quote" is labelled as the merchants' because quotes are signed by the
  merchant's identity, not the buyer's.
- **Music.** One track from the HeyGen catalog ("modern upbeat tech background music, punchy but
  clean", 120 bpm, 179 s). The film is 15 s longer than the track, so `recorder/music.py` plays
  its 16-second phrase again in two places (at 72 s and 150 s of the film). The track repeats
  that phrase almost sample for sample (waveform correlation 0.97 at both joins), so the joins
  are on bar lines inside the same music. The track's own short breaks land at about 15, 31, 47,
  110, 127 and 175 s. No voiceover: the person asked for music only.
- Role eyebrows (BUYER / MERCHANT / RESOLVER 1 / RESOLVER 2 / IDENTITY) name whose screen it is.

## Measured / looked at / not checked

- `check`: 0 errors. Warnings: `timeline_track_too_dense` on generated scenes, and one
  `dead_stretch` (3.25 s) on the proof illustration's finished state, kept as reading time.
- Looked at: frames at every changed moment (the lock, the cut to the desk, the order chip, the
  question card, the diagram, the trust scene, the end card).
- **Sound was measured, not heard**: see the numbers below; whether the track suits the film is
  not something this review can judge.
- Not checked: phone-speaker playback; the 360 px sheet.

Sound, measured on `renders/anyqr-demo-v4.mp4` (194.5 s, AAC 48 kHz stereo):

- integrated loudness −15.8 LUFS, loudness range 1.3 LU, true peak −1.1 dBFS;
- no level step at the two joins (−13.3 / −12.7 dB and −13.3 / −13.0 dB RMS, the second before
  and after each);
- the last chord starts at 190.0 s, with the mark; it has rung out by 193.1 s, and the end card
  holds in silence for the last 1.4 s. That is the only silence of a second or more.

## Weakest shots

1. **Identity diagram**: accurate but the least "real" scene; a second pass could animate the
   actual anchor transaction on a block explorer.
2. **Resolver page**: dense; the two resolvers are told apart by eyebrow and title only.
3. **Reclaim illustration**: replace with live footage once a proof goes through
   (`recorder/s3b-prove.mjs` records it; the slot is before the Telegram card).

## Rebuild

```
cd video/recorder
python3 music.py                # only when the track or its cut changes: writes assets/bgm/main.wav
node build-v2.mjs               # scenes + index.html from the takes
cd .. && ./hf check && ./hf render -o renders/anyqr-demo-v4-raw.mp4 -q delivery
ffmpeg -i anyqr-demo/renders/anyqr-demo-v4-raw.mp4 -c:v copy \
  -af loudnorm=I=-16:TP=-1.5:LRA=11 -ar 48000 -c:a aac -b:a 192k anyqr-demo/renders/anyqr-demo-v4.mp4
```
The build prints where the music's last chord and the end card's mark land; they should be the
same second. If a re-shot take changes the film's length by more than the question card can
absorb, the build says so and fades the music under the end card instead; re-cut it in
`music.py` (START and JUMPS).

Takes: `./run-one.sh s0-countries.mjs s0` (landing and picker, no wallet; re-shoot when the
corridor list changes), `./run-one.sh s1-identity.mjs s1` (needs a wallet that never anchored as a buyer:
`BUYER_WALLET="demo resolver 1"` is the remaining one, fund it with tUSDM first),
`./run-one.sh s3t-dispute.mjs s3`, `./run-one.sh s2-reclaim.mjs s2`.
