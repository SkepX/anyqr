# anyqr demo — three storylines

The one thing: **pay any shop's QR with stablecoins, and get your money back if anything goes wrong.**
Everything on screen is the real Preprod app (anyqr-preprod.vercel.app), captured from the live flows.

## A. One ₹20 order, four screens (recommended)

**Device:** one object across apps — order `#…` is the carrier. **Form:** the camera follows that order from screen to screen; each person has their own world.

A shop's UPI QR, ₹20. The buyer pays it with tUSDM from a phone; the order hops to a merchant's desk, the merchant pays the shop in rupees, the buyer taps "Yes, received", and it settles. Then the film rewinds the same order twice: once where nobody accepts it (Reclaim after 10 min), once where the shop says the money never came (Disputed → the merchant's Gmail bank alert as proof → two resolvers sign → payout).

- **First 2 s:** a UPI QR on a shop counter card, "₹20", and the buyer's phone sliding in over it with **Scan any QR** lit.
- **Beats:** hook (QR) → buyer pays, escrow locks → merchant accepts, pays the shop → buyer confirms → settled ✓ → rewind: nobody accepts → Reclaim → rewind: "never got the money" → frozen → Gmail alert proof → resolver 1 proposes, resolver 2 co-signs → ruled → end card.
- **Look:** the app's own ground (off-white #f7f7f2, black 1.5 px borders, lime #c8ff00 accent), phone at 430 px for the buyer, desktop browser frame for merchant and resolvers, a white inbox for Gmail. Lime is rationed to the money moving.
- **Sound:** calm minimal pulse ~100 bpm under the happy path; it thins to near silence at "never got the money" and returns when the ruling lands; clicks on real clicks, a pop on each status chip.

## B. Everything that can go wrong (the bold one)

**Device:** a myth turned over — "you paid a stranger on the internet." **Form:** four chapter cards, each a failure stated in big type, each answered by the real screen that handles it.

Opens on the fear, then shows the safety nets one by one: escrow (nobody can touch the money), the 10-minute Reclaim, the Gmail proof, the 2-of-3 resolvers. The happy path is only the last 20 seconds, as the reward.

- **First 2 s:** black type on off-white: "You just paid a stranger." The word *stranger* turns into the merchant's desk.
- **Beats:** fear → "nobody shows up" → Reclaim → "the shop says no" → Disputed → "prove it" → Gmail alert → "who decides?" → resolvers → "and when it works" → 20 s happy path → end card.
- **Look:** giant black kinetic type on off-white, the real UI cut in full-bleed, lime only on each fix.
- **Sound:** tense low pulse that resolves each time a fix lands; impacts on chapter cards.

## C. The operator's walkthrough (the detailed one)

**Device:** steps in order, narrated. **Form:** one continuous timeline bar along the bottom (Placed → Accepted → Paid → Settled / Reclaimed / Disputed → Ruled) that the screens scrub along; chapter per point of view.

A calm, complete product tour: buyer, merchant, Gmail proof, resolvers, each with every button the tester touches, zooms on the exact control, and the status bar advancing. Closest to the written test guide.

- **First 2 s:** the status bar alone with "Placed" lit, the buyer's pay screen rising into frame above it.
- **Beats:** buyer chapter → merchant chapter → settled → Reclaim chapter → dispute chapter → Gmail chapter → resolver chapter → recap of the bar → end card.
- **Look:** app ground, browser and phone frames, a fixed lime progress bar.
- **Sound:** voiceover leads; light bed under it; clicks only.
