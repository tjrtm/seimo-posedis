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
    skin_maps3.png    R melanin modulation (0.5 = neutral), G freckle density,
                      B translucency (thin tissue), A mean curvature (pre-integrated SSS)
    skin_normal.png   RG macro normal xy (tangent space, +Y = +v; z reconstructed),
                      B ambient occlusion (texture-space ray bake), A age-fold height
    skin_micro.png    tiling 512^2: RG pore/micro-relief normal xy, B pigment spot
                      field (random intensities), A cavity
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
    # Occluders for the AO bake: skin surface and eyeballs (interior linings,
    # teeth and transparent eye layers excluded).
    occ_parts = np.isin(part, (0, 6, 7, 8, 9))
    occ_tris = idx[occ_parts[idx].all(axis=1)]
    return pos, nrm, uv, part, tris, landmarks, occ_tris


# Ear mask shared by build_fields / build_maps3 (set in main()).
L_EAR = [None]


def thin_tissue(pos, nrm, part, radius=1.2):
    """Per-vertex thinness (0..1) for the ear region: a vertex is thin when an
    opposite-facing skin surface lies within `radius` cm behind it (helix,
    antihelix, lobe). The side of the cranium has no such surface, so it
    stays 0 (a coordinate box would also catch the temple and mastoid)."""
    skin = part == 0
    x, y, z = pos[:, 0], pos[:, 1], pos[:, 2]
    region = skin & (np.abs(x) > 5.0) & (y > -4.5) & (y < 8.5) & (z < 5.0)
    idx = np.nonzero(skin & (np.abs(x) > 4.0))[0]
    cells = {}
    keys = np.floor(pos[idx] / radius).astype(np.int64)
    for i, k in zip(idx, map(tuple, keys)):
        cells.setdefault(k, []).append(i)
    cells = {k: np.array(v) for k, v in cells.items()}
    out = np.zeros(len(pos))
    for v in np.nonzero(region)[0]:
        kx, ky, kz = np.floor(pos[v] / radius).astype(np.int64)
        cand = [cells.get((kx + dx, ky + dy, kz + dz)) for dx in (-1, 0, 1) for dy in (-1, 0, 1) for dz in (-1, 0, 1)]
        cand = [c for c in cand if c is not None]
        if not cand:
            continue
        c = np.concatenate(cand)
        d = pos[c] - pos[v]
        behind = -(d @ nrm[v])
        opposite = (nrm[c] @ nrm[v]) < -0.25
        ok = opposite & (behind > 0.05) & (behind < radius)
        if ok.any():
            dist = np.min(np.linalg.norm(d[ok], axis=1))
            out[v] = np.clip(1.0 - dist / radius, 0.0, 1.0) ** 0.7
    return out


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


def smooth_closed(points, samples=24):
    """Closed centripetal Catmull-Rom curve through `points` (2D), sampled
    `samples` times per span: a polygon through a dozen landmarks shows its
    corners in close-up (e.g. the vermilion border)."""
    pts = [np.asarray(p, dtype=np.float64) for p in points]
    n = len(pts)
    out = []
    for i in range(n):
        p0, p1, p2, p3 = pts[(i - 1) % n], pts[i], pts[(i + 1) % n], pts[(i + 2) % n]
        t0 = 0.0
        t1 = t0 + max(np.linalg.norm(p1 - p0), 1e-6) ** 0.5
        t2 = t1 + max(np.linalg.norm(p2 - p1), 1e-6) ** 0.5
        t3 = t2 + max(np.linalg.norm(p3 - p2), 1e-6) ** 0.5
        for k in range(samples):
            t = t1 + (t2 - t1) * k / samples
            a1 = (t1 - t) / (t1 - t0) * p0 + (t - t0) / (t1 - t0) * p1
            a2 = (t2 - t) / (t2 - t1) * p1 + (t - t1) / (t2 - t1) * p2
            a3 = (t3 - t) / (t3 - t2) * p2 + (t - t2) / (t3 - t2) * p3
            b1 = (t2 - t) / (t2 - t0) * a1 + (t - t0) / (t2 - t0) * a2
            b2 = (t3 - t) / (t3 - t1) * a2 + (t - t1) / (t3 - t1) * a3
            c = (t2 - t) / (t2 - t1) * b1 + (t - t1) / (t2 - t1) * b2
            out.append((float(c[0]), float(c[1])))
    return out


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
    ears = L_EAR[0]
    red += 0.75 * ears
    red += 0.2 * smoothstep(-9.0, -13.0, y) * front               # neck
    red *= 0.75 + 0.5 * fbm3(P, 0.9, 3, 11)
    red = np.clip(red, 0, 1)

    # ---- lip vermilion (outer contour 48..59, front view polygon)
    outer = [(L[i, 0], L[i, 1]) for i in range(48, 60)]
    # Push the contour out slightly: Multi-PIE points sit on the vermilion border.
    cx, cy = np.mean([p[0] for p in outer]), np.mean([p[1] for p in outer])
    outer = [(cx + (px - cx) * 1.06, cy + (py - cy) * 1.10) for px, py in outer]
    outer = smooth_closed(outer)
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
        age -= 0.035 * groove(r - 1.25, 0.16) * lower * front
        age -= 0.05 * groove(r - 1.75, 0.18) * lower * front * smoothstep(1.4, 0.2, np.abs(rel[..., 0] + 0.3 * side))
        # Crow's feet: radial lines from the outer canthus.
        canthus = np.array([4.55 * side, 3.45, 8.55])
        rel2 = P - canthus
        dist = np.hypot(rel2[..., 1], rel2[..., 0])
        ang = np.arctan2(rel2[..., 1], rel2[..., 0] * side)
        lines = 0.5 + 0.5 * np.cos((ang + warp * 0.8) * 7.0)
        mask = smoothstep(0.35, 0.8, dist) * smoothstep(2.2, 1.0, dist) * smoothstep(1.0, 0.3, np.abs(ang)) * (z < 9.2)
        age -= 0.03 * (lines ** 3) * mask

    # Forehead lines (age).
    fh = smoothstep(6.8, 7.6, y) * smoothstep(11.0, 10.0, y) * smoothstep(5.0, 3.5, np.abs(x)) * front
    for k, yl in enumerate((7.65, 8.35, 9.05, 9.75)):
        bend = 0.18 * (x / 4.0) ** 2 + warp * 0.9
        age -= (0.03 - 0.004 * k) * groove(y - yl - bend, 0.17) * fh * (0.6 + 0.8 * fbm3(P, 0.9, 2, 81 + k))
    # Glabella "11" lines.
    for sx in (-1, 1):
        d = np.abs(x - 0.55 * sx - 0.08 * (y - 6.0) * sx)
        age -= 0.025 * groove(d, 0.12) * smoothstep(4.9, 5.4, y) * smoothstep(7.2, 6.4, y) * front

    # Nasolabial folds (base shallow, deepens with age) and marionette lines.
    # Distances are measured in the frontal (xy) projection: a 3D polyline
    # dips in and out of the surface and broke the creases into segments.
    pxy = P * np.array([1.0, 1.0, 0.0])
    lower_front = smoothstep(7.5, 8.8, z) * front

    def xy(pts):
        return [(px, py, 0.0) for px, py, _pz in pts]

    for side in (-1, 1):
        fold = [(1.75 * side, -0.45, 10.9), (2.35 * side, -1.6, 10.6), (2.85 * side, -3.0, 10.1), (3.1 * side, -4.4, 9.6)]
        d, _t = polyline_distance(pxy, xy(fold))
        base -= 0.045 * groove(d, 0.38) * lower_front
        age -= (0.1 * groove(d, 0.3) + 0.05 * groove(d - 0.3, 0.45)) * lower_front
        mari = [(2.65 * side, -3.8, 10.0), (2.75 * side, -5.0, 9.6), (2.85 * side, -6.3, 9.1)]
        d2, _ = polyline_distance(pxy, xy(mari))
        age -= 0.05 * groove(d2, 0.28) * lower_front
        # Mouth corner crease.
        d3, _ = polyline_distance(pxy, xy([(2.45 * side, -3.45, 10.2), (2.75 * side, -3.6, 10.0)]))
        base -= 0.02 * groove(d3, 0.16) * lower_front

    # Mentolabial sulcus (always) and chin dimpling (age).
    base -= 0.07 * groove(y + 5.55 + 0.15 * (x / 2.0) ** 2, 0.28) * smoothstep(2.4, 1.2, np.abs(x)) * front
    age += 0.02 * (fbm3(P, 3.0, 2, 91) - 0.5) * gauss(P, (0, -6.8, 10.3), 1.2)

    # Perioral vertical lip lines (age) on the skin above the upper lip.
    lip_zone = smoothstep(-1.4, -2.0, y) * smoothstep(-2.9, -2.4, y) * smoothstep(2.4, 1.6, np.abs(x)) * (1 - fields['lips'])
    lip_lines = (0.5 + 0.5 * np.cos(x * 9.5 + warp * 3.0)) ** 8
    age -= 0.012 * lip_lines * lip_zone
    # Vermilion vertical striations (always, subtle).
    striae = (0.5 + 0.5 * np.cos(x * 14.0 + warp * 4.0)) ** 4
    base -= 0.012 * striae * fields['lips']
    # Philtrum columns.
    for sx in (-1, 1):
        base += 0.05 * groove(x - 0.42 * sx, 0.18) * smoothstep(-1.2, -1.6, y) * smoothstep(-2.5, -2.1, y) * front

    # Neck rings (age).
    neck = smoothstep(-9.5, -10.5, y) * front
    for yl in (-11.2, -13.0, -14.6):
        age -= 0.035 * groove(y - yl - 0.25 * (x / 5.0) ** 2 + warp, 0.22) * neck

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
    # Pigment spots (freckles / lentigines / small naevi), tileable, with
    # random intensities so a runtime threshold controls how many show.
    spots = np.zeros((size, size))
    edge_noise = np.real(np.fft.ifft2(np.exp(-((rad - 24) / 10) ** 2) * np.exp(1j * RNG.random((size, size)) * 2 * math.pi)))
    edge_noise /= np.abs(edge_noise).max()
    count = 420
    pts = RNG.random((count, 2))
    radii = 0.006 + RNG.random(count) ** 2.2 * 0.02
    stretch = 0.75 + RNG.random((count, 2)) * 0.5
    level = 0.2 + 0.8 * RNG.random(count)
    for (px, py), r, (ex, ey), lvl in zip(pts, radii, stretch, level):
        dx = np.abs(xx - px)
        dy = np.abs(yy - py)
        dx = np.minimum(dx, 1 - dx) * ex
        dy = np.minimum(dy, 1 - dy) * ey
        d2 = (dx * dx + dy * dy) / (r * r)
        spots = np.maximum(spots, lvl * np.exp(-d2 * 1.4 * (1.0 + 0.5 * edge_noise)))
    return n, cavity, np.clip(spots, 0, 1)


# ------------------------------------------------------- AO / curvature ----
def _max_filter(img):
    out = img.copy()
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            out = np.maximum(out, np.roll(img, (dy, dx), axis=(0, 1)))
    return out


def bake_ao(P, N, pos, occ_tris, directions=128, res=640, step=2):
    """Cosine-weighted ambient occlusion per texel, by testing every texel
    against orthographic depth maps of the occluder mesh rendered from many
    directions (dense barycentric splats, hole-filled with a max filter)."""
    rng = np.random.default_rng(5)
    lv = 7
    bary = np.array([(i, j, lv - i - j) for i in range(lv + 1) for j in range(lv + 1 - i)], dtype=np.float64) / lv
    tri_p = pos[occ_tris]                                   # (T, 3, 3)
    samples = np.einsum('sk,tkc->tsc', bary, tri_p).reshape(-1, 3)
    centre = samples.mean(axis=0)
    extent = np.abs(samples - centre).max() * 1.02
    pts = P[::step, ::step].reshape(-1, 3)
    nrm = N[::step, ::step].reshape(-1, 3)
    visible = np.zeros(len(pts))
    weight = np.zeros(len(pts))
    k = np.arange(directions) + 0.5
    phi = np.arccos(1 - 2 * k / directions)
    theta = math.pi * (1 + 5 ** 0.5) * k
    dirs = np.stack([np.cos(theta) * np.sin(phi), np.sin(theta) * np.sin(phi), np.cos(phi)], axis=1)
    dirs += rng.normal(scale=0.02, size=dirs.shape)
    dirs /= np.linalg.norm(dirs, axis=1, keepdims=True)
    for d in dirs:
        up = np.array([0.0, 1.0, 0.0]) if abs(d[1]) < 0.9 else np.array([1.0, 0.0, 0.0])
        ax = np.cross(up, d)
        ax /= np.linalg.norm(ax)
        ay = np.cross(d, ax)
        rel = samples - centre
        sx = np.clip((((rel @ ax) / extent) * 0.5 + 0.5) * (res - 1), 0, res - 1).astype(np.int64)
        sy = np.clip((((rel @ ay) / extent) * 0.5 + 0.5) * (res - 1), 0, res - 1).astype(np.int64)
        depth = np.full((res, res), -np.inf)
        np.maximum.at(depth, (sy, sx), rel @ d)
        depth = _max_filter(_max_filter(depth))
        rp = pts - centre
        px = np.clip(np.round((((rp @ ax) / extent) * 0.5 + 0.5) * (res - 1)).astype(np.int64), 0, res - 1)
        py = np.clip(np.round((((rp @ ay) / extent) * 0.5 + 0.5) * (res - 1)).astype(np.int64), 0, res - 1)
        cosine = nrm @ d
        facing = cosine > 0.0
        tangent = np.sqrt(np.clip(1.0 - cosine ** 2, 0.0, 1.0)) / np.maximum(cosine, 0.05)
        bias = 0.14 + 0.06 * np.minimum(tangent, 6.0)
        lit = (rp @ d) + bias >= depth[py, px]
        visible += np.where(facing & lit, cosine, 0.0)
        weight += np.where(facing, cosine, 0.0)
    ao = np.where(weight > 0, visible / np.maximum(weight, 1e-6), 1.0).reshape(P[::step, ::step].shape[:2])
    ao = blur(ao, 1.2)
    ao = np.repeat(np.repeat(ao, step, axis=0), step, axis=1)[:H, :W]
    return np.clip(blur(ao, 1.0), 0.0, 1.0)


def mean_curvature(P, N):
    """Surface divergence of the normal field (1/cm, positive = convex)."""
    def d(a, axis):
        return (np.roll(a, -1, axis=axis) - np.roll(a, 1, axis=axis)) * 0.5
    Pu, Pv = d(P, 1), d(P, 0)
    Nu, Nv = d(N, 1), d(N, 0)
    lu = np.maximum((Pu * Pu).sum(-1), 1e-6)
    lv = np.maximum((Pv * Pv).sum(-1), 1e-6)
    k = 0.5 * ((Nu * Pu).sum(-1) / lu + (Nv * Pv).sum(-1) / lv)
    # Seams and gutters produce huge spikes: clamp then smooth.
    k = np.clip(k, -3.0, 3.0)
    return blur(k, 2.0)


def build_maps3(P, N, K, L, fields, curvature):
    """Melanin modulation, freckle density, translucency and curvature."""
    x, y, z = P[..., 0], P[..., 1], P[..., 2]
    skin = K == 0
    front = smoothstep(-0.1, 0.5, N[..., 2])
    up = smoothstep(-0.2, 0.6, N[..., 1])
    # Sun-exposed planes (forehead, nose bridge, cheekbones, top of ears)
    # carry a little more melanin; eyelids, under the chin and the neck less.
    mel = 0.0
    mel += 0.35 * gauss(P, (0.0, 8.0, 10.2), 3.2) * front
    mel += 0.45 * gauss(P, (0.0, 3.0, 12.0), 1.4)
    for sx in (-1, 1):
        mel += 0.35 * gauss(P, (4.2 * sx, 1.6, 9.6), 1.6)
        mel -= 0.4 * gauss(P, (3.0 * sx, 3.9, 9.3), 0.7)        # upper lid
    mel += 0.15 * up * smoothstep(5.0, 9.0, y)
    mel -= 0.45 * smoothstep(-7.5, -10.5, y) * smoothstep(0.3, -0.5, N[..., 1] + 0.2)
    mel -= 0.25 * smoothstep(-10.0, -13.0, y)
    mel += 0.25 * (fbm3(P, 0.8, 4, 211) - 0.5)
    mel = np.clip(0.5 + mel * 0.5, 0, 1)

    # Freckle / lentigo density: nose, cheeks, forehead, ears.
    frk = 0.9 * gauss(P, (0.0, 2.0, 12.0), 1.6)
    for sx in (-1, 1):
        frk += 0.8 * gauss(P, (3.9 * sx, 1.0, 9.8), 1.9)
    frk += 0.45 * gauss(P, (0.0, 8.5, 10.4), 3.0)
    frk += 0.25 * smoothstep(5.0, 8.0, np.abs(x)) * smoothstep(-2.0, 2.0, y)
    frk *= 0.6 + 0.8 * fbm3(P, 1.1, 3, 223)
    frk = np.clip(frk, 0, 1) * (1 - fields['lips'])

    # Translucency (thin tissue): ear helix/lobe, nostril alae, eyelids, lips.
    ears = L_EAR[0]
    thin = 0.95 * ears
    for sx in (-1, 1):
        thin += 0.55 * gauss(P, (1.55 * sx, -0.3, 11.2), 0.45)
        thin += 0.35 * gauss(P, (3.1 * sx, 3.9, 9.6), 0.6)
    thin += 0.35 * fields['lips']
    thin += 0.35 * gauss(P, (0.0, 1.5, 12.8), 0.6)
    thin = np.clip(thin, 0, 1) * skin

    # Curvature for the pre-integrated skin LUT: |k| in 1/mm scaled to 0..1 (0.5/mm).
    curv = np.clip(np.abs(curvature) * 0.1 / 0.5, 0, 1)
    return mel, frk, thin, curv


def save_rgba(path, r, g, b, a):
    img = np.stack([r, g, b, a], axis=-1)
    Image.fromarray(np.clip(np.round(img * 255), 0, 255).astype(np.uint8), mode='RGBA').save(path, optimize=True)


def main():
    if len(sys.argv) != 2:
        print(__doc__)
        sys.exit(1)
    out_dir = sys.argv[1]
    pos, nrm, uv, part, tris, landmarks, occ_tris = load_asset(out_dir)
    P, N, K = rasterize(pos, nrm, uv, part, tris)
    print('rasterised; valid', (K >= 0).mean())
    # Ear (thin tissue) mask, rasterised through the normal channel.
    thinv = thin_tissue(pos, nrm, part)
    T, _, _ = rasterize(np.stack([thinv] * 3, axis=-1), nrm, uv, part, tris)
    L_EAR[0] = blur(np.clip(T[..., 0], 0, 1), 2.0) * (K == 0)
    print('ear mask; texels > 0.5:', int((L_EAR[0] > 0.5).sum()))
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
    ao = bake_ao(P, N, pos, occ_tris)
    print('ao baked; mean', float(ao[K == 0].mean()))
    save_rgba(os.path.join(out_dir, 'skin_normal.png'), n[..., 0] * 0.5 + 0.5, n[..., 1] * 0.5 + 0.5, ao, age_h)
    curv = mean_curvature(P, N)
    mel, frk, thin, curv01 = build_maps3(P, N, K, landmarks, f, curv)
    save_rgba(os.path.join(out_dir, 'skin_maps3.png'), mel, blur(frk, 1.5), blur(thin, 1.5), curv01)
    mn, cav, spots = build_micro()
    save_rgba(os.path.join(out_dir, 'skin_micro.png'), mn[..., 0] * 0.5 + 0.5, mn[..., 1] * 0.5 + 0.5, spots, cav)
    print('done')


if __name__ == '__main__':
    main()
