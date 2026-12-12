"""Convert the ICT FaceKit (light) morphable model into the compact binary
head asset consumed by the browser renderer (src/face3d/).

Usage (from the repository root):

    git clone --depth 1 https://github.com/ICT-VGL/ICT-FaceKit.git /tmp/ICT-FaceKit
    python3 -I tools/face_assets/build_head_mesh.py /tmp/ICT-FaceKit/FaceXModel \
        public/legacy/face_assets

Outputs:
    ict_head.json   layout description (offsets into the .bin, groups, names)
    ict_head.bin    little-endian buffers:
        positions    float32  (render vertex, xyz, metres)
        uvs          float32  (atlas remapped, see UV_TILES)
        source       uint32   (render vertex -> original ICT vertex)
        part         uint8    (render vertex -> PART_* id)
        ao           uint8    (baked ambient occlusion of the neutral head)
        indices      uint32
        expressions  per shape: uint32 vertex list + int16 xyz deltas (+ int8 normal deltas)
        identity     per mode: dense int16 xyz deltas over original vertices
"""

import json
import math
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import ict_mesh  # noqa: E402

CM_TO_M = 0.01
IDENTITY_MODES = 32

# Material group -> (render part id, uv tile handling).
# Skin uses a 2:1 atlas: face tile in u [0, 0.5], back of head tile in u [0.5, 1].
PART_SKIN = 0
PART_MOUTH_SOCKET = 1
PART_EYE_SOCKET = 2
PART_GUMS = 3
PART_TONGUE = 4
PART_TEETH = 5
PART_SCLERA_L = 6
PART_SCLERA_R = 7
PART_IRIS_L = 8
PART_IRIS_R = 9
PART_LACRIMAL = 10
PART_EYE_BLEND = 11
PART_OCCLUSION = 12
PART_LASHES = 13

GROUP_ORDER = [
    # (output group name, ICT material, transparent?)
    ('skin', 'M_Face'),
    ('skin', 'M_BackHead'),
    ('mouth', 'M_GumsTongue'),
    ('teeth', 'M_Teeth'),
    ('iris', 'M_IrisLeft'),
    ('iris', 'M_IrisRight'),
    ('sclera', 'M_ScleraLeft'),
    ('sclera', 'M_ScleraRight'),
    ('lashes', 'M_EyeLashes'),
    ('occlusion', 'M_EyeOcclusion'),
    ('lacrimal', 'M_LacrimalFluid'),
]
# M_EyeBlend is dropped: the custom eye shader blends the sclera edge itself.


def part_of_vertex(index, tongue_set):
    r = ict_mesh.PART_RANGES
    if index < r['head_neck'][1]:
        return PART_SKIN
    if index < r['mouth_socket'][1]:
        return PART_MOUTH_SOCKET
    if index < r['eye_socket_right'][1]:
        return PART_EYE_SOCKET
    if index < r['gums_tongue'][1]:
        return PART_TONGUE if index in tongue_set else PART_GUMS
    if index < r['teeth'][1]:
        return PART_TEETH
    if ict_mesh.SCLERA_LEFT[0] <= index < ict_mesh.SCLERA_LEFT[1]:
        return PART_SCLERA_L
    if ict_mesh.IRIS_LEFT[0] <= index < ict_mesh.IRIS_LEFT[1]:
        return PART_IRIS_L
    if ict_mesh.SCLERA_RIGHT[0] <= index < ict_mesh.SCLERA_RIGHT[1]:
        return PART_SCLERA_R
    if ict_mesh.IRIS_RIGHT[0] <= index < ict_mesh.IRIS_RIGHT[1]:
        return PART_IRIS_R
    if index < r['lacrimal_right'][1]:
        return PART_LACRIMAL
    if index < r['eye_blend_right'][1]:
        return PART_EYE_BLEND
    if index < r['eye_occlusion_right'][1]:
        return PART_OCCLUSION
    return PART_LASHES


def remap_uv(material, uv):
    u, v = uv
    if material == 'M_Face':
        return (u * 0.5, v)
    if material == 'M_BackHead':
        return (0.5 + (u - 1.0) * 0.5, v)
    if material == 'M_LacrimalFluid':
        return ((u - 4.0) * 0.5, v)
    return (u - math.floor(u), v)


def uv_islands(faces):
    """Group the vertices of `faces` by connected UV island."""
    parent = {}

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for face in faces:
        for _v, t in face:
            parent.setdefault(t, t)
        for k in range(len(face) - 1):
            a, b = find(face[k][1]), find(face[k + 1][1])
            if a != b:
                parent[a] = b
    islands = {}
    for face in faces:
        for v, t in face:
            islands.setdefault(find(t), set()).add(v)
    return [sorted(v) for v in islands.values()]


def bake_ambient_occlusion(positions, triangles, normals, occluder_mask, directions=192, res=224):
    """Approximate per-vertex AO by splatting surface samples into
    orthographic depth maps from many directions (shadow-map style test)."""
    rng = np.random.default_rng(7)
    occ_tris = triangles[occluder_mask[triangles].all(axis=1)]
    # Dense occluder samples: vertices + barycentric points per triangle.
    bary = np.array([[1 / 3, 1 / 3, 1 / 3], [0.6, 0.2, 0.2], [0.2, 0.6, 0.2], [0.2, 0.2, 0.6],
                     [0.5, 0.5, 0.0], [0.0, 0.5, 0.5], [0.5, 0.0, 0.5]])
    tri_pts = (bary[None, :, :, None] * positions[occ_tris][:, None, :, :]).sum(axis=2).reshape(-1, 3)
    samples = np.concatenate([positions[occluder_mask], tri_pts], axis=0)

    centre = positions.mean(axis=0)
    extent = np.abs(positions - centre).max() * 1.05
    visible = np.zeros(len(positions))
    weight = np.zeros(len(positions))
    # Fibonacci sphere directions.
    k = np.arange(directions) + 0.5
    phi = np.arccos(1 - 2 * k / directions)
    theta = math.pi * (1 + 5 ** 0.5) * k
    dirs = np.stack([np.cos(theta) * np.sin(phi), np.sin(theta) * np.sin(phi), np.cos(phi)], axis=1)
    dirs += rng.normal(scale=0.01, size=dirs.shape)
    dirs /= np.linalg.norm(dirs, axis=1, keepdims=True)
    bias = 0.12
    for d in dirs:
        # Build an orthonormal basis looking along -d (light comes from d).
        up = np.array([0.0, 1.0, 0.0]) if abs(d[1]) < 0.9 else np.array([1.0, 0.0, 0.0])
        ax = np.cross(up, d)
        ax /= np.linalg.norm(ax)
        ay = np.cross(d, ax)

        def project(p):
            rel = p - centre
            x = ((rel @ ax) / extent * 0.5 + 0.5) * (res - 1)
            y = ((rel @ ay) / extent * 0.5 + 0.5) * (res - 1)
            return x, y, rel @ d  # larger depth = closer to the light

        sx, sy, sd = project(samples)
        depth = np.full((res + 1, res + 1), -np.inf)
        ix = np.clip(np.floor(sx).astype(int), 0, res - 1)
        iy = np.clip(np.floor(sy).astype(int), 0, res - 1)
        for ox in (0, 1):
            for oy in (0, 1):
                np.maximum.at(depth, (iy + oy, ix + ox), sd)
        vx, vy, vd = project(positions)
        jx = np.clip(np.round(vx).astype(int), 0, res)
        jy = np.clip(np.round(vy).astype(int), 0, res)
        cosine = normals @ d
        facing = cosine > 0
        tangent = np.sqrt(np.clip(1.0 - cosine ** 2, 0.0, 1.0)) / np.maximum(cosine, 0.05)
        slope_bias = bias + 0.3 * np.minimum(tangent, 4.0)
        lit = vd + slope_bias >= depth[jy, jx]
        visible += np.where(facing & lit, cosine, 0.0)
        weight += np.where(facing, cosine, 0.0)
    ao = np.where(weight > 0, visible / np.maximum(weight, 1e-6), 1.0)
    return np.clip(ao, 0.0, 1.0)


def smooth_vertex_field(values, triangles, iterations=4):
    """Umbrella-average a per-vertex scalar over mesh edges to remove
    depth-map sampling noise (keeps large-scale occlusion intact)."""
    tri = np.asarray(triangles).reshape(-1, 3)
    a = np.concatenate([tri[:, 0], tri[:, 1], tri[:, 2]])
    b = np.concatenate([tri[:, 1], tri[:, 2], tri[:, 0]])
    count = len(values)
    out = values.astype(np.float64).copy()
    for _ in range(iterations):
        acc = np.zeros(count)
        num = np.zeros(count)
        np.add.at(acc, a, out[b])
        np.add.at(acc, b, out[a])
        np.add.at(num, a, 1.0)
        np.add.at(num, b, 1.0)
        out = np.where(num > 0, 0.5 * out + 0.5 * acc / np.maximum(num, 1.0), out)
    return out


def quantize_int16(deltas):
    peak = float(np.abs(deltas).max())
    scale = peak / 32767.0 if peak > 0 else 1.0
    return np.round(deltas / scale).astype(np.int16), scale


def main():
    if len(sys.argv) != 3:
        print(__doc__)
        sys.exit(1)
    model_dir, out_dir = sys.argv[1], sys.argv[2]
    os.makedirs(out_dir, exist_ok=True)
    config = ict_mesh.read_config(model_dir)
    neutral = ict_mesh.read_neutral(os.path.join(model_dir, 'generic_neutral_mesh.obj'))
    base = neutral['positions']
    count = len(base)

    # Triangulated original-topology faces (for normals / AO / components).
    tri_list = []
    for _material, faces in neutral['groups']:
        for face in faces:
            for k in range(1, len(face) - 1):
                tri_list.append((face[0][0], face[k][0], face[k + 1][0]))
    triangles = np.asarray(tri_list, dtype=np.int64)
    base_normals = ict_mesh.vertex_normals(base, triangles)

    # Separate the tongue from the gums: the tongue consists of the narrow UV
    # islands (upper surface + underside) that sit low in the mouth cavity.
    islands = uv_islands(dict(neutral['groups'])['M_GumsTongue'])
    tongue = []
    for verts in islands:
        p = base[verts]
        if len(verts) > 200 and np.abs(p[:, 0]).max() < 2.1 and p[:, 1].max() < -2.8:
            tongue.extend(verts)
    tongue_set = set(tongue)
    print('tongue vertices', len(tongue))

    # --- render vertices (split on UV seams) --------------------------------
    key_to_render = {}
    render_src = []
    render_uv = []
    render_part = []
    groups_out = []
    indices = []
    materials = {m: faces for m, faces in neutral['groups']}
    for group_name, material in GROUP_ORDER:
        start = len(indices)
        for face in materials[material]:
            corners = []
            for vi, ti in face:
                key = (material if material in ('M_Face', 'M_BackHead') else material, vi, ti)
                if material in ('M_Face', 'M_BackHead'):
                    key = ('skin', vi, ti)
                rid = key_to_render.get(key)
                if rid is None:
                    rid = len(render_src)
                    key_to_render[key] = rid
                    render_src.append(vi)
                    render_uv.append(remap_uv(material, neutral['uvs'][ti]))
                    render_part.append(part_of_vertex(vi, tongue_set))
                corners.append(rid)
            for k in range(1, len(corners) - 1):
                indices.extend((corners[0], corners[k], corners[k + 1]))
        if groups_out and groups_out[-1]['name'] == group_name:
            groups_out[-1]['count'] += len(indices) - start
        else:
            groups_out.append({'name': group_name, 'start': start, 'count': len(indices) - start})
    render_src = np.asarray(render_src, dtype=np.uint32)
    render_uv = np.asarray(render_uv, dtype=np.float32)
    render_part = np.asarray(render_part, dtype=np.uint8)
    indices = np.asarray(indices, dtype=np.uint32)
    print('render vertices', len(render_src), 'triangles', len(indices) // 3)

    # --- ambient occlusion --------------------------------------------------
    occluder = np.ones(count, dtype=bool)
    r = ict_mesh.PART_RANGES
    occluder[r['lacrimal_left'][0]:r['eye_occlusion_right'][1]] = False
    occluder[r['eyelashes_left'][0]:] = False
    ao = bake_ambient_occlusion(base, triangles, base_normals, occluder)
    ao = smooth_vertex_field(ao, triangles, iterations=6)
    print('ao range', ao.min(), ao.mean())

    # --- expressions --------------------------------------------------------
    blobs = []
    offset = 0

    def push(array):
        nonlocal offset
        data = np.ascontiguousarray(array).tobytes()
        pad = (-len(data)) % 4
        blobs.append(data + b'\0' * pad)
        start = offset
        offset += len(data) + pad
        return start

    layout = {}
    layout['positions'] = push((base[render_src] * CM_TO_M).astype(np.float32))
    layout['normals'] = push(base_normals[render_src].astype(np.float32))
    layout['uvs'] = push(render_uv)
    layout['source'] = push(render_src)
    layout['part'] = push(render_part)
    layout['ao'] = push(np.round(ao * 255).astype(np.uint8))
    layout['indices'] = push(indices)

    expressions = []
    names = list(config['expressions'])
    for name in names:
        shape = ict_mesh.read_positions(os.path.join(model_dir, name + '.obj'))
        delta = shape - base
        # Eyeball rotation is driven procedurally; drop any eyeball motion.
        delta[r['eyeball_left'][0]:r['eyeball_right'][1]] = 0.0
        normal_delta = ict_mesh.vertex_normals(shape, triangles) - base_normals
        mag = np.linalg.norm(delta, axis=1)
        nmag = np.linalg.norm(normal_delta, axis=1)
        verts = np.nonzero((mag > 2e-4) | (nmag > 4e-3))[0].astype(np.uint32)
        q, scale = quantize_int16(delta[verts] * CM_TO_M)
        nq = np.clip(np.round(normal_delta[verts] * 127.0 / 2.0), -127, 127).astype(np.int8)
        expressions.append({
            'name': name,
            'count': int(len(verts)),
            'vertices': push(verts),
            'deltas': push(q),
            'normals': push(nq),
            'scale': scale,
        })
        print('expr', name, len(verts))

    # Synthetic tongueOut (not part of the ICT set): push the tongue forward,
    # weighted towards its tip, and slightly down.
    tongue_idx = np.asarray(sorted(tongue), dtype=np.int64)
    tz = base[tongue_idx, 2]
    w = np.clip((tz - tz.min()) / max(1e-6, tz.max() - tz.min()), 0, 1) ** 1.5
    tdelta = np.zeros((len(tongue_idx), 3))
    tdelta[:, 2] = 2.2 * w
    tdelta[:, 1] = -0.45 * w
    q, scale = quantize_int16(tdelta * CM_TO_M)
    expressions.append({
        'name': 'tongueOut',
        'count': int(len(tongue_idx)),
        'vertices': push(tongue_idx.astype(np.uint32)),
        'deltas': push(q),
        'normals': push(np.zeros((len(tongue_idx), 3), dtype=np.int8)),
        'scale': scale,
    })

    identity = []
    for k in range(IDENTITY_MODES):
        shape = ict_mesh.read_positions(os.path.join(model_dir, 'identity%03d.obj' % k))
        q, scale = quantize_int16((shape - base) * CM_TO_M)
        identity.append({'offset': push(q), 'scale': scale})

    # Landmarks (Multi-PIE 68) and eye pivots for the renderer.
    landmarks = [int(i) for i in config['idx_to_landmark_verts']]
    meta = {
        'format': 'seimas-ict-head',
        'version': 1,
        'units': 'm',
        'sourceVertexCount': int(count),
        'vertexCount': int(len(render_src)),
        'indexCount': int(len(indices)),
        'layout': layout,
        'groups': groups_out,
        'expressions': expressions,
        'identity': identity,
        'landmarks': landmarks,
        'parts': {
            'skin': PART_SKIN, 'mouthSocket': PART_MOUTH_SOCKET, 'eyeSocket': PART_EYE_SOCKET,
            'gums': PART_GUMS, 'tongue': PART_TONGUE, 'teeth': PART_TEETH,
            'scleraLeft': PART_SCLERA_L, 'scleraRight': PART_SCLERA_R,
            'irisLeft': PART_IRIS_L, 'irisRight': PART_IRIS_R,
            'lacrimal': PART_LACRIMAL, 'eyeBlend': PART_EYE_BLEND,
            'occlusion': PART_OCCLUSION, 'lashes': PART_LASHES,
        },
        'ranges': {k: list(v) for k, v in ict_mesh.PART_RANGES.items()},
        'irisRanges': [list(ict_mesh.IRIS_LEFT), list(ict_mesh.IRIS_RIGHT)],
        'scleraRanges': [list(ict_mesh.SCLERA_LEFT), list(ict_mesh.SCLERA_RIGHT)],
        'byteLength': offset,
    }
    with open(os.path.join(out_dir, 'ict_head.bin'), 'wb') as handle:
        for blob in blobs:
            handle.write(blob)
    with open(os.path.join(out_dir, 'ict_head.json'), 'w', encoding='utf-8') as handle:
        json.dump(meta, handle, separators=(',', ':'))
    print('wrote', offset, 'bytes')


if __name__ == '__main__':
    main()
