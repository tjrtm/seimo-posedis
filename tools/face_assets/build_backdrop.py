"""Paint the out-of-focus parliament chamber plate used behind the speaker.

Entirely procedural (no photographs). A small perspective painter lays out
the plenary hall as seen from a member's seat on an ~85 mm lens: curved tiers
of light-wood desks rising away from the camera, blue-grey chairs, seated
members (dark suits, shirts, heads), the panelled back wall with the visitors'
gallery and its downlights. Shapes are shaded with the same warm key from the
upper left as the speaker, rendered in linear light with HDR practicals, then
defocused with a disc (bokeh) kernel sized for an 85 mm f/2.8 lens focused at
1.6 m. Deterministic output.

Usage:
    python3 -I tools/face_assets/build_backdrop.py public/legacy/face_assets
"""

import math
import os
import sys

import numpy as np
from PIL import Image, ImageDraw

W, H = 2048, 1152
SS = 1                      # painter supersampling (blur hides aliasing)
RNG = np.random.default_rng(1990)

# Camera: seated eye height, pitched up slightly, ~32 deg horizontal FOV.
CAM = np.array([0.0, 1.22, 0.0])
PITCH = math.radians(5.5)
HFOV = math.radians(32)
FOCAL = (W / 2) / math.tan(HFOV / 2)
KEY = np.array([-0.55, 0.62, -0.56])          # light travelling direction reversed (towards light)
KEY = KEY / np.linalg.norm(KEY)


def srgb_to_linear(c):
    c = np.asarray(c, dtype=np.float64) / 255.0
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def project(p):
    """World (x right, y up, z forward) -> pixel (u, v) and depth."""
    d = np.asarray(p, dtype=np.float64) - CAM
    cy, sy = math.cos(PITCH), math.sin(PITCH)
    y = d[1] * cy - d[2] * sy
    z = d[1] * sy + d[2] * cy
    if z <= 0.05:
        return None
    return (W / 2 + FOCAL * d[0] / z, H / 2 - FOCAL * y / z, z)


class Painter:
    """Painter's algorithm over linear-light float layers (R, G, B via PIL 'F')."""

    def __init__(self):
        self.items = []

    def quad(self, pts, colour, normal, emissive=0.0, depth_bias=0.0):
        self.items.append(('poly', pts, np.asarray(colour), np.asarray(normal, dtype=np.float64), emissive, depth_bias))

    def ellipse(self, centre, rx, ry, colour, normal=(0, 0, -1), emissive=0.0, depth_bias=0.0):
        self.items.append(('ell', centre, rx, ry, np.asarray(colour), np.asarray(normal, dtype=np.float64), emissive, depth_bias))

    def render(self):
        layers = [Image.new('F', (W * SS, H * SS), 0.0) for _ in range(3)]
        draws = [ImageDraw.Draw(l) for l in layers]
        resolved = []
        for it in self.items:
            if it[0] == 'poly':
                _, pts, col, nrm, emi, bias = it
                proj = [project(p) for p in pts]
                if any(p is None for p in proj):
                    continue
                depth = sum(p[2] for p in proj) / len(proj) + bias
                resolved.append((depth, 'poly', [(p[0] * SS, p[1] * SS) for p in proj], self.shade(col, nrm, emi, depth)))
            else:
                _, c, rx, ry, col, nrm, emi, bias = it
                pc = project(c)
                if pc is None:
                    continue
                s = FOCAL / pc[2]
                box = [(pc[0] - rx * s) * SS, (pc[1] - ry * s) * SS, (pc[0] + rx * s) * SS, (pc[1] + ry * s) * SS]
                resolved.append((pc[2] + bias, 'ell', box, self.shade(col, nrm, emi, pc[2])))
        resolved.sort(key=lambda r: -r[0])
        for _, kind, geom, rgb in resolved:
            for k in range(3):
                if kind == 'poly':
                    draws[k].polygon(geom, fill=float(rgb[k]))
                else:
                    draws[k].ellipse(geom, fill=float(rgb[k]))
        arr = np.stack([np.asarray(l, dtype=np.float32) for l in layers], axis=-1)
        if SS > 1:
            arr = arr.reshape(H, SS, W, SS, 3).mean(axis=(1, 3))
        return arr

    @staticmethod
    def shade(col, nrm, emi, depth):
        n = nrm / (np.linalg.norm(nrm) + 1e-9)
        lambert = max(0.0, float(np.dot(n, KEY)))
        sky = 0.5 + 0.5 * n[1]
        light = 0.32 + 1.05 * lambert + 0.25 * sky
        # Gentle falloff of the hall lighting with distance (atmosphere/exposure).
        fall = 1.0 / (1.0 + 0.035 * depth)
        haze = 1.0 - math.exp(-depth * 0.018)
        c = col * light * fall + emi
        return c * (1 - haze * 0.35) + np.array([0.11, 0.1, 0.095]) * haze * 0.35


def build_scene(p):
    wood = srgb_to_linear([186, 146, 102])
    wood_dark = srgb_to_linear([132, 98, 66])
    wood_top = srgb_to_linear([205, 170, 126])
    chair = srgb_to_linear([58, 70, 92])
    floor = srgb_to_linear([92, 64, 52])
    suits = [srgb_to_linear(c) for c in ([30, 34, 44], [42, 44, 48], [24, 28, 40], [60, 62, 68], [70, 52, 48], [34, 52, 70], [90, 40, 46])]
    shirts = [srgb_to_linear(c) for c in ([230, 230, 226], [196, 210, 228], [236, 224, 214])]
    skins = [srgb_to_linear(c) for c in ([226, 178, 150], [214, 164, 134], [196, 146, 116], [232, 190, 164])]
    hairs = [srgb_to_linear(c) for c in ([50, 36, 28], [90, 70, 52], [140, 130, 120], [30, 24, 20], [160, 140, 110])]
    # Hall centre behind the camera: rows are arcs facing the presidium.
    cz = -7.0
    r0 = 12.6
    back_r = r0 + 14 * 1.12 + 1.6
    # Back wall: vertical light-wood panels with shadow gaps, gallery above.
    for i in range(-26, 27):
        a0, a1 = i * 0.03, (i + 1) * 0.03
        x0, z0 = back_r * math.sin(a0), cz + back_r * math.cos(a0)
        x1, z1 = back_r * math.sin(a1), cz + back_r * math.cos(a1)
        nrm = (-math.sin((a0 + a1) / 2), 0, -math.cos((a0 + a1) / 2))
        tint = 0.9 + 0.12 * RNG.random()
        p.quad([(x0, 0, z0), (x1, 0, z1), (x1, 5.4, z1), (x0, 5.4, z0)], wood * tint * 0.78, nrm)
        # Shadow gap between panels.
        p.quad([(x1 - 0.03, 0, z1), (x1, 0, z1), (x1, 5.4, z1), (x1 - 0.03, 5.4, z1)], wood_dark * 0.4, nrm, depth_bias=-0.01)
        # Gallery parapet and dark recess with visitors.
        p.quad([(x0, 5.4, z0), (x1, 5.4, z1), (x1, 6.25, z1), (x0, 6.25, z0)], wood_top * 0.95, (nrm[0], 0.1, nrm[2]), depth_bias=-0.02)
        p.quad([(x0, 6.25, z0 + 0.6), (x1, 6.25, z1 + 0.6), (x1, 8.6, z1 + 0.6), (x0, 8.6, z0 + 0.6)], srgb_to_linear([40, 34, 32]), nrm, depth_bias=0.5)
        if RNG.random() < 0.55:
            xm, zm = (x0 + x1) / 2, (z0 + z1) / 2 + 0.4
            p.ellipse((xm, 6.55, zm), 0.13, 0.16, skins[RNG.integers(len(skins))] * 0.55, depth_bias=0.1)
            p.ellipse((xm, 6.25, zm), 0.24, 0.2, suits[RNG.integers(len(suits))] * 0.7, depth_bias=0.12)
        # Downlights under the gallery soffit (bokeh sources).
        if i % 3 == 0:
            p.ellipse(((x0 + x1) / 2, 6.3, (z0 + z1) / 2 - 0.25), 0.07, 0.035, np.zeros(3), emissive=np.array([6.0, 4.8, 3.4]), depth_bias=-0.3)
    # Large tricolour drape and the state emblem panel at the far left (cropped, abstract).
    for k, col in enumerate(([253, 185, 19], [0, 106, 68], [193, 39, 45])):
        c = srgb_to_linear(col) * 0.62
        a = -0.62
        x, z = (back_r - 0.4) * math.sin(a), cz + (back_r - 0.4) * math.cos(a)
        p.quad([(x - 0.7, 4.6 - k * 0.55, z), (x + 0.7, 4.6 - k * 0.55, z), (x + 0.7, 4.05 - k * 0.55, z), (x - 0.7, 4.05 - k * 0.55, z)], c, (0.4, 0, -1))
    # Tiers of desks.
    for row in range(14, -1, -1):
        r = r0 + row * 1.12
        h = row * 0.21
        # Riser / floor of this tier.
        for i in range(-30, 31):
            a0, a1 = i * 0.028, (i + 1) * 0.028
            pts = [(r * math.sin(a0), h, cz + r * math.cos(a0)), (r * math.sin(a1), h, cz + r * math.cos(a1)),
                   ((r + 1.12) * math.sin(a1), h, cz + (r + 1.12) * math.cos(a1)), ((r + 1.12) * math.sin(a0), h, cz + (r + 1.12) * math.cos(a0))]
            p.quad(pts, floor, (0, 1, 0), depth_bias=0.6)
        seat_w = 0.78
        n_seats = int(r * 1.6 / seat_w)
        for s in range(-n_seats // 2, n_seats // 2):
            if (s + 2) % 9 == 0:
                continue                                   # aisle
            a = (s + 0.5) * seat_w / r
            a0, a1 = a - 0.36 / r, a + 0.36 / r
            nrm = (-math.sin(a), 0, -math.cos(a))
            def at(rr, ang, y):
                return (rr * math.sin(ang), y, cz + rr * math.cos(ang))
            # Chair back behind the desk.
            occupied = RNG.random() < 0.46
            rc = r + 0.7
            p.quad([at(rc, a0 + 0.04 / r, h + 0.45), at(rc, a1 - 0.04 / r, h + 0.45), at(rc, a1 - 0.06 / r, h + 1.18), at(rc, a0 + 0.06 / r, h + 1.18)], chair, nrm)
            if occupied:
                suit = suits[RNG.integers(len(suits))]
                cx_, cz_ = rc - 0.18, a + (RNG.random() - 0.5) * 0.3 / r
                bx, bz = (rc - 0.2) * math.sin(cz_), cz + (rc - 0.2) * math.cos(cz_)
                p.ellipse((bx, h + 1.02, bz), 0.24, 0.3, suit, depth_bias=-0.05)
                p.ellipse((bx, h + 1.2, bz - 0.05), 0.035, 0.06, shirts[RNG.integers(len(shirts))] * 0.8, depth_bias=-0.07)
                hy = h + 1.4 + RNG.normal(0, 0.045)
                p.ellipse((bx, hy, bz), 0.105, 0.13, skins[RNG.integers(len(skins))], normal=(-0.35, 0.2, -1), depth_bias=-0.06)
                if RNG.random() < 0.9:
                    p.ellipse((bx, hy + 0.05, bz + 0.02), 0.112, 0.09, hairs[RNG.integers(len(hairs))], normal=(0, 1, -0.3), depth_bias=-0.065)
            # Desk: front panel, top, and the back of a monitor.
            p.quad([at(r, a0, h), at(r, a1, h), at(r, a1, h + 0.76), at(r, a0, h + 0.76)], wood * (0.92 + 0.1 * RNG.random()), nrm, depth_bias=-0.2)
            p.quad([at(r, a0, h + 0.76), at(r, a1, h + 0.76), at(r + 0.5, a1, h + 0.78), at(r + 0.5, a0, h + 0.78)], wood_top, (0, 1, 0), depth_bias=-0.15)
            if RNG.random() < 0.85:
                am = a + 0.12 / r
                p.quad([at(r + 0.25, am - 0.2 / r, h + 0.8), at(r + 0.25, am + 0.2 / r, h + 0.8), at(r + 0.25, am + 0.2 / r, h + 1.08), at(r + 0.25, am - 0.2 / r, h + 1.08)],
                       srgb_to_linear([46, 48, 52]), nrm, depth_bias=-0.25)
            # Specular glint on the desk edge (small HDR highlight).
            if RNG.random() < 0.22:
                p.ellipse(at(r - 0.01, a, h + 0.77), 0.03, 0.008, np.zeros(3), emissive=np.array([2.4, 2.0, 1.6]), depth_bias=-0.3)
            # Microphone light: some members are speaking (red ring), rare.
            if RNG.random() < 0.03:
                p.ellipse(at(r + 0.1, a - 0.2 / r, h + 0.95), 0.012, 0.012, np.zeros(3), emissive=np.array([5.0, 0.6, 0.4]), depth_bias=-0.35)


def disc_kernel(radius, softness=2.0):
    size = int(radius * 2 + softness * 4 + 3) | 1
    c = size // 2
    yy, xx = np.mgrid[0:size, 0:size]
    d = np.hypot(xx - c, yy - c)
    # Slightly brighter rim (cat's-eye/onion-ring free, gentle edge bias).
    k = np.clip((radius - d) / softness + 0.5, 0, 1) * (0.85 + 0.15 * np.clip(d / radius, 0, 1))
    return k / k.sum()


def fft_convolve(img, kernel):
    kh, kw = kernel.shape
    ph, pw = img.shape[0] + kh, img.shape[1] + kw
    out = np.empty_like(img)
    kf = np.fft.rfft2(kernel, s=(ph, pw))
    for ch in range(img.shape[2]):
        padded = np.pad(img[..., ch], ((kh // 2, kh - kh // 2), (kw // 2, kw - kw // 2)), mode='edge')
        res = np.fft.irfft2(np.fft.rfft2(padded, s=(ph, pw)) * kf, s=(ph, pw))
        out[..., ch] = res[kh - 1:kh - 1 + img.shape[0], kw - 1:kw - 1 + img.shape[1]]
    return out


def main():
    out_dir = sys.argv[1]
    p = Painter()
    build_scene(p)
    lin = p.render()
    # Sky-lit hall: soft warm light from the upper left, slightly darker corners.
    yy, xx = np.mgrid[0:H, 0:W]
    grad = 0.85 + 0.25 * np.clip(1 - xx / W, 0, 1) * np.clip(1 - yy / H * 0.8, 0, 1)
    lin *= grad[..., None]
    # Defocus: 85 mm, f/2.8, focus 1.6 m -> ~4.5 % of the frame width blur disc.
    blur = disc_kernel(radius=W * 0.021, softness=2.5)
    lin = fft_convolve(lin, blur)
    # Mild veiling glare and lens vignetting.
    glare = fft_convolve(np.clip(lin - 1.0, 0, None), disc_kernel(radius=W * 0.06, softness=20))
    lin = lin + glare * 0.25
    vig = 1 - 0.28 * (((xx - W / 2) / (W / 2)) ** 2 * 0.6 + ((yy - H * 0.45) / (H / 2)) ** 2 * 0.4)
    lin *= vig[..., None]
    # Exposure: background roughly a stop under the speaker.
    lin *= 0.62
    srgb = np.where(lin <= 0.0031308, lin * 12.92, 1.055 * np.power(np.clip(lin, 0, None), 1 / 2.4) - 0.055)
    srgb = np.clip(srgb, 0, 1) * 255
    srgb += RNG.normal(0, 1.0, srgb.shape)
    Image.fromarray(np.clip(srgb, 0, 255).astype(np.uint8)).save(os.path.join(out_dir, 'backdrop.jpg'), quality=90)
    print('backdrop written')


if __name__ == '__main__':
    main()
