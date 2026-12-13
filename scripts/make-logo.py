#!/usr/bin/env python3
"""
Generate the anyqr logo set.

The shipped icon (app/app/icon.png) is a black lowercase "a" on a warm
yellow square. Comparing its glyph against the system fonts gives Helvetica
Bold at an intersection-over-union of 0.99 — it IS Helvetica Bold — which
means the mark can be redrawn at any size from the outline instead of
upscaling a 512px raster and smearing the edges.

Everything is measured from the original rather than chosen afresh, so the
regenerated icon is the same mark:

    canvas      flat square, no rounded corners
    background  #fdea26
    ink         #0a0a0a
    glyph       centred, 248/512 of the canvas tall

A note on the yellow. The app's CSS accent is #c6ff00, an electric lime,
and the icon is #fdea26, a warmer yellow. They are not the same colour.
The icon is what ships and what people have seen, so it wins here; worth
reconciling one day, and worth knowing before anyone colour-matches a
slide to the wrong one.

Usage:  python3 scripts/make-logo.py  [outdir]        (default: brand/)
"""
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

YELLOW = (253, 234, 38, 255)
INK = (10, 10, 10, 255)
WHITE = (255, 255, 255, 255)
FONT = "/System/Library/Fonts/Helvetica.ttc"
FONT_INDEX = 1  # Bold

# Measured from app/app/icon.png: a 248px glyph on a 512px canvas.
GLYPH_RATIO = 248 / 512


def fitted_font(text: str, target_h: int) -> ImageFont.FreeTypeFont:
    """A font sized so `text` inks exactly `target_h` pixels tall."""
    probe = 200
    f = ImageFont.truetype(FONT, probe, index=FONT_INDEX)
    box = f.getbbox(text)
    h = box[3] - box[1]
    return ImageFont.truetype(
        FONT, max(1, round(probe * target_h / h)), index=FONT_INDEX
    )


def draw_centred(size: tuple[int, int], text: str, font, fill) -> Image.Image:
    """Text centred on its INK bounds, not on its typographic metrics.

    Centring by metrics leaves a lowercase glyph sitting visibly high,
    because the box includes room for ascenders the letter does not use.
    """
    im = Image.new("RGBA", size, (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    l, t, r, b = d.textbbox((0, 0), text, font=font)
    d.text(
        ((size[0] - (r - l)) / 2 - l, (size[1] - (b - t)) / 2 - t),
        text,
        font=font,
        fill=fill,
    )
    return im


def icon(size: int, bg=YELLOW, ink=INK) -> Image.Image:
    im = Image.new("RGBA", (size, size), bg)
    font = fitted_font("a", round(size * GLYPH_RATIO))
    im.alpha_composite(draw_centred((size, size), "a", font, ink))
    return im


def wordmark(height: int, colour=INK, pad_ratio=0.25) -> Image.Image:
    """The word, trimmed to its ink with a little breathing room."""
    font = fitted_font("anyqr", height)
    canvas = (height * 8, height * 4)
    im = draw_centred(canvas, "anyqr", font, colour)
    box = im.getbbox()
    if box is None:
        raise RuntimeError("the wordmark rendered empty")
    pad = round(height * pad_ratio)
    return im.crop(
        (box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad)
    )


def lockup(height: int, colour=INK) -> Image.Image:
    """Icon beside the word, sharing a baseline.

    Both halves are the same letterform, so the word is sized by its "a"
    and sat on the same baseline as the icon's "a". Centring the word's
    ink box instead would push it upward, because that box includes the
    descenders of y and q while the icon's "a" has none — the two would
    look misaligned even though the numbers agreed.
    """
    mark = icon(height)
    a_icon = round(height * GLYPH_RATIO)
    font = fitted_font("a", round(a_icon * 0.62))

    probe = ImageDraw.Draw(Image.new("RGBA", (1, 1)))
    # Relative to the left end of the baseline: `top` is negative, and
    # `bottom` is positive wherever a descender drops below it.
    left, top, right, bottom = probe.textbbox((0, 0), "anyqr", font=font, anchor="ls")

    gap = round(height * 0.22)
    pad = round(height * 0.12)
    baseline = (height + a_icon) // 2

    word_x = mark.width + gap
    w = word_x + (right - left) + pad
    # Room for a descender that falls past the icon's lower edge.
    h = max(height, baseline + bottom + pad)

    im = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    im.alpha_composite(mark, (0, 0))
    ImageDraw.Draw(im).text(
        (word_x - left, baseline), "anyqr", font=font, fill=colour, anchor="ls"
    )
    return im


def main() -> None:
    out = Path(sys.argv[1] if len(sys.argv) > 1 else "brand")
    out.mkdir(parents=True, exist_ok=True)
    made = []

    def save(im: Image.Image, name: str) -> None:
        p = out / name
        im.save(p)
        made.append((name, im.size, p.stat().st_size))

    for s in (1024, 512, 256, 128, 64, 32):
        save(icon(s), f"anyqr-icon-{s}.png")

    # Transparent: the glyph alone, for placing on any background.
    for s in (1024, 512):
        save(icon(s, bg=(0, 0, 0, 0)), f"anyqr-icon-transparent-{s}.png")

    # Reversed: yellow glyph on ink, for dark layouts.
    save(icon(1024, bg=INK, ink=YELLOW), "anyqr-icon-dark-1024.png")

    save(wordmark(256), "anyqr-wordmark-black.png")
    save(wordmark(256, WHITE), "anyqr-wordmark-white.png")
    save(wordmark(256, YELLOW), "anyqr-wordmark-yellow.png")

    save(lockup(256), "anyqr-lockup-black.png")
    save(lockup(256, WHITE), "anyqr-lockup-white.png")

    width = max(len(n) for n, _, _ in made)
    for n, sz, b in made:
        print(f"  {n:<{width}}  {sz[0]:>5}x{sz[1]:<5}  {b/1024:6.1f} KB")
    print(f"\n{len(made)} files in {out}/")


if __name__ == "__main__":
    main()
