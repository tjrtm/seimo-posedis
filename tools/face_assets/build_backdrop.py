"""Paint the out-of-focus parliament chamber plate used behind the speaker.

Entirely procedural (no photographs): curved tiers of wooden desks with
monitor glows, wood panelling, ceiling practicals rendered as bokeh discs,
then a lens-like blur. Deterministic output.

Usage:
    python3 -I tools/face_assets/build_backdrop.py public/legacy/face_assets
"""

import math
import os
import sys

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

W, H = 2048, 1152
RNG = np.random.default_rng(1990)


def lin(c):
    return tuple(int(v) for v in c)


def main():
    out_dir = sys.argv[1]
    img = Image.new('RGB', (W, H), (30, 26, 24))
    d = ImageDraw.Draw(img)

    # Back wall: vertical warm wood panelling with gradient lighting.
    for x in range(0, W, 64):
        shade = 0.75 + 0.25 * math.sin(x / W * math.pi) + RNG.normal(0, 0.03)
        base = np.array([120, 86, 58]) * shade
        d.rectangle([x, 0, x + 60, int(H * 0.62)], fill=lin(base))
        d.rectangle([x + 60, 0, x + 64, int(H * 0.62)], fill=lin(base * 0.55))
    # Upper gallery band and darker ceiling.
    d.rectangle([0, 0, W, int(H * 0.16)], fill=(42, 38, 40))
    d.rectangle([0, int(H * 0.16), W, int(H * 0.2)], fill=(150, 118, 84))
    # Central presidium wall: cooler, slightly darker panel behind the speaker.
    d.rectangle([int(W * 0.33), int(H * 0.2), int(W * 0.67), int(H * 0.6)], fill=(70, 74, 86))
    d.rectangle([int(W * 0.36), int(H * 0.24), int(W * 0.64), int(H * 0.56)], fill=(58, 62, 74))
    # Flags / banner colours (abstract tricolour-ish vertical drapes at the sides).
    for fx, col in ((0.27, (150, 120, 40)), (0.285, (40, 90, 60)), (0.3, (120, 40, 40)),
                    (0.7, (150, 120, 40)), (0.715, (40, 90, 60)), (0.73, (120, 40, 40))):
        d.rectangle([int(W * fx), int(H * 0.22), int(W * fx) + 26, int(H * 0.58)], fill=col)

    # Curved tiers of desks (amphitheatre) in the lower half.
    for tier in range(7):
        y0 = H * (0.6 + tier * 0.065)
        curve = 0.05 + tier * 0.012
        pts_top = []
        pts_bot = []
        for i in range(0, W + 1, 16):
            u = (i / W - 0.5) * 2
            yy = y0 - curve * H * (1 - u * u)
            pts_top.append((i, yy))
            pts_bot.append((i, yy + H * 0.05))
        wood = np.array([150, 108, 70]) * (0.75 + 0.05 * tier)
        d.polygon(pts_top + pts_bot[::-1], fill=lin(wood))
        d.line(pts_top, fill=lin(wood * 1.25), width=4)
        # Seat backs (blue-grey) and monitor glows along the tier.
        for i in range(40, W, 110 + tier * 8):
            u = (i / W - 0.5) * 2
            yy = y0 - curve * H * (1 - u * u)
            d.ellipse([i - 26, yy - 40, i + 26, yy + 6], fill=(52, 62, 84))
            glow = (120 + RNG.integers(0, 60), 150 + RNG.integers(0, 60), 190 + RNG.integers(0, 40))
            d.rectangle([i + 30, yy - 18, i + 52, yy - 4], fill=lin(glow))

    arr = np.asarray(img).astype(np.float32) / 255.0
    # Ceiling practicals as bright bokeh discs (added in linear light).
    linear = arr ** 2.2
    yy, xx = np.mgrid[0:H, 0:W]
    for i in range(26):
        cx = RNG.uniform(0, W)
        cy = RNG.uniform(H * 0.03, H * 0.18)
        r = RNG.uniform(22, 46)
        disc = np.clip((r - np.hypot(xx - cx, yy - cy)) / 3.0, 0, 1)
        linear += disc[..., None] * np.array([1.6, 1.3, 0.9]) * RNG.uniform(0.4, 1.0)
    # Window light from the left.
    linear += (np.clip(1 - xx / (W * 0.35), 0, 1) ** 2 * 0.12)[..., None] * np.array([0.8, 0.85, 1.0])
    arr = np.clip(linear, 0, 4) ** (1 / 2.2)
    img = Image.fromarray(np.clip(arr * 255, 0, 255).astype(np.uint8))
    # Shallow depth of field: strong blur, then gentle desaturation and grain.
    img = img.filter(ImageFilter.GaussianBlur(26)).filter(ImageFilter.GaussianBlur(10))
    arr = np.asarray(img).astype(np.float32)
    grey = arr.mean(axis=2, keepdims=True)
    arr = grey + (arr - grey) * 0.8
    arr += RNG.normal(0, 1.2, arr.shape)
    Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8)).save(os.path.join(out_dir, 'backdrop.jpg'), quality=88)
    print('backdrop written')


if __name__ == '__main__':
    main()
