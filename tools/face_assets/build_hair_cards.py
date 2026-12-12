"""Fit MakeHuman's CC0 hair-card meshes to the ICT head (evaluation tool).

Inputs (CC0 1.0, MakeHuman project; see public/legacy/face_assets/CREDITS.md):
  * base.obj (makehuman/data/3dobjs/base.obj)
  * the hair/ folder of makehuman_system_assets_cc0.zip

For each hair asset the .mhclo binding places every card vertex on the
MakeHuman base mesh (three base vertices, weights, scaled offset). The base
mesh is fitted to the ICT neutral head with the same fit as
transfer_photo_skin.py (similarity + thin-plate warp + projection); points
off the skin (the cards) take the similarity of the fitted head plus the
fit's residual displacement interpolated from the nearest head vertices.

Output per asset (generic ICT cm, y up):  <name>.json with positions,
uvs, quads -> triangles, and <name>_card.png (luminance detail + alpha,
1024 px). Only assets whose .mhclo / .mhmat state the CC0 release are used.

Usage:
    python3 tools/face_assets/build_hair_cards.py <base.obj> <hair_dir> <out_dir> name [name ...]
Needs numpy, scipy and Pillow.
"""

import json
import os
import sys

import numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter
from scipy.spatial import cKDTree

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import build_skin_textures as B  # noqa: E402
import transfer_photo_skin as T  # noqa: E402

CC0_MARK = 'explicitly released as CC0'


def fit_transform(base_obj):
    """Returns (map(points_mh_cm) -> ICT cm, all base vertices in cm)."""
    V, UV, tris, ttri = T.mh_head(base_obj)
    pos, nrm, uv, part, ict_tris, lm, _ = B.load_asset(T.ICT_DIR)
    P, N, K = B.rasterize(pos, nrm, uv, part, ict_tris)
    skin = K == 0
    Vw = T.fit(V, UV, tris, ttri, lm, P[skin], N[skin])
    used = np.unique(tris)
    s, R, t = T.similarity(V[used], Vw[used])
    sim = lambda X: (s * (R @ X.T)).T + t
    resid = Vw[used] - sim(V[used])
    tree = cKDTree(sim(V[used]))

    def apply(X):
        Y = sim(X)
        d, j = tree.query(Y, k=8)
        w = 1.0 / np.maximum(d, 0.05) ** 2
        w /= w.sum(1, keepdims=True)
        # Residual fades out away from the head (cards hang below it).
        fade = np.exp(-(d[:, 0] / 4.0) ** 2)[:, None]
        return Y + (resid[j] * w[..., None]).sum(1) * fade

    return apply, V


def load_card_obj(path):
    V, VT, F, FT = [], [], [], []
    with open(path, 'r', encoding='utf-8') as handle:
        for line in handle:
            if line.startswith('v '):
                V.append([float(x) for x in line.split()[1:4]])
            elif line.startswith('vt '):
                VT.append([float(x) for x in line.split()[1:3]])
            elif line.startswith('f '):
                parts = [p.split('/') for p in line.split()[1:]]
                F.append([int(p[0]) - 1 for p in parts])
                FT.append([int(p[1]) - 1 for p in parts])
    return np.array(V), np.array(VT), F, FT


def bind_mhclo(path, base_cm):
    """Card vertex positions (cm, MakeHuman space) from a .mhclo binding."""
    text = open(path, 'r', encoding='utf-8').read()
    if CC0_MARK not in text:
        raise ValueError('not marked CC0: %s' % path)
    scale = [1.0, 1.0, 1.0]
    out = []
    for line in text.splitlines():
        tok = line.split()
        if not tok or tok[0].startswith('#'):
            continue
        if tok[0] in ('x_scale', 'y_scale', 'z_scale'):
            a, b, den = int(tok[1]), int(tok[2]), float(tok[3])
            c = 'xyz'.index(tok[0][0])
            scale[c] = abs(base_cm[a, c] - base_cm[b, c]) / 10.0 / den    # base in cm, offsets in dm
            continue
        try:
            nums = [float(x) for x in tok]
        except ValueError:
            continue
        if len(nums) == 9:
            v = [int(n) for n in nums[:3]]
            w = np.array(nums[3:6])
            off = np.array(nums[6:9]) * scale * 10.0
            out.append((base_cm[v] * w[:, None]).sum(0) + off)
        elif len(nums) == 1:
            out.append(base_cm[int(nums[0])])
    return np.array(out)


def main():
    if len(sys.argv) < 5:
        print(__doc__)
        sys.exit(1)
    base_obj, hair_dir, out_dir = sys.argv[1:4]
    os.makedirs(out_dir, exist_ok=True)
    apply, base_cm = fit_transform(base_obj)
    for name in sys.argv[4:]:
        folder = os.path.join(hair_dir, name)
        mat = open(os.path.join(folder, name + '.mhmat'), 'r', encoding='utf-8').read()
        if CC0_MARK not in mat:
            print('skip %s: material not marked CC0' % name)
            continue
        Vobj, VT, F, FT = load_card_obj(os.path.join(folder, name + '.obj'))
        Pm = bind_mhclo(os.path.join(folder, name + '.mhclo'), base_cm)
        assert len(Pm) == len(Vobj), (len(Pm), len(Vobj))
        Pi = apply(Pm)
        # Split vertices on UV seams: one output vertex per (v, vt) pair.
        key = {}
        pos, uvs, tri = [], [], []
        for f, ft in zip(F, FT):
            ids = []
            for v, t in zip(f, ft):
                k = (v, t)
                if k not in key:
                    key[k] = len(pos)
                    pos.append(Pi[v])
                    uvs.append(VT[t])
                ids.append(key[k])
            for k in range(1, len(ids) - 1):
                tri.append([ids[0], ids[k], ids[k + 1]])
        pos = np.array(pos)
        tex = [l.split()[1] for l in mat.splitlines() if l.startswith('diffuseTexture')][0]
        img = np.asarray(Image.open(os.path.join(folder, tex)).convert('RGBA')).astype(np.float64) / 255.0
        lum = T.srgb_to_linear(img[..., :3]) @ np.array([0.2126, 0.7152, 0.0722])
        a = img[..., 3]
        # Strand detail only: the textures carry baked lighting (bright tops,
        # dark ends), divided out by an alpha-weighted ~1.5 % low-pass.
        low = gaussian_filter(lum * a, 30) / np.maximum(gaussian_filter(a, 30), 1e-4)
        detail = np.clip(lum / np.maximum(low, 1e-3) * 0.5, 0.15, 0.85)    # 0.5 = local average
        # Island borders: no bright rims from the low-pass, and neutral detail
        # in transparent texels so mipmaps do not bleed.
        detail = np.where(a > 0.3, detail, 0.5)
        detail = 0.5 + (detail - 0.5) * B.smoothstep(0.3, 0.8, gaussian_filter(a, 3))
        la = np.stack([detail, a], -1)
        la = np.asarray(Image.fromarray((la * 255 + 0.5).astype(np.uint8), 'LA').resize((1024, 1024), Image.LANCZOS))
        Image.fromarray(la, 'LA').save(os.path.join(out_dir, name + '_card.png'), optimize=True)
        json.dump({'name': name, 'positions': np.round(pos, 3).ravel().tolist(), 'uvs': np.round(np.array(uvs), 5).ravel().tolist(),
                   'triangles': np.array(tri).ravel().tolist()}, open(os.path.join(out_dir, name + '.json'), 'w'))
        print('%s: %d verts, %d tris, y %.1f..%.1f cm, x %.1f..%.1f, z %.1f..%.1f' % (
            name, len(pos), len(tri), pos[:, 1].min(), pos[:, 1].max(), pos[:, 0].min(), pos[:, 0].max(), pos[:, 2].min(), pos[:, 2].max()))


if __name__ == '__main__':
    main()
