"""Re-project MakeHuman's CC0 skin textures onto the ICT head atlas as
fine-detail maps (skin_photo_*.jpg).

Inputs (both CC0 1.0, MakeHuman project; see public/legacy/face_assets/CREDITS.md):
  * base.obj from github.com/makehumancommunity/makehuman
    (makehuman/data/3dobjs/base.obj)
  * the light-skinned system skins from makehuman_system_assets_cc0.zip
    (static.makehumancommunity.org/assets/assetpacks/makehuman_system_assets.html)

Pipeline:
  1. Outer-skin head + neck of the MakeHuman mesh (UV islands, so the mouth
     and eye-socket linings are left out), rasterised into its UV space.
  2. Similarity fit to the ICT neutral head from facial feature points
     (eye corners, mouth corners, lip line, vermilion borders, nostrils:
     texture positions lifted to 3D through the MakeHuman UVs, matched to
     the ICT 68-point landmarks), then a thin-plate warp on the same points
     and point-to-plane projection onto the ICT surface with smoothed
     displacements (no tangential sliding).
  3. For every ICT atlas texel: the nearest fitted MakeHuman texels (k=4,
     inverse distance), with a confidence that drops where normals disagree
     (inner lips, nostril interiors, ear backs), with distance, and near the
     eye openings, lip contact line and nose base, which never register to
     the millimetre.
  4. Detail = log(photo / low-pass), the low-pass taken in 3D (voxel blur of
     the fitted photo samples), so it is continuous across UV seams of both
     atlases. Soft-clamped, scaled by confidence, stored as 0.5 +- 0.5 for
     +-RANGE in an sRGB-free JPEG (4:4:4).

Usage:
    python3 tools/face_assets/transfer_photo_skin.py <base.obj> <skins_dir> <out_dir>
where <skins_dir> holds the extracted skins/ folder of the system asset pack.
Needs numpy, scipy and Pillow.
"""

import collections
import json
import math
import os
import sys

import numpy as np
from PIL import Image
from scipy.interpolate import RBFInterpolator
from scipy.ndimage import gaussian_filter, map_coordinates
from scipy.spatial import cKDTree

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import build_skin_textures as B  # noqa: E402

ICT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'public', 'legacy', 'face_assets')
TEX = 2048                 # MakeHuman texture size
CELL = 0.2                 # cm, voxel size of the 3D low-pass
SIGMA = 2.0                # voxels (~4 mm): coarser variation comes from the tone model
RANGE = 0.5                # stored log-ratio range
SOFT = 0.2                 # soft clamp: deep source wrinkles are tamed, mottling kept

# Output stem -> source skin folder (and its diffuse file).
SKINS = {
    'skin_photo_f_young1': ('young_caucasian_female', 'young_lightskinned_female_diffuse.png'),
    'skin_photo_f_young2': ('young_caucasian_female2', 'young_lightskinned_female_diffuse2.png'),
    'skin_photo_f_middle': ('middleage_caucasian_female', 'middleage_lightskinned_female_diffuse.png'),
    'skin_photo_f_old': ('old_caucasian_female', 'old_lightskinned_female_diffuse.png'),
    'skin_photo_m_young1': ('young_caucasian_male', 'young_lightskinned_male_diffuse.png'),
    'skin_photo_m_young2': ('young_caucasian_male2', 'young_lightskinned_male_diffuse2.png'),
    'skin_photo_m_middle': ('middleage_caucasian_male', 'middleage_lightskinned_male_diffuse.png'),
    'skin_photo_m_old': ('old_caucasian_male', 'old_lightskinned_male_diffuse.png'),
}

# Facial features in the shared MakeHuman texture layout (px of 2048).
# 'a' features lie on the +x side of the mesh.
MH_TEX_FEATURES = {
    'eye_a_outer': (1705, 953), 'eye_a_inner': (1718, 1009),
    'eye_b_inner': (1718, 1107), 'eye_b_outer': (1709, 1164),
    'mouth_a': (1859, 1019), 'mouth_b': (1859, 1097),
    'lip_mid': (1861, 1058), 'lip_top': (1837, 1058), 'lip_bottom': (1890, 1058),
    'nostril_a': (1798, 1043), 'nostril_b': (1798, 1074),
}


def load_obj(path):
    V, T, F, FT, G = [], [], [], [], []
    group = None
    with open(path, 'r', encoding='utf-8') as handle:
        for line in handle:
            if line.startswith('v '):
                V.append([float(t) for t in line.split()[1:4]])
            elif line.startswith('vt '):
                T.append([float(t) for t in line.split()[1:3]])
            elif line.startswith('g '):
                group = line.split()[1]
            elif line.startswith('f '):
                parts = line.split()[1:]
                if len(parts) != 4:
                    continue
                F.append([int(p.split('/')[0]) - 1 for p in parts])
                FT.append([int(p.split('/')[1]) - 1 for p in parts])
                G.append(group)
    return np.array(V) * 10.0, np.array(T), np.array(F), np.array(FT), G   # dm -> cm


def mh_head(path):
    """Outer skin of head and neck: the two largest UV islands of the body
    group above the shoulders (the mouth and eye-socket linings are their
    own islands)."""
    V, T, F, FT, G = load_obj(path)
    body = np.array([g == 'body' for g in G])
    cy = V[F].mean(1)[:, 1]
    sel = np.nonzero(body & (cy > 50.0))[0]
    parent = {}

    def find(a):
        while parent.setdefault(a, a) != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    for fi in sel:
        for k in range(1, 4):
            ra, rb = find(FT[fi][0]), find(FT[fi][k])
            if ra != rb:
                parent[ra] = rb
    islands = collections.defaultdict(list)
    for fi in sel:
        islands[find(FT[fi][0])].append(fi)
    keep = np.zeros(len(F), bool)
    for faces in sorted(islands.values(), key=len, reverse=True)[:2]:
        keep[faces] = True
    tris = np.concatenate([F[keep][:, [0, 1, 2]], F[keep][:, [0, 2, 3]]])
    ttri = np.concatenate([FT[keep][:, [0, 1, 2]], FT[keep][:, [0, 2, 3]]])
    return V, T, tris, ttri


def uv_raster(values, T, tris, ttri, size=TEX):
    """Per-texel interpolation of per-vertex values over the MakeHuman UVs."""
    out = np.zeros((size, size, values.shape[1]))
    tri_id = np.full((size, size), -1, np.int32)
    px = T[:, 0] * size - 0.5
    py = (1 - T[:, 1]) * size - 0.5
    for k, (tv, tt) in enumerate(zip(tris, ttri)):
        xs, ys = px[tt], py[tt]
        x0, x1 = max(int(math.floor(xs.min())), 0), min(int(math.ceil(xs.max())), size - 1)
        y0, y1 = max(int(math.floor(ys.min())), 0), min(int(math.ceil(ys.max())), size - 1)
        if x1 < x0 or y1 < y0:
            continue
        gx, gy = np.meshgrid(np.arange(x0, x1 + 1), np.arange(y0, y1 + 1))
        det = (ys[1] - ys[2]) * (xs[0] - xs[2]) + (xs[2] - xs[1]) * (ys[0] - ys[2])
        if abs(det) < 1e-12:
            continue
        l0 = ((ys[1] - ys[2]) * (gx - xs[2]) + (xs[2] - xs[1]) * (gy - ys[2])) / det
        l1 = ((ys[2] - ys[0]) * (gx - xs[2]) + (xs[0] - xs[2]) * (gy - ys[2])) / det
        l2 = 1 - l0 - l1
        inside = (l0 >= -0.01) & (l1 >= -0.01) & (l2 >= -0.01)
        if not inside.any():
            continue
        yy, xx = gy[inside], gx[inside]
        out[yy, xx] = l0[inside, None] * values[tv[0]] + l1[inside, None] * values[tv[1]] + l2[inside, None] * values[tv[2]]
        tri_id[yy, xx] = k
    return out, tri_id


def similarity(src, dst):
    ms, md = src.mean(0), dst.mean(0)
    a, b = src - ms, dst - md
    U, S, Vt = np.linalg.svd(b.T @ a)
    D = np.eye(3)
    D[2, 2] = np.sign(np.linalg.det(U @ Vt))
    R = U @ D @ Vt
    s = (S * np.diag(D)).sum() / (a ** 2).sum()
    return s, R, md - s * R @ ms


def vertex_normals(V, tris):
    fn = np.cross(V[tris[:, 1]] - V[tris[:, 0]], V[tris[:, 2]] - V[tris[:, 0]])
    vn = np.zeros_like(V)
    for c in range(3):
        np.add.at(vn, tris[:, c], fn)
    return vn / np.maximum(np.linalg.norm(vn, axis=1, keepdims=True), 1e-9)


def polyline_dist(p, pts, closed=True):
    best = np.full(len(p), np.inf)
    n = len(pts)
    for k in range(n if closed else n - 1):
        a, b = pts[k], pts[(k + 1) % n]
        ab = b - a
        t = np.clip(((p - a) @ ab) / max(ab @ ab, 1e-9), 0, 1)
        best = np.minimum(best, np.linalg.norm(p - (a + t[:, None] * ab), axis=1))
    return best


def fit(V, T, tris, ttri, lm, Pi, Ni):
    """Similarity + thin-plate warp + point-to-plane projection."""
    P_mh, tri_id = uv_raster(V, T, tris, ttri)

    def lift(x, y):
        for rad in range(8):            # feature points may sit on a UV seam
            win = tri_id[y - rad:y + rad + 1, x - rad:x + rad + 1] >= 0
            if win.any():
                return P_mh[y - rad:y + rad + 1, x - rad:x + rad + 1][win].mean(0)
        raise ValueError('feature off the mesh: %r' % ((x, y),))

    f = {k: lift(x, y) for k, (x, y) in MH_TEX_FEATURES.items()}
    assert f['eye_a_outer'][0] > 0 and lm[45][0] > 0
    pairs = [(f['eye_a_outer'], lm[45]), (f['eye_a_inner'], lm[42]),
             (f['eye_b_outer'], lm[36]), (f['eye_b_inner'], lm[39]),
             (f['mouth_a'], lm[54]), (f['mouth_b'], lm[48]),
             (f['lip_mid'], 0.5 * (lm[62] + lm[66])), (f['lip_top'], lm[51]), (f['lip_bottom'], lm[57]),
             (f['nostril_a'], 0.5 * (lm[35] + lm[33])), (f['nostril_b'], 0.5 * (lm[31] + lm[33]))]
    src = np.array([p[0] for p in pairs])
    dst = np.array([p[1] for p in pairs])
    s, R, t = similarity(src, dst)
    Vs = (s * (R @ V.T)).T + t
    src = (s * (R @ src.T)).T + t
    print('similarity scale %.3f, feature residual max %.2f cm' % (s, np.linalg.norm(src - dst, axis=1).max()))
    used = np.unique(tris)
    warp = RBFInterpolator(src, dst - src, kernel='thin_plate_spline', degree=1)
    Vw = Vs.copy()
    Vw[used] += warp(Vs[used])
    # Mesh neighbourhoods for smoothing the projection field.
    nb = [set() for _ in range(len(V))]
    for a, b, c in tris:
        nb[a].update((b, c)); nb[b].update((a, c)); nb[c].update((a, b))
    ptr = np.zeros(len(V) + 1, np.int64)
    ptr[1:] = np.cumsum([max(len(x), 1) for x in nb])
    idx = np.concatenate([list(x) if x else [i] for i, x in enumerate(nb)]).astype(np.int64)
    tree = cKDTree(Pi)
    for smooth in (40, 25, 15, 8, 4, 2):
        d, j = tree.query(Vw[used])
        delta = Pi[j] - Vw[used]
        along = (delta * Ni[j]).sum(1, keepdims=True) * Ni[j]
        field = np.zeros_like(V)
        field[used] = along * np.exp(-(d / 2.0) ** 2)[:, None]
        for _ in range(smooth):
            acc = np.add.reduceat(field[idx], ptr[:-1], axis=0)
            field = 0.5 * field + 0.5 * acc / np.diff(ptr)[:, None]
        Vw[used] += field[used]
    d, _ = tree.query(Vw[used])
    print('fit distance mean %.3f cm, p95 %.3f cm' % (d.mean(), np.percentile(d, 95)))
    return Vw


def source_hair_mask(skins_dir):
    """Scalp and sideburn stubble region of the shared MakeHuman layout, from
    the local high-frequency energy of the darkest-haired skin. The face's
    own small high-energy spots (eye slits, lips) are excluded."""
    folder, fname = SKINS['skin_photo_m_young1']
    lum = np.asarray(Image.open(os.path.join(skins_dir, folder, fname)).convert('L')).astype(np.float64) / 255.0
    hp = lum - gaussian_filter(lum, 2)
    energy = gaussian_filter(np.sqrt(gaussian_filter(hp ** 2, 8)), 20)
    hair = B.smoothstep(0.012, 0.02, energy)
    yy, xx = np.mgrid[0:TEX, 0:TEX]
    for name in ('lip_mid', 'eye_a_outer', 'eye_a_inner', 'eye_b_outer', 'eye_b_inner'):
        fx, fy = MH_TEX_FEATURES[name]
        hair *= B.smoothstep(40.0, 70.0, np.hypot(xx - fx, yy - fy))
    return hair


def srgb_to_linear(c):
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def main():
    if len(sys.argv) != 4:
        print(__doc__)
        sys.exit(1)
    obj_path, skins_dir, out_dir = sys.argv[1:]
    V, T, tris, ttri = mh_head(obj_path)
    pos, nrm, uv, part, ict_tris, lm, _ = B.load_asset(ICT_DIR)
    P, N, K = B.rasterize(pos, nrm, uv, part, ict_tris)
    skin = K == 0
    Vw = fit(V, T, tris, ttri, lm, P[skin], N[skin])

    Pm, tri_id = uv_raster(Vw, T, tris, ttri)
    Nm, _ = uv_raster(vertex_normals(Vw, tris), T, tris, ttri)
    ok = tri_id >= 0
    my, mx = np.nonzero(ok)
    pts = Pm[ok]
    valid = K >= 0
    q = P[valid]
    d, j = cKDTree(pts).query(q, k=4)
    w = 1.0 / np.maximum(d, 0.01)
    w /= w.sum(1, keepdims=True)
    nm = Nm[my[j[:, 0]], mx[j[:, 0]]]
    nm /= np.maximum(np.linalg.norm(nm, axis=1, keepdims=True), 1e-9)
    agree = (nm * N[valid]).sum(1)
    conf = B.smoothstep(0.35, 0.75, agree) * B.smoothstep(0.35, 0.12, d[:, 0])
    conf *= B.smoothstep(0.12, 0.5, np.minimum(polyline_dist(q, lm[36:42]), polyline_dist(q, lm[42:48])))
    conf *= B.smoothstep(0.08, 0.3, polyline_dist(q, lm[60:68]))
    conf *= B.smoothstep(0.15, 0.45, polyline_dist(q, lm[31:36], closed=False))
    conf *= (K[valid] == 0)
    # The source skins carry scalp and sideburn stubble: mostly left out.
    hair = source_hair_mask(skins_dir)
    conf *= 1.0 - 0.85 * (hair[my[j], mx[j]] * w).sum(1)

    lo = pts.min(0) - 1.0
    dims = np.ceil((pts.max(0) + 1.0 - lo) / CELL).astype(int) + 1
    vox = tuple(np.floor((pts - lo) / CELL).astype(int).T)
    qv = ((q - lo) / CELL).T
    count = np.zeros(dims)
    np.add.at(count, vox, 1.0)
    count = np.maximum(gaussian_filter(count, SIGMA), 1e-6)
    os.makedirs(out_dir, exist_ok=True)
    for stem, (folder, fname) in SKINS.items():
        img = srgb_to_linear(np.asarray(Image.open(os.path.join(skins_dir, folder, fname)).convert('RGB')).astype(np.float64) / 255.0)
        samples = (img[my[j], mx[j]] * w[..., None]).sum(1)
        cols = img[my, mx]
        det = np.zeros((len(q), 3))
        for ch in range(3):
            acc = np.zeros(dims)
            np.add.at(acc, vox, cols[:, ch])
            low = map_coordinates(gaussian_filter(acc, SIGMA) / count, qv, order=1, mode='nearest')
            det[:, ch] = np.log(np.maximum(samples[:, ch], 1e-4) / np.maximum(low, 1e-4))
        det = SOFT * np.tanh(det / SOFT) * conf[:, None]
        out = np.full(K.shape + (3,), 0.5)
        out[valid] = 0.5 + np.clip(det, -RANGE, RANGE) / (2 * RANGE)
        path = os.path.join(out_dir, stem + '.jpg')
        Image.fromarray(np.clip(out * 255 + 0.5, 0, 255).astype(np.uint8)).save(path, quality=90, subsampling=0, optimize=True)
        print('%s: %d KB, detail std %s' % (stem, os.path.getsize(path) // 1024, np.round(det[conf > 0.5].std(0), 3)))


if __name__ == '__main__':
    main()
