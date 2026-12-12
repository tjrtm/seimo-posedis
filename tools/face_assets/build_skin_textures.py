"""Procedurally synthesise the skin texture set for the ICT head topology.

Every map is computed from the neutral head's 3D surface (rasterised into the
2:1 skin atlas used by ict_head.bin), so no photographs or scans of real people
are involved. Per-speaker variation (skin tone, age, stubble, brows, scalp
hair) is applied at runtime from these masks.

Usage (after build_head_mesh.py):
    python3 -I tools/face_assets/build_skin_textures.py public/legacy/face_assets

Outputs (PNG, linear data unless noted):
    skin_maps.png     R redness, G lip vermilion, B brow field, A beard field
    skin_maps2.png    R scalp field, G oiliness, B periorbital, A mottling noise
    skin_normal.png   RGB macro normal (tangent space, +Y = +v), A age-wrinkle height
    skin_micro.png    tiling 512^2: RGB pore/micro-relief normal, A cavity
"""

import json
import math
import os
import sys

import numpy as np
from PIL import Image

W, H = 2048, 1024
RNG = np.random.default_rng(20261211)


def load_asset(out_dir):
    with open(os.path.join(out_dir, 'ict_head.json'), 'r', encoding='utf-8') as handle:
        meta = json.load(handle)
    with open(os.path.join(out_dir, 'ict_head.bin'), 'rb') as handle:
        blob = handle.read()
    n = meta['vertexCount']
    lay = meta['layout']
    pos = np.frombuffer(blob, np.float32, n * 3, lay['positions']).reshape(-1, 3).astype(np.float64) * 100.0
    nrm = np.frombuffer(blob, np.float32, n * 3, lay['normals']).reshape(-1, 3).astype(np.float64)
    uv = np.frombuffer(blob, np.float32, n * 2, lay['uvs']).reshape(-1, 2).astype(np.float64)
    part = np.frombuffer(blob, np.uint8, n, lay['part'])
    idx = np.frombuffer(blob, np.uint32, meta['indexCount'], lay['indices']).reshape(-1, 3)
    skin_group = meta['groups'][0]
    tris = idx[skin_group['start'] // 3:(skin_group['start'] + skin_group['count']) // 3]
    src = np.frombuffer(blob, np.uint32, n, lay['source'])
    landmarks = np.zeros((68, 3))
    lookup = {}
    for r, s in enumerate(src):
        lookup.setdefault(int(s), r)
    for i, lm in enumerate(meta['landmarks']):
        landmarks[i] = pos[lookup[lm]]
    return pos, nrm, uv, part, tris, landmarks


def rasterize(pos, nrm, uv, part, tris):
    """Rasterise per-vertex attributes into the atlas (position, normal, part)."""
    P = np.zeros((H, W, 3))
    N = np.zeros((H, W, 3))
    K = np.full((H, W), -1, dtype=np.int16)
    px = uv[:, 0] * W - 0.5
    py = (1.0 - uv[:, 1]) * H - 0.5
    for a, b, c in tris:
        xs = (px[a], px[b], px[c])
        ys = (py[a], py[b], py[c])
        x0, x1 = int(math.floor(min(xs))), int(math.ceil(max(xs)))
        y0, y1 = int(math.floor(min(ys))), int(math.ceil(max(ys)))
        x0, y0 = max(x0, 0), max(y0, 0)
        x1, y1 = min(x1, W - 1), min(y1, H - 1)
        if x1 < x0 or y1 < y0:
            continue
        gx, gy = np.meshgrid(np.arange(x0, x1 + 1), np.arange(y0, y1 + 1))
        det = (ys[1] - ys[2]) * (xs[0] - xs[2]) + (xs[2] - xs[1]) * (ys[0] - ys[2])
        if abs(det) < 1e-12:
            continue
        l0 = ((ys[1] - ys[2]) * (gx - xs[2]) + (xs[2] - xs[1]) * (gy - ys[2])) / det
        l1 = ((ys[2] - ys[0]) * (gx - xs[2]) + (xs[0] - xs[2]) * (gy - ys[2])) / det
        l2 = 1.0 - l0 - l1
        eps = -0.02
        inside = (l0 >= eps) & (l1 >= eps) & (l2 >= eps)
        if not inside.any():
            continue
        yy, xx = gy[inside], gx[inside]
        w0, w1, w2 = l0[inside, None], l1[inside, None], l2[inside, None]
        P[yy, xx] = w0 * pos[a] + w1 * pos[b] + w2 * pos[c]
        N[yy, xx] = w0 * nrm[a] + w1 * nrm[b] + w2 * nrm[c]
        K[yy, xx] = part[a]
    valid = K >= 0
    # Dilate into gutters so mip-mapping does not bleed black across seams.
    for _ in range(12):
        grow = ~valid
        if not grow.any():
            break
        acc_p = np.zeros_like(P)
        acc_n = np.zeros_like(N)
        cnt = np.zeros((H, W))
        for dy, dx in ((0, 1), (0, -1), (1, 0), (-1, 0)):
            sv = np.roll(valid, (dy, dx), axis=(0, 1))
            acc_p += np.roll(P, (dy, dx), axis=(0, 1)) * sv[..., None]
            acc_n += np.roll(N, (dy, dx), axis=(0, 1)) * sv[..., None]
            cnt += sv
        fill = grow & (cnt > 0)
        P[fill] = acc_p[fill] / cnt[fill, None]
        N[fill] = acc_n[fill] / cnt[fill, None]
        K[fill] = 0
        valid = valid | fill
    N /= np.maximum(np.linalg.norm(N, axis=2, keepdims=True), 1e-6)
    return P, N, K


# ---------------------------------------------------------------- noise ----
def value_noise3(p, freq, seed):
    """Smooth 3D value noise sampled at points p (..., 3)."""
    rng = np.random.default_rng(seed)
    table = rng.random(4096)
    q = p * freq
    i = np.floor(q).astype(np.int64)
    f = q - i
    f = f * f * (3 - 2 * f)

    def h(ix, iy, iz):
        return table[(ix * 73856093 ^ iy * 19349663 ^ iz * 83492791) & 4095]

    out = 0
    for dx in (0, 1):
        for dy in (0, 1):
            for dz in (0, 1):
                wx = f[..., 0] if dx else 1 - f[..., 0]
                wy = f[..., 1] if dy else 1 - f[..., 1]
                wz = f[..., 2] if dz else 1 - f[..., 2]
                out = out + wx * wy * wz * h(i[..., 0] + dx, i[..., 1] + dy, i[..., 2] + dz)
    return out


def fbm3(p, base_freq, octaves, seed):
    total = 0
    amp = 0.5
    norm = 0
    for o in range(octaves):
        total = total + amp * value_noise3(p, base_freq * (2 ** o), seed + o * 17)
        norm += amp
        amp *= 0.5
    return total / norm


def smoothstep(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def gauss(p, centre, radius):
    d2 = ((p - np.asarray(centre)) ** 2).sum(axis=-1)
    return np.exp(-d2 / (2 * radius * radius))


def seg_distance(p, a, b):
    a = np.asarray(a, dtype=np.float64)
    b = np.asarray(b, dtype=np.float64)
    ab = b - a
    t = np.clip(((p - a) * ab).sum(-1) / max((ab * ab).sum(), 1e-9), 0, 1)
    closest = a + t[..., None] * ab
    return np.linalg.norm(p - closest, axis=-1), t


def polyline_distance(p, pts):
    best = np.full(p.shape[:-1], np.inf)
    best_t = np.zeros(p.shape[:-1])
    total = len(pts) - 1
    for k in range(total):
        d, t = seg_distance(p, pts[k], pts[k + 1])
        better = d < best
        best = np.where(better, d, best)
        best_t = np.where(better, (k + t) / total, best_t)
    return best, best_t


def point_in_poly_xy(x, y, poly):
    inside = np.zeros(x.shape, dtype=bool)
    n = len(poly)
    for i in range(n):
        x1, y1 = poly[i]
        x2, y2 = poly[(i + 1) % n]
        cond = ((y1 > y) != (y2 > y)) & (x < (x2 - x1) * (y - y1) / (y2 - y1 + 1e-12) + x1)
        inside ^= cond
    return inside


def poly_edge_distance_xy(x, y, poly):
    p = np.stack([x, y, np.zeros_like(x)], axis=-1)
    pts = [(a, b, 0.0) for a, b in poly] + [(poly[0][0], poly[0][1], 0.0)]
    d, _ = polyline_distance(p, pts)
    return d


# ---------------------------------------------------------------- fields ---
def interp_closed(theta, table):
    """Piecewise-linear lookup on |theta| (0..pi)."""
    xs = np.array([t for t, _ in table])
    ys = np.array([v for _, v in table])
    return np.interp(np.abs(theta), xs, ys)


def build_fields(P, N, K, L):
    x, y, z = P[..., 0], P[..., 1], P[..., 2]
    front = smoothstep(-0.1, 0.4, N[..., 2])
    skin = K == 0

    # ---- redness / hemoglobin
    red = np.zeros((H, W))
    for sx in (-1, 1):
        red += 0.85 * gauss(P, (4.3 * sx, -0.3, 9.2), 1.9)
        red += 0.55 * gauss(P, (1.5 * sx, -0.5, 11.0), 0.7)       # alar
        red += 0.45 * gauss(P, (1.75 * sx, 3.2, 9.4), 0.5)        # inner canthus
        red += 0.25 * gauss(P, (3.0 * sx, 4.3, 9.6), 0.9)         # upper lids
    red += 0.75 * gauss(P, (0.0, 0.3, 12.6), 1.3)                 # nose tip
    red += 0.35 * gauss(P, (0.0, -3.4, 11.2), 2.0)                # perioral
    red += 0.25 * gauss(P, (0.0, -7.0, 10.0), 1.6)                # chin
    red += 0.15 * gauss(P, (0.0, 8.5, 10.5), 3.0)                 # forehead
    ears = smoothstep(6.4, 7.4, np.abs(x)) * smoothstep(7.0, 3.0, z) * smoothstep(-2.5, 0.5, y) * smoothstep(7.5, 5.0, y)
    red += 0.75 * ears
    red += 0.2 * smoothstep(-9.0, -13.0, y) * front               # neck
    red *= 0.75 + 0.5 * fbm3(P, 0.9, 3, 11)
    red = np.clip(red, 0, 1)

    # ---- lip vermilion (outer contour 48..59, front view polygon)
    outer = [(L[i, 0], L[i, 1]) for i in range(48, 60)]
    # Push the contour out slightly: Multi-PIE points sit on the vermilion border.
    cx, cy = np.mean([p[0] for p in outer]), np.mean([p[1] for p in outer])
    outer = [(cx + (px - cx) * 1.06, cy + (py - cy) * 1.10) for px, py in outer]
    inside = point_in_poly_xy(x, y, outer) & (z > 9.0)
    edge = poly_edge_distance_xy(x, y, outer)
    lips = np.where(inside, smoothstep(0.0, 0.14, edge), 0.0)
    # Inner mouth lining (texels behind the lips) counts as lip as well.
    inner_lining = (np.abs(x) < 2.6) & (y < -2.2) & (y > -4.8) & (z > 8.5) & (z < 11.3) & ~inside
    lips = np.maximum(lips, np.where(inner_lining & (N[..., 2] < 0.2), 1.0, 0.0) * smoothstep(8.5, 9.6, z))
    lips *= skin

    # ---- brows: distance to an arched polyline per side
    brow = np.zeros((H, W))
    for side in (-1, 1):
        ids = list(range(17, 22)) if side < 0 else list(range(22, 27))[::-1]
        pts = [L[i] + np.array([0, 0.12, 0.0]) for i in ids]   # medial -> lateral
        # Extend slightly at both ends.
        med = pts[-1] + (pts[-1] - pts[-2]) * 0.35
        lat = pts[0] + (pts[0] - pts[1]) * 0.25
        line = [lat] + pts + [med]
        line = line[::-1]   # medial first
        d, t = polyline_distance(P, line)
        half = 0.62 - 0.36 * t                                   # thick medial, thin tail
        val = np.clip(1.0 - d / (2 * half), 0, 1)
        brow = np.maximum(brow, val * front)
    brow *= skin

    # ---- beard field
    ax = np.abs(x)
    cheek_line = np.interp(ax, [0.0, 1.8, 3.2, 4.6, 5.8, 6.6, 7.4], [-1.25, -1.0, -0.6, -0.1, 0.6, 2.6, 3.6])
    upper = smoothstep(0.0, 0.9, cheek_line - y)
    sideburn = smoothstep(5.6, 6.3, ax) * smoothstep(5.6, 3.8, z) * smoothstep(4.8, 3.0, y)
    upper = np.maximum(upper, sideburn)
    # Lower boundary: neck line under the jaw.
    lower = smoothstep(-13.5, -11.0, y)
    behind = smoothstep(1.0, 3.0, z + 0.6 * (y + 6.0))
    under_nose = smoothstep(11.5, 10.4, z + 0.0 * y) * (ax < 2.2) * (y > -1.4)
    beard = upper * lower * behind * (1.0 - under_nose)
    beard *= 1.0 - smoothstep(0.0, 0.5, lips * 2)
    # Keep the cheek-bone area clean near the eyes and the ears out.
    beard *= 1.0 - smoothstep(6.9, 7.6, ax) * smoothstep(3.2, 1.2, z)
    beard *= skin
    beard = np.clip(beard, 0, 1)

    # ---- scalp field (hairline), azimuth around the skull centre
    theta = np.arctan2(x, z - 2.0)
    hairline = interp_closed(theta, [
        (0.00, 11.6), (0.30, 11.3), (0.52, 10.2), (0.70, 9.2), (0.86, 7.6),
        (0.98, 5.4), (1.06, 3.6), (1.16, 3.4), (1.30, 6.4), (1.60, 7.3),
        (1.95, 6.6), (2.20, 1.0), (2.50, -4.4), (math.pi, -6.6)])
    scalp = np.clip(0.5 + (y - hairline) / 3.0, 0, 1)
    scalp *= skin

    # ---- oiliness (T-zone)
    oil = 0.85 * gauss(P, (0, 8.5, 10.6), 2.4) + 0.95 * gauss(P, (0, 1.0, 12.4), 1.6) + 0.6 * gauss(P, (0, -6.8, 10.2), 1.6)
    for sx in (-1, 1):
        oil += 0.35 * gauss(P, (3.6 * sx, 0.5, 9.8), 1.3)
    oil = np.clip(oil, 0, 1) * skin

    # ---- periorbital darkness (below + inner corner)
    peri = np.zeros((H, W))
    for sx in (-1, 1):
        peri += gauss(P, (2.9 * sx, 2.2, 9.2), 0.75) + 0.6 * gauss(P, (1.7 * sx, 2.9, 9.1), 0.5)
        peri += 0.45 * gauss(P, (3.2 * sx, 4.5, 9.3), 0.65)    # upper lid / socket
    peri = np.clip(peri, 0, 1) * skin

    # ---- mottling noise
    mott = fbm3(P, 0.55, 5, 31)
    mott = np.clip((mott - mott[skin].mean()) * 2.2 + 0.5, 0, 1)

    return {
        'red': red, 'lips': lips, 'brow': brow, 'beard': beard,
        'scalp': scalp, 'oil': oil, 'peri': peri, 'mott': mott,
    }


# -------------------------------------------------------------- heights ----
def groove(d, width):
    return np.exp(-(d / width) ** 2)


def build_heights(P, N, K, L, fields):
    """Returns (base_height, age_height) in cm-ish units."""
    x, y, z = P[..., 0], P[..., 1], P[..., 2]
    skin = K == 0
    front = smoothstep(0.0, 0.5, N[..., 2])
    warp = (fbm3(P, 1.3, 3, 71) - 0.5) * 0.35
    base = np.zeros((H, W))
    age = np.zeros((H, W))

    # Upper eyelid crease (always present).
    for side in (-1, 1):
        c = np.array([3.1 * side, 3.55, 8.5])
        rel = P - c
        r = np.sqrt((rel[..., 0] / 1.55) ** 2 + (rel[..., 1] / 1.05) ** 2)
        upper = (rel[..., 1] > -0.1) & (np.abs(rel[..., 0]) < 1.6)
        base -= 0.05 * groove(r - 1.0, 0.07) * upper * front
        # Lower lid line + tear trough (age).
        lower = (rel[..., 1] < 0.0) & (np.abs(rel[..., 0]) < 1.7)
        age -= 0.06 * groove(r - 1.25, 0.11) * lower * front
        age -= 0.05 * groove(r - 1.75, 0.18) * lower * front * smoothstep(1.4, 0.2, np.abs(rel[..., 0] + 0.3 * side))
        # Crow's feet: radial lines from the outer canthus.
        canthus = np.array([4.55 * side, 3.45, 8.55])
        rel2 = P - canthus
        dist = np.hypot(rel2[..., 1], rel2[..., 0])
        ang = np.arctan2(rel2[..., 1], rel2[..., 0] * side)
        lines = 0.5 + 0.5 * np.cos((ang + warp * 0.6) * 9.0)
        mask = smoothstep(0.35, 0.7, dist) * smoothstep(2.3, 1.2, dist) * smoothstep(1.1, 0.4, np.abs(ang)) * (z < 9.2)
        age -= 0.07 * (lines ** 6) * mask

    # Forehead lines (age).
    fh = smoothstep(6.8, 7.6, y) * smoothstep(11.0, 10.0, y) * smoothstep(5.0, 3.5, np.abs(x)) * front
    for k, yl in enumerate((7.65, 8.35, 9.05, 9.75)):
        bend = 0.18 * (x / 4.0) ** 2 + warp * 0.9
        age -= (0.07 - 0.008 * k) * groove(y - yl - bend, 0.09) * fh
    # Glabella "11" lines.
    for sx in (-1, 1):
        d = np.abs(x - 0.55 * sx - 0.08 * (y - 6.0) * sx)
        age -= 0.05 * groove(d, 0.07) * smoothstep(4.9, 5.4, y) * smoothstep(7.2, 6.4, y) * front

    # Nasolabial folds (base shallow, deepens with age) and marionette lines.
    for side in (-1, 1):
        fold = [(1.75 * side, -0.45, 10.9), (2.35 * side, -1.6, 10.6), (2.85 * side, -3.0, 10.1), (3.1 * side, -4.4, 9.6)]
        d, _t = polyline_distance(P, fold)
        base -= 0.06 * groove(d, 0.22)
        age -= 0.16 * groove(d, 0.2) + 0.06 * groove(d - 0.25, 0.3)
        mari = [(2.65 * side, -3.8, 10.0), (2.75 * side, -5.0, 9.6), (2.85 * side, -6.3, 9.1)]
        d2, _ = polyline_distance(P, mari)
        age -= 0.08 * groove(d2, 0.16)
        # Mouth corner crease.
        d3, _ = polyline_distance(P, [(2.45 * side, -3.45, 10.2), (2.75 * side, -3.6, 10.0)])
        base -= 0.03 * groove(d3, 0.1)

    # Mentolabial sulcus (always) and chin dimpling (age).
    base -= 0.07 * groove(y + 5.55 + 0.15 * (x / 2.0) ** 2, 0.28) * smoothstep(2.4, 1.2, np.abs(x)) * front
    age += 0.02 * (fbm3(P, 3.0, 2, 91) - 0.5) * gauss(P, (0, -6.8, 10.3), 1.2)

    # Perioral vertical lip lines (age) on the skin above the upper lip.
    lip_zone = smoothstep(-1.4, -2.0, y) * smoothstep(-2.9, -2.4, y) * smoothstep(2.4, 1.6, np.abs(x)) * (1 - fields['lips'])
    lip_lines = (0.5 + 0.5 * np.cos(x * 9.5 + warp * 3.0)) ** 8
    age -= 0.03 * lip_lines * lip_zone
    # Vermilion vertical striations (always, subtle).
    striae = (0.5 + 0.5 * np.cos(x * 14.0 + warp * 4.0)) ** 4
    base -= 0.012 * striae * fields['lips']
    # Philtrum columns.
    for sx in (-1, 1):
        base += 0.05 * groove(x - 0.42 * sx, 0.18) * smoothstep(-1.2, -1.6, y) * smoothstep(-2.5, -2.1, y) * front

    # Neck rings (age).
    neck = smoothstep(-9.5, -10.5, y) * front
    for yl in (-11.2, -13.0, -14.6):
        age -= 0.07 * groove(y - yl - 0.25 * (x / 5.0) ** 2 + warp, 0.13) * neck

    # General age texture (fine crepiness).
    age -= 0.015 * fbm3(P, 6.0, 3, 101) * skin

    base *= skin
    age *= skin
    return base, age


def height_to_normal(height, P, strength_uv):
    """Tangent-space normal from a height field (cm) using per-texel UV scale."""
    # World-space size of one texel along u and v (cm).
    du = np.linalg.norm(np.roll(P, -1, axis=1) - np.roll(P, 1, axis=1), axis=2) * 0.5
    dv = np.linalg.norm(np.roll(P, -1, axis=0) - np.roll(P, 1, axis=0), axis=2) * 0.5
    du = np.clip(du, 1e-3, 0.2)
    dv = np.clip(dv, 1e-3, 0.2)
    hx = (np.roll(height, -1, axis=1) - np.roll(height, 1, axis=1)) * 0.5 / du
    # Row index grows downward, v grows upward.
    hy = -(np.roll(height, -1, axis=0) - np.roll(height, 1, axis=0)) * 0.5 / dv
    n = np.stack([-hx * strength_uv, -hy * strength_uv, np.ones_like(height)], axis=-1)
    n /= np.linalg.norm(n, axis=2, keepdims=True)
    return n


def blur(img, radius):
    """Separable gaussian blur (edge clamped)."""
    r = max(1, int(math.ceil(radius * 3)))
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / radius) ** 2)
    k /= k.sum()
    pad = np.pad(img, ((0, 0), (r, r)), mode='edge')
    out = sum(k[i] * pad[:, i:i + img.shape[1]] for i in range(2 * r + 1))
    pad = np.pad(out, ((r, r), (0, 0)), mode='edge')
    return sum(k[i] * pad[i:i + img.shape[0], :] for i in range(2 * r + 1))


def build_micro(size=512):
    """Tileable pore + micro-relief height via periodic constructions."""
    yy, xx = np.mgrid[0:size, 0:size] / size
    height = np.zeros((size, size))
    # Pores: random pits with toroidal distance.
    count = 1400
    pts = RNG.random((count, 2))
    radii = 0.0035 + RNG.random(count) * 0.0045
    depth = 0.5 + RNG.random(count) * 0.5
    for (px, py), r, dpt in zip(pts, radii, depth):
        dx = np.abs(xx - px)
        dy = np.abs(yy - py)
        dx = np.minimum(dx, 1 - dx)
        dy = np.minimum(dy, 1 - dy)
        d2 = (dx * dx + dy * dy) / (r * r)
        height -= dpt * np.exp(-d2 * 1.6)
    # Micro relief: band-passed, slightly anisotropic periodic noise (FFT).
    freq = np.fft.fftfreq(size)
    fx, fy = np.meshgrid(freq, freq)
    rad = np.sqrt(fx ** 2 + fy ** 2) * size
    relief = np.zeros((size, size))
    for angle, weight in ((0.6, 1.0), (2.2, 0.8)):
        dirx, diry = math.cos(angle), math.sin(angle)
        along = np.abs(fx * dirx + fy * diry) * size
        spectrum = np.exp(-((rad - 34) / 14) ** 2) * (0.35 + np.exp(-(along / 10) ** 2))
        phase = RNG.random((size, size)) * 2 * math.pi
        layer = np.real(np.fft.ifft2(spectrum * np.exp(1j * phase)))
        relief += weight * layer / np.abs(layer).max()
    fine = np.real(np.fft.ifft2(np.exp(-((rad - 90) / 40) ** 2) * np.exp(1j * RNG.random((size, size)) * 2 * math.pi)))
    fine /= np.abs(fine).max()
    height += 0.22 * relief - 0.25 * np.maximum(relief, 0) ** 2 + 0.08 * fine
    height -= height.mean()
    height /= np.abs(height).max()
    hx = (np.roll(height, -1, axis=1) - np.roll(height, 1, axis=1)) * 0.5
    hy = -(np.roll(height, -1, axis=0) - np.roll(height, 1, axis=0)) * 0.5
    s = 5.0
    n = np.stack([-hx * s, -hy * s, np.ones_like(height)], axis=-1)
    n /= np.linalg.norm(n, axis=2, keepdims=True)
    cavity = np.clip(0.5 - height * 0.9, 0, 1)
    return n, cavity


def save_rgba(path, r, g, b, a):
    img = np.stack([r, g, b, a], axis=-1)
    Image.fromarray(np.clip(np.round(img * 255), 0, 255).astype(np.uint8), mode='RGBA').save(path, optimize=True)


def main():
    if len(sys.argv) != 2:
        print(__doc__)
        sys.exit(1)
    out_dir = sys.argv[1]
    pos, nrm, uv, part, tris, landmarks = load_asset(out_dir)
    P, N, K = rasterize(pos, nrm, uv, part, tris)
    print('rasterised; valid', (K >= 0).mean())
    f = build_fields(P, N, K, landmarks)
    for key in ('red', 'brow', 'beard', 'scalp', 'oil', 'peri'):
        f[key] = blur(f[key], 1.2)
    save_rgba(os.path.join(out_dir, 'skin_maps.png'), f['red'], f['lips'], f['brow'], f['beard'])
    save_rgba(os.path.join(out_dir, 'skin_maps2.png'), f['scalp'], f['oil'], f['peri'], f['mott'])
    base, age = build_heights(P, N, K, landmarks, f)
    base = blur(base + 1.0, 0.8) - 1.0
    age = blur(age + 1.0, 0.7) - 1.0
    n = height_to_normal(base, P, 1.0)
    age_h = np.clip(0.5 + age * 2.5, 0, 1)
    save_rgba(os.path.join(out_dir, 'skin_normal.png'), n[..., 0] * 0.5 + 0.5, n[..., 1] * 0.5 + 0.5, n[..., 2] * 0.5 + 0.5, age_h)
    mn, cav = build_micro()
    save_rgba(os.path.join(out_dir, 'skin_micro.png'), mn[..., 0] * 0.5 + 0.5, mn[..., 1] * 0.5 + 0.5, mn[..., 2] * 0.5 + 0.5, cav)
    print('done')


if __name__ == '__main__':
    main()
