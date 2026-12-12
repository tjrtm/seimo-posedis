"""Smear mask for the photo skin detail (skin_photo_smear.png).

The photo detail maps (transfer_photo_skin.py) are resampled from the
MakeHuman texture layout; where that layout has few texels for a region of
the ICT atlas (eyelids, brows, the sides of the nose, ears) the nearest-texel
transfer magnifies the source and its detail turns into parallel streaks.
All eight maps share that projection, so the streaks sit in the same places.

Streaks are detected as strongly oriented structure (structure-tensor
coherence) in the *young* maps, whose sources carry no wrinkles: there,
coherent structure can only come from the resampling. The mask is the mean
coherence of the four young maps, minus the coherence natural pore texture
has, smoothed, stored in the red channel (0 = clean detail, 1 = smeared) of
a 1024x512 PNG. skin_material.js fades the photo detail by it.

Usage:
    python3 tools/face_assets/build_photo_smear.py [face_assets_dir]
Needs numpy, scipy and Pillow.
"""

import os
import sys

import numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter, sobel

HERE = os.path.dirname(os.path.abspath(__file__))
ASSETS = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, '..', '..', 'public', 'legacy', 'face_assets')
YOUNG = ['skin_photo_f_young1', 'skin_photo_f_young2', 'skin_photo_m_young1', 'skin_photo_m_young2']
OUT_SIZE = (1024, 512)
LO, HI = 0.55, 0.8                          # coherence: natural texture .. clear streak


def coherence(path):
    rgb = np.asarray(Image.open(path).convert('RGB'), dtype=np.float32) / 255.0 - 0.5
    lum = rgb @ np.array([0.3, 0.55, 0.15], dtype=np.float32)
    lum = gaussian_filter(lum, 1.0)
    gx = sobel(lum, axis=1)
    gy = sobel(lum, axis=0)
    s = 5.0                                     # integration scale (px of 2048)
    jxx = gaussian_filter(gx * gx, s)
    jyy = gaussian_filter(gy * gy, s)
    jxy = gaussian_filter(gx * gy, s)
    tr = jxx + jyy
    disc = np.sqrt((jxx - jyy) ** 2 + 4.0 * jxy * jxy)
    coh = disc / np.maximum(tr, 1e-6)          # 0 isotropic .. 1 one direction
    # Flat (neutral) texels carry no detail to smear.
    energy = np.sqrt(tr)
    coh *= np.clip(energy / (np.percentile(energy, 60) + 1e-6), 0.0, 1.0)
    return coh


def main():
    cohs = [coherence(os.path.join(ASSETS, stem + '.jpg')) for stem in YOUNG]
    c = np.mean(cohs, axis=0)
    # Natural pores give a coherence floor of ~0.25-0.35; keep only clear streaks.
    print("coh pct", [round(float(np.percentile(c[c > 0.01], q)), 3) for q in (25, 50, 75, 90, 95, 98)])
    m = np.clip((c - LO) / (HI - LO), 0.0, 1.0)
    m = gaussian_filter(m, 6.0)
    m = np.clip(m * 1.6, 0.0, 1.0)
    img = Image.fromarray((m * 255).astype(np.uint8), 'L').resize(OUT_SIZE, Image.LANCZOS)
    out = os.path.join(ASSETS, 'skin_photo_smear.png')
    img.save(out, optimize=True)
    print('wrote', out, 'mean', float(m.mean()), 'p95', float(np.percentile(m, 95)))


if __name__ == '__main__':
    main()
