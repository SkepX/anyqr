# SPEC — anyqr demo, storyline A "One order, four screens"

GOAL:    a stranger understands they can pay any shop's UPI QR with stablecoins, and that the
         money is never stuck: timeout → Reclaim, dispute → Gmail proof (or the Telegram support
         chat) → two resolvers release it.
OUTPUT:  HyperFrames, 1920 x 1080, 30 fps.
TIME:    ~200 s (180–220) = ~6000 frames. Music bed tempo set from the chosen track; cuts on
         phrase changes, not every beat.

LOOK:    the app's own material: product UI on its own paper.
         ground #fafaf7 (app --bg), flat, 0% grain; second ground #f2f1ec (surface-alt) for the
         merchant/resolver "desk" world; Gmail world is the inbox's own white.
         ink #0a0a0a; muted #57564f; hairline #d9d7cf.
         accent lime #c6ff00 (app --accent) ONLY on: money moving (escrow lock, payout, refund),
         the one highlighted word per title, the end card. Never as a background wash.
         display: Instrument Serif 400, 112 px titles, tracking -2%; one italic word allowed only
         where the app itself uses italics (it doesn't: so none).
         body/labels: Geist 500 40 px, tracking -1%; numbers and ids: Geist Mono 500 32 px.
         These are the app's own faces (copied from the deployed site), so the off-white +
         mono-label look is the brand's material, used as the app uses it.
         product frames: phone = 390 x 844 css captured at 2x, shown at 860 px tall, 44 px corner
         radius, 14 px black bezel, contact shadow 0 30 60 rgba(0,0,0,.18);
         desktop = 1440 x 900 css at 2x, shown 1500 px wide in a browser frame with a 52 px
         toolbar (address bar shows the real URL), 1.5 px black border (app's border), 12 px radius,
         same shadow.
         light: flat studio; no vignette, no glow.

OBJECTS: the shop's UPI QR on a printed counter card (white card, black QR, "Demo Café", "₹20",
         UPI logo text) — the hook and the thing that travels;
         the order id chip ("#d364…" style, Geist Mono on white, 1.5 px black border) — the carrier
         that moves between worlds;
         the buyer's phone; the merchant's browser; Gmail inbox (the person's own recording,
         personal data blurred); the resolvers' /admin browser;
         a cursor: macOS arrow, 36 px, black with white 2 px edge, click = 0.85 scale dip 90 ms +
         an 80 px lime ring that expands and fades over 300 ms.

MOTION:  enter = power3.out 18 f; move/camera = power2.inOut 24–36 f; exit = power2.in 12 f.
         cursor travel = power2.inOut, 14–22 f depending on distance; holds after a click ≥ 18 f
         before the screen changes.
         push-ins on the control being used: scale 1.0 → 1.6–2.2 over 30 f, held while it's read.
         waits on chain (5–30 s real) are cut: a 12 f time-skip with the app's own spinner and a
         small mono "+18 s" stamp.
         titles land and hold still; they never drift while read.

SHOTS (beats; frame counts land in the build):
  1  Hook 0–6 s: the counter card with the QR fills 60% of frame; the buyer's phone slides in
     from bottom right over it; title "Pay any shop's QR" / "with stablecoins" (lime on
     "stablecoins"). Sound: bed enters on a strong bar.
  2  Buyer 6–36 s: phone screens from the real take: wallet home (balance, Scan any QR) →
     pay screen "Demo Café ₹20" (push in on "≈ 0.2 tUSDM", "Best merchant quote") → tap Pay →
     "Waiting for a merchant". Title: "Your tUSDM locks in escrow". The order chip pops off the
     phone.
  3  Merchant 36–70 s: the chip flies into the merchant's browser; desk board, the order under
     "Waiting for someone to accept" → Accept → "Pay the shop now" → buyer phone (inset, left)
     taps "Send it securely" → the shop's QR appears on the desk → "I've paid ₹20.00".
     Title: "A merchant pays the shop in rupees".
  4  Settle 70–88 s: phone "Did ₹20.00 land?" → "Yes, received" → home, Recent: Demo Café paid.
     Desk balance ticks up. Title: "Confirmed. The merchant is paid in tUSDM". Payoff moment:
     the lime flash on the payout (once).
  5  Timeout 88–112 s: title card "What if nobody accepts?"; phone with a new order; clock
     stamp "+10 min"; "Locked funds" → Reclaim → "Reclaimed ✓". Title: "Take it back after
     10 minutes".
  6  Dispute 86–136 s (as shipped): title "What if the shop says it never got the money?";
     phone "No — I never got the money" → "Tap again to freeze…" → "Disputed — the escrow is
     frozen"; desk "Prove you paid the shop" card (real UI, no proof made on this order);
     card: "No bank alert? Prove it in our Telegram support chat" / "Show the resolvers you
     really paid, and they release the payment."; resolvers' /admin: "Pay the merchant" +
     co-signer → "Sign and propose" → resolver 2 "Co-sign this ruling" → "Ruled for the
     merchant"; phone "Dispute settled". The Gmail bank-alert scene is not in v1 (Reclaim's
     hosted browser failed on every attempt, 2026-12-03); it slots in before the Telegram card.
  7  Claim 185–194 s: "Any QR. Your money is never stuck." (lime on "never stuck").
  8  End card 194–200 s: the anyqr lockup carried in on the order chip's path, "anyqr.cash",
     "Live on Cardano"; holds 3 s.

BANNED:  the spec.md defaults; plus: a dark ground anywhere; fake UI redrawn where a capture
         exists; side-by-side panel grids standing in for a scene (an inset of the other screen is
         allowed only when its action causes this one); the same whoosh on every cut; floating
         phone loops; text over a dimmed screenshot.

QA:      frame 0 (QR + phone, not black); the Pay tap; the chip handoff into the desk; the payout
         flash; "Reclaimed ✓"; the Gmail alert (blurred personal data); "✓ Matches this order";
         the Telegram line; "Ruled for the merchant"; the end card hold.
