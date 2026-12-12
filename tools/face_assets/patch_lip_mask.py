"""Rebuild only the lip vermilion channel (G) of skin_maps.png.

The other maps of build_skin_textures.py were tuned after generation, so this
re-runs just the field synthesis and replaces the G channel (and the beard
field's lip cut-out in A, which depends on it), leaving R and B untouched.

Usage:
    python3 -I tools/face_assets/patch_lip_mask.py public/legacy/face_assets
"""

import os
import sys

import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import build_skin_textures as bst  # noqa: E402


def main():
    if len(sys.argv) != 2:
        print(__doc__)
        sys.exit(1)
    out_dir = sys.argv[1]
    pos, nrm, uv, part, tris, landmarks, _ = bst.load_asset(out_dir)
    P, N, K = bst.rasterize(pos, nrm, uv, part, tris)
    thinv = bst.thin_tissue(pos, nrm, part)
    T, _, _ = bst.rasterize(np.stack([thinv] * 3, axis=-1), nrm, uv, part, tris)
    bst.L_EAR[0] = bst.blur(np.clip(T[..., 0], 0, 1), 2.0) * (K == 0)
    f = bst.build_fields(P, N, K, landmarks)
    path = os.path.join(out_dir, 'skin_maps.png')
    img = np.asarray(Image.open(path).convert('RGBA')).astype(np.float64) / 255.0
    new_lips = f['lips']
    new_beard = bst.blur(f['beard'], 1.2)
    # Report how much the untouched channels would differ if regenerated.
    print('R diff (regen vs file) mean', float(np.abs(bst.blur(f['red'], 1.2) - img[..., 0]).mean()))
    print('A diff (regen vs file) mean', float(np.abs(new_beard - img[..., 3]).mean()))
    print('G changed texels', int((np.abs(new_lips - img[..., 1]) > 2 / 255).sum()))
    img[..., 1] = new_lips
    img[..., 3] = new_beard
    bst.save_rgba(path, img[..., 0], img[..., 1], img[..., 2], img[..., 3])
    print('patched', path)


if __name__ == '__main__':
    main()
