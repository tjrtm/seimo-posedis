"""Loading helpers for the ICT FaceKit (light) morphable head model.

The ICT FaceKit ships every shape as a full OBJ with identical topology.
These helpers parse the generic neutral mesh (positions, UVs, faces grouped
by material) and individual shape OBJs (positions only).
"""

import json
import os

import numpy as np

# Vertex ranges documented in the ICT FaceKit README (0-indexed, inclusive end + 1).
PART_RANGES = {
    'face': (0, 9409),
    'head_neck': (9409, 11248),
    'mouth_socket': (11248, 13294),
    'eye_socket_left': (13294, 13678),
    'eye_socket_right': (13678, 14062),
    'gums_tongue': (14062, 17039),
    'teeth': (17039, 21451),
    'eyeball_left': (21451, 23021),
    'eyeball_right': (23021, 24591),
    'lacrimal_left': (24591, 24795),
    'lacrimal_right': (24795, 24999),
    'eye_blend_left': (24999, 25023),
    'eye_blend_right': (25023, 25047),
    'eye_occlusion_left': (25047, 25199),
    'eye_occlusion_right': (25199, 25351),
    'eyelashes_left': (25351, 26035),
    'eyelashes_right': (26035, 26719),
}

SCLERA_LEFT = (21451, 22221)
IRIS_LEFT = (22221, 23021)
SCLERA_RIGHT = (23021, 23791)
IRIS_RIGHT = (23791, 24591)


def read_positions(path):
    """Return an (N, 3) float64 array with the `v` records of an OBJ file."""
    rows = []
    with open(path, 'r', encoding='utf-8') as handle:
        for line in handle:
            if line.startswith('v '):
                parts = line.split()
                rows.append((float(parts[1]), float(parts[2]), float(parts[3])))
    return np.asarray(rows, dtype=np.float64)


def read_neutral(path):
    """Parse the neutral mesh.

    Returns a dict with positions (N,3), uvs (M,2) and `groups`, an ordered
    list of (material_name, faces) where each face is a list of
    (vertex_index, uv_index) tuples.
    """
    positions = []
    uvs = []
    groups = []
    current = None
    with open(path, 'r', encoding='utf-8') as handle:
        for line in handle:
            if line.startswith('v '):
                parts = line.split()
                positions.append((float(parts[1]), float(parts[2]), float(parts[3])))
            elif line.startswith('vt '):
                parts = line.split()
                uvs.append((float(parts[1]), float(parts[2])))
            elif line.startswith('usemtl '):
                current = (line.split()[1], [])
                groups.append(current)
            elif line.startswith('f '):
                face = []
                for token in line.split()[1:]:
                    bits = token.split('/')
                    face.append((int(bits[0]) - 1, int(bits[1]) - 1))
                current[1].append(face)
    return {
        'positions': np.asarray(positions, dtype=np.float64),
        'uvs': np.asarray(uvs, dtype=np.float64),
        'groups': groups,
    }


def read_config(model_dir):
    with open(os.path.join(model_dir, 'vertex_indices.json'), 'r', encoding='utf-8') as handle:
        return json.load(handle)


def vertex_normals(positions, triangles):
    """Area weighted vertex normals for an indexed triangle list."""
    v0 = positions[triangles[:, 0]]
    v1 = positions[triangles[:, 1]]
    v2 = positions[triangles[:, 2]]
    face_n = np.cross(v1 - v0, v2 - v0)
    normals = np.zeros_like(positions)
    for corner in range(3):
        np.add.at(normals, triangles[:, corner], face_n)
    length = np.linalg.norm(normals, axis=1, keepdims=True)
    length[length < 1e-12] = 1.0
    return normals / length
