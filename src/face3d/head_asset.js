// Loader for the morphable head asset produced by tools/face_assets/build_head_mesh.py.
// The asset is derived from the ICT FaceKit light model (MIT): one shared
// topology with 53 ARKit-style expression shapes (+ synthetic tongueOut) and
// PCA identity modes, so every speaker gets a synthetic, non-photographic face.
import * as THREE from 'three';

// Share of the mandible's rigid jaw-open motion the tongue follows (the rest
// keeps the source shape's own tongue motion).
const TONGUE_JAW_FOLLOW = 0.7;
// Share of the identity offset around the eyes replaced by the eyeball's own.
const EYE_IDENTITY_DAMP = 0.85;

function smoothstep(a, b, x) {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
}

export const ARKIT_NAMES = [
    'eyeBlinkLeft', 'eyeLookDownLeft', 'eyeLookInLeft', 'eyeLookOutLeft', 'eyeLookUpLeft', 'eyeSquintLeft', 'eyeWideLeft',
    'eyeBlinkRight', 'eyeLookDownRight', 'eyeLookInRight', 'eyeLookOutRight', 'eyeLookUpRight', 'eyeSquintRight', 'eyeWideRight',
    'jawForward', 'jawLeft', 'jawRight', 'jawOpen',
    'mouthClose', 'mouthFunnel', 'mouthPucker', 'mouthLeft', 'mouthRight',
    'mouthSmileLeft', 'mouthSmileRight', 'mouthFrownLeft', 'mouthFrownRight',
    'mouthDimpleLeft', 'mouthDimpleRight', 'mouthStretchLeft', 'mouthStretchRight',
    'mouthRollLower', 'mouthRollUpper', 'mouthShrugLower', 'mouthShrugUpper',
    'mouthPressLeft', 'mouthPressRight', 'mouthLowerDownLeft', 'mouthLowerDownRight',
    'mouthUpperUpLeft', 'mouthUpperUpRight',
    'browDownLeft', 'browDownRight', 'browInnerUp', 'browOuterUpLeft', 'browOuterUpRight',
    'cheekPuff', 'cheekSquintLeft', 'cheekSquintRight',
    'noseSneerLeft', 'noseSneerRight', 'tongueOut'
];

// ARKit name -> asset morph target names (ICT uses _L/_R suffixes and splits
// browInnerUp / cheekPuff per side).
export function assetTargetsForArkit(name) {
    if (name === 'browInnerUp') return ['browInnerUp_L', 'browInnerUp_R'];
    if (name === 'cheekPuff') return ['cheekPuff_L', 'cheekPuff_R'];
    if (name.endsWith('Left')) return [name.slice(0, -4) + '_L'];
    if (name.endsWith('Right')) return [name.slice(0, -5) + '_R'];
    return [name];
}

export async function loadHeadAsset(baseUrl, signal) {
    const [metaRes, binRes] = await Promise.all([
        fetch(baseUrl + 'ict_head.json', { signal }),
        fetch(baseUrl + 'ict_head.bin', { signal })
    ]);
    if (!metaRes.ok || !binRes.ok) {
        throw new Error('Head asset request failed: ' + metaRes.status + '/' + binRes.status);
    }
    const meta = await metaRes.json();
    const buffer = await binRes.arrayBuffer();
    if (meta.format !== 'seimas-ict-head' || buffer.byteLength < meta.byteLength) {
        throw new Error('Unexpected head asset format');
    }
    return new HeadAsset(meta, buffer);
}

export class HeadAsset {
    constructor(meta, buffer) {
        this.meta = meta;
        this.buffer = buffer;
        const L = meta.layout;
        const n = meta.vertexCount;
        this.vertexCount = n;
        this.sourceCount = meta.sourceVertexCount;
        this.renderPositions = new Float32Array(buffer, L.positions, n * 3);
        this.renderNormals = new Float32Array(buffer, L.normals, n * 3);
        this.uvs = new Float32Array(buffer, L.uvs, n * 2);
        this.source = new Uint32Array(buffer, L.source, n);
        this.part = new Uint8Array(buffer, L.part, n);
        this.ao = new Uint8Array(buffer, L.ao, n);
        this.indices = new Uint32Array(buffer, L.indices, meta.indexCount);
        this.parts = meta.parts;

        // Neutral positions on the source (welded) topology.
        this.sourcePositions = new Float32Array(this.sourceCount * 3);
        for (let i = 0; i < n; i++) {
            const s = this.source[i] * 3;
            this.sourcePositions[s] = this.renderPositions[i * 3];
            this.sourcePositions[s + 1] = this.renderPositions[i * 3 + 1];
            this.sourcePositions[s + 2] = this.renderPositions[i * 3 + 2];
        }
        // Welded triangle list for seam-free normals.
        this.sourceTriangles = new Uint32Array(this.indices.length);
        for (let i = 0; i < this.indices.length; i++) {
            this.sourceTriangles[i] = this.source[this.indices[i]];
        }
        // First render vertex for each source vertex (for sampling attributes).
        this.renderOfSource = new Int32Array(this.sourceCount).fill(-1);
        for (let i = 0; i < n; i++) {
            if (this.renderOfSource[this.source[i]] < 0) this.renderOfSource[this.source[i]] = i;
        }

        // Part id per source vertex (skin, mouth socket, gums, tongue, ...).
        this.sourcePart = new Uint8Array(this.sourceCount);
        for (let s = 0; s < this.sourceCount; s++) {
            const r = this.renderOfSource[s];
            if (r >= 0) this.sourcePart[s] = this.part[r];
        }

        this.identityModes = meta.identity.map(mode => ({
            data: new Int16Array(buffer, mode.offset, this.sourceCount * 3),
            scale: mode.scale
        }));
        this.expressionNames = meta.expressions.map(e => e.name);
        this._expressionIndex = new Map(this.expressionNames.map((name, i) => [name, i]));
        this.landmarks = meta.landmarks;
        this._fitMouthInterior();
        this._refine();
    }

    /**
     * Mouth interior placement. The source tongue rests high (its dorsum
     * above the lip line, as it lies against the palate), and the jaw-open
     * shape moves it only about 40% as far as the lower teeth, so an open
     * mouth showed a wall of tongue filling the opening with no oral cavity
     * behind it. The tongue's dorsum is lowered at rest (the underside
     * stays), and its jaw-open motion follows the rigid motion of the
     * mandible (fitted to the lower teeth) for the most part, so it rests low
     * behind the lower incisors with the dark cavity above it.
     */
    _fitMouthInterior() {
        const P = this.sourcePositions;
        const part = this.sourcePart;
        const tongue = this.parts.tongue;
        const [g0, g1] = this.meta.ranges.gums_tongue;
        this._tongueVerts = [];
        for (let s = g0; s < g1; s++) {
            if (part[s] !== tongue) continue;
            this._tongueVerts.push(s);
            const y = P[s * 3 + 1], z = P[s * 3 + 2];
            // Top of the dorsum drops most; the tip (front) and underside less.
            const drop = 0.005 * smoothstep(-0.05, -0.031, y) * (1 - 0.5 * smoothstep(0.084, 0.097, z));
            P[s * 3 + 1] = y - drop;
        }
        // Rigid mandible motion of the jaw-open shape (2D, sagittal plane).
        const ji = this.expressionIndex('jawOpen');
        this._jawFit = null;
        if (ji < 0) return;
        const d = this._rawExpressionDelta(ji);
        const [t0, t1] = this.meta.ranges.teeth;
        let n = 0, ay = 0, az = 0, by = 0, bz = 0;
        const pts = [];
        for (let s = t0; s < t1; s++) {
            if (Math.hypot(d[s * 3 + 1], d[s * 3 + 2]) < 0.008) continue;   // lower teeth only
            const py = P[s * 3 + 1], pz = P[s * 3 + 2];
            const qy = py + d[s * 3 + 1], qz = pz + d[s * 3 + 2];
            pts.push(py, pz, qy, qz);
            ay += py; az += pz; by += qy; bz += qz; n++;
        }
        if (n < 10) return;
        ay /= n; az /= n; by /= n; bz /= n;
        let sxx = 0, sxy = 0;
        for (let k = 0; k < pts.length; k += 4) {
            const py = pts[k] - ay, pz = pts[k + 1] - az, qy = pts[k + 2] - by, qz = pts[k + 3] - bz;
            sxx += py * qy + pz * qz;
            sxy += py * qz - pz * qy;
        }
        const angle = Math.atan2(sxy, sxx);
        this._jawFit = { angle, ay, az, by, bz };
    }

    // Jaw-open deltas of the tongue: mostly the fitted mandible motion.
    _patchExpressionDelta(index, d) {
        if (!this._jawFit || index !== this.expressionIndex('jawOpen')) return d;
        const { angle, ay, az, by, bz } = this._jawFit;
        const c = Math.cos(angle), s = Math.sin(angle);
        const P = this.sourcePositions;
        for (const v of this._tongueVerts) {
            const py = P[v * 3 + 1] - ay, pz = P[v * 3 + 2] - az;
            // Rotation of (y, z): z' = c z + s y ... sign follows the fit above.
            const qy = by + c * py - s * pz;
            const qz = bz + s * py + c * pz;
            const ry = qy - P[v * 3 + 1], rz = qz - P[v * 3 + 2];
            const k = TONGUE_JAW_FOLLOW;
            d[v * 3 + 1] += (ry - d[v * 3 + 1]) * k;
            d[v * 3 + 2] += (rz - d[v * 3 + 2]) * k;
        }
        return d;
    }

    _rawExpressionDelta(index) {
        const e = this.meta.expressions[index];
        const verts = new Uint32Array(this.buffer, e.vertices, e.count);
        const deltas = new Int16Array(this.buffer, e.deltas, e.count * 3);
        const out = new Float32Array(this.sourceCount * 3);
        for (let k = 0; k < e.count; k++) {
            const s = verts[k] * 3;
            out[s] = deltas[k * 3] * e.scale;
            out[s + 1] = deltas[k * 3 + 1] * e.scale;
            out[s + 2] = deltas[k * 3 + 2] * e.scale;
        }
        return out;
    }

    /**
     * Adaptive one-level subdivision of the regions that read polygonal in
     * close-up (lips and the inner lip edge, nostrils and nose tip, eyelids,
     * Triangles there are split 1:4 and their
     * neighbours 1:2 / 1:3 (red-green refinement), so the mesh stays
     * crack-free. New vertices use the interpolating butterfly stencil on
     * the welded topology: original vertices keep their positions and
     * indices, so everything that addresses source vertices (sculpting,
     * landmarks, hair roots, wardrobe, identity modes) is unaffected. The
     * stencil is linear, so identity bakes and expression deltas of the new
     * vertices are the same weighted sums of original vertices.
     *
     * Only the render topology changes: `vertexCount`, `indices`, `uvs`,
     * `part`, `ao`, `source` describe the refined mesh; render vertex i <
     * `baseVertexCount` is the original one. New source ids start at
     * `sourceCount` and are only meaningful inside this class.
     */
    _refine() {
        const n0 = this.vertexCount;
        const S0 = this.sourceCount;
        const P = this.sourcePositions;
        const tri = this.sourceTriangles;
        const triCount = tri.length / 3;
        const edgeKey = (a, b) => a < b ? a * S0 + b : b * S0 + a;
        // Welded edge -> opposite vertices (manifold edges have two).
        const opp = new Map();
        for (let t = 0; t < triCount; t++) {
            for (let k = 0; k < 3; k++) {
                const a = tri[t * 3 + k], b = tri[t * 3 + (k + 1) % 3], c = tri[t * 3 + (k + 2) % 3];
                const key = edgeKey(a, b);
                const list = opp.get(key);
                if (list) list.push(c); else opp.set(key, [c]);
            }
        }
        // Region selection on the neutral head (metres, source coordinates).
        const selected = new Uint8Array(triCount);
        const groupOfIndex = new Uint8Array(triCount);
        this.meta.groups.forEach((g, gi) => groupOfIndex.fill(gi, g.start / 3, (g.start + g.count) / 3));
        const skinGroup = this.meta.groups.findIndex(g => g.name === 'skin');
        const mouthGroup = this.meta.groups.findIndex(g => g.name === 'mouth');
        for (let t = 0; t < triCount; t++) {
            const gi = groupOfIndex[t];
            if (gi !== skinGroup && gi !== mouthGroup) continue;
            let x = 0, y = 0, z = 0;
            for (let k = 0; k < 3; k++) {
                const v = tri[t * 3 + k] * 3;
                x += P[v]; y += P[v + 1]; z += P[v + 2];
            }
            x = Math.abs(x / 3); y /= 3; z /= 3;
            let hit;
            if (gi === mouthGroup) hit = z > 0.1 && x < 0.03 && y > -0.05 && y < -0.018;          // inner lip edge
            else {
                hit = (x < 0.034 && y > -0.05 && y < -0.012 && z > 0.096)                         // lips and mouth corners
                    || (x < 0.022 && y > -0.012 && y < 0.012 && z > 0.106)                         // nose tip, alae, nostrils
                    || (x > 0.013 && x < 0.048 && y > 0.018 && y < 0.042 && z > 0.082);            // lid margins
            }
            if (hit) selected[t] = 1;
        }
        // Edges to split: every edge of a selected triangle.
        const split = new Map();          // welded edge key -> new source id
        const stencils = [];              // per new source vertex: [src, w, src, w, ...]
        const findOpp = (a, b, notV) => {
            const list = opp.get(edgeKey(a, b));
            if (!list || list.length !== 2) return -1;
            return list[0] === notV ? list[1] : list[1] === notV ? list[0] : -1;
        };
        for (let t = 0; t < triCount; t++) {
            if (!selected[t]) continue;
            for (let k = 0; k < 3; k++) {
                const a = tri[t * 3 + k], b = tri[t * 3 + (k + 1) % 3];
                const key = edgeKey(a, b);
                if (split.has(key)) continue;
                split.set(key, S0 + stencils.length);
                const list = opp.get(key);
                let st = [a, 0.5, b, 0.5];
                if (list && list.length === 2) {
                    const [c, d] = list;
                    // Butterfly wings: across the four outer edges of the two triangles.
                    const w = [findOpp(a, c, b), findOpp(b, c, a), findOpp(a, d, b), findOpp(b, d, a)];
                    if (w.every(v => v >= 0)) {
                        st = [a, 0.5, b, 0.5, c, 0.125, d, 0.125, w[0], -0.0625, w[1], -0.0625, w[2], -0.0625, w[3], -0.0625];
                    }
                }
                stencils.push(st);
            }
        }
        const S1 = S0 + stencils.length;

        // Render topology: new render vertex per (render edge, split welded edge);
        // UV seams give several render vertices for one new source vertex.
        const idx = this.indices;
        const renderNew = new Map();      // render edge key -> new render index
        const newSource = [];
        const newEnds = [];
        const rKey = (a, b) => a < b ? a * n0 + b : b * n0 + a;
        const midOf = (ra, rb) => {
            const key = rKey(ra, rb);
            let r = renderNew.get(key);
            if (r === undefined) {
                r = n0 + newSource.length;
                renderNew.set(key, r);
                newSource.push(split.get(edgeKey(this.source[ra], this.source[rb])));
                newEnds.push(ra, rb);
            }
            return r;
        };
        const groups = this.meta.groups.map(g => ({ name: g.name, tris: [] }));
        for (let t = 0; t < triCount; t++) {
            const out = groups[groupOfIndex[t]].tris;
            const r = [idx[t * 3], idx[t * 3 + 1], idx[t * 3 + 2]];
            const s = r.map(v => this.source[v]);
            const m = [0, 1, 2].map(k => split.has(edgeKey(s[k], s[(k + 1) % 3])) ? midOf(r[k], r[(k + 1) % 3]) : -1);
            const cnt = (m[0] >= 0) + (m[1] >= 0) + (m[2] >= 0);
            if (cnt === 0) {
                out.push(r[0], r[1], r[2]);
            } else if (cnt === 3) {
                out.push(r[0], m[0], m[2], m[0], r[1], m[1], m[2], m[1], r[2], m[0], m[1], m[2]);
            } else if (cnt === 1) {
                const k = m.findIndex(v => v >= 0);
                const a = r[k], b = r[(k + 1) % 3], c = r[(k + 2) % 3];
                out.push(a, m[k], c, m[k], b, c);
            } else {
                // Two split edges: the unsplit edge is k; corner opposite it is c.
                const k = m.findIndex(v => v < 0);
                const a = r[k], b = r[(k + 1) % 3], c = r[(k + 2) % 3];
                const mbc = m[(k + 1) % 3], mca = m[(k + 2) % 3];
                out.push(mca, mbc, c, a, b, mbc, a, mbc, mca);
            }
        }
        const n1 = n0 + newSource.length;
        const indices = new Uint32Array(groups.reduce((sum, g) => sum + g.tris.length, 0));
        let o = 0;
        this.refinedGroups = groups.map(g => {
            const start = o;
            indices.set(g.tris, o);
            o += g.tris.length;
            return { name: g.name, start, count: g.tris.length };
        });
        const grow = (arr, size) => { const a = new arr.constructor(size); a.set(arr); return a; };
        const uvs = grow(this.uvs, n1 * 2);
        const part = grow(this.part, n1);
        const ao = grow(this.ao, n1);
        const source = grow(this.source, n1);
        for (let i = 0; i < newSource.length; i++) {
            const r = n0 + i, a = newEnds[i * 2], b = newEnds[i * 2 + 1];
            uvs[r * 2] = (uvs[a * 2] + uvs[b * 2]) * 0.5;
            uvs[r * 2 + 1] = (uvs[a * 2 + 1] + uvs[b * 2 + 1]) * 0.5;
            part[r] = part[a] === part[b] ? part[a] : Math.min(part[a], part[b]);
            ao[r] = (ao[a] + ao[b] + 1) >> 1;
            source[r] = newSource[i];
        }
        this.baseVertexCount = n0;
        this.vertexCount = n1;
        this.indices = indices;
        this.uvs = uvs;
        this.part = part;
        this.ao = ao;
        this.source = source;
        this.refinedSourceCount = S1;
        // Flattened stencils for fast evaluation.
        const off = new Uint32Array(stencils.length + 1);
        for (let i = 0; i < stencils.length; i++) off[i + 1] = off[i] + stencils[i].length / 2;
        const sv = new Uint32Array(off[stencils.length]);
        const sw = new Float32Array(off[stencils.length]);
        stencils.forEach((st, i) => { for (let k = 0; k < st.length; k += 2) { sv[off[i] + k / 2] = st[k]; sw[off[i] + k / 2] = st[k + 1]; } });
        this._stencil = { off, sv, sw };
        // Welded refined triangles for normals.
        this.refinedTriangles = new Uint32Array(indices.length);
        for (let i = 0; i < indices.length; i++) this.refinedTriangles[i] = source[indices[i]];
        this.refineStats = { selectedTriangles: selected.reduce((a, b) => a + b, 0), newSourceVertices: stencils.length, renderVertices: n1, baseRenderVertices: n0, triangles: indices.length / 3, baseTriangles: triCount };
    }

    /** Source-space array (3 floats per vertex) extended to the refined vertex set. */
    refineSource(src) {
        const S0 = this.sourceCount;
        const out = new Float32Array(this.refinedSourceCount * 3);
        out.set(src.subarray(0, S0 * 3));
        const { off, sv, sw } = this._stencil;
        for (let i = 0; i < off.length - 1; i++) {
            let x = 0, y = 0, z = 0;
            for (let k = off[i]; k < off[i + 1]; k++) {
                const v = sv[k] * 3, w = sw[k];
                x += src[v] * w; y += src[v + 1] * w; z += src[v + 2] * w;
            }
            const d = (S0 + i) * 3;
            out[d] = x; out[d + 1] = y; out[d + 2] = z;
        }
        return out;
    }

    expressionIndex(name) {
        const idx = this._expressionIndex.get(name);
        return idx === undefined ? -1 : idx;
    }

    /** Dense per-source-vertex expression deltas (metres) for one shape. */
    sourceExpressionDelta(index) {
        return this._patchExpressionDelta(index, this._rawExpressionDelta(index));
    }

    /** Builds the shared head geometry with expression morph targets. */
    createGeometry() {
        const n = this.vertexCount;
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
        geometry.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
        geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(this.uvs), 2));
        const partF = new Float32Array(n);
        for (let i = 0; i < n; i++) partF[i] = this.part[i];
        geometry.setAttribute('aPart', new THREE.BufferAttribute(partF, 1));
        geometry.setAttribute('aAo', new THREE.BufferAttribute(new Uint8Array(this.ao), 1, true));
        geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(this.indices), 1));
        this.refinedGroups.forEach((g, gi) => geometry.addGroup(g.start, g.count, gi));
        geometry.userData.groupNames = this.refinedGroups.map(g => g.name);

        this.applyToGeometry(geometry, this.sourcePositions);
        // Map source vertex -> list of render vertices (UV seams duplicate vertices).
        const firstRender = new Int32Array(this.refinedSourceCount).fill(-1);
        const nextRender = new Int32Array(n).fill(-1);
        for (let i = n - 1; i >= 0; i--) {
            const s = this.source[i];
            nextRender[i] = firstRender[s];
            firstRender[s] = i;
        }
        const morphPos = [];
        const morphNrm = [];
        const S0 = this.sourceCount;
        const S1 = this.refinedSourceCount;
        const dPos = new Float32Array(S0 * 3);
        const dNrm = new Float32Array(S0 * 3);
        this.meta.expressions.forEach((e, ei) => {
            const verts = new Uint32Array(this.buffer, e.vertices, e.count);
            const deltas = new Int16Array(this.buffer, e.deltas, e.count * 3);
            const ndeltas = new Int8Array(this.buffer, e.normals, e.count * 3);
            const p = new Float32Array(n * 3);
            const q = new Float32Array(n * 3);
            dPos.fill(0);
            dNrm.fill(0);
            for (let k = 0; k < e.count; k++) {
                const v = verts[k] * 3;
                dPos[v] = deltas[k * 3] * e.scale;
                dPos[v + 1] = deltas[k * 3 + 1] * e.scale;
                dPos[v + 2] = deltas[k * 3 + 2] * e.scale;
                dNrm[v] = ndeltas[k * 3] * (2 / 127);
                dNrm[v + 1] = ndeltas[k * 3 + 1] * (2 / 127);
                dNrm[v + 2] = ndeltas[k * 3 + 2] * (2 / 127);
            }
            this._patchExpressionDelta(ei, dPos);
            // Same linear stencil as the positions (normal deltas: approximate).
            const rp = this.refineSource(dPos);
            const rn = this.refineSource(dNrm);
            for (let sv = 0; sv < S1; sv++) {
                if (sv < S0 && dPos[sv * 3] === 0 && dPos[sv * 3 + 1] === 0 && dPos[sv * 3 + 2] === 0 && dNrm[sv * 3] === 0 && dNrm[sv * 3 + 1] === 0 && dNrm[sv * 3 + 2] === 0) continue;
                const o3 = sv * 3;
                for (let r = firstRender[sv]; r >= 0; r = nextRender[r]) {
                    p[r * 3] = rp[o3]; p[r * 3 + 1] = rp[o3 + 1]; p[r * 3 + 2] = rp[o3 + 2];
                    q[r * 3] = rn[o3]; q[r * 3 + 1] = rn[o3 + 1]; q[r * 3 + 2] = rn[o3 + 2];
                }
            }
            const pa = new THREE.BufferAttribute(p, 3);
            pa.name = e.name;
            morphPos.push(pa);
            morphNrm.push(new THREE.BufferAttribute(q, 3));
        });
        geometry.morphAttributes.position = morphPos;
        geometry.morphAttributes.normal = morphNrm;
        geometry.morphTargetsRelative = true;
        geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0.02), 0.32);
        geometry.boundingBox = new THREE.Box3(new THREE.Vector3(-0.2, -0.3, -0.15), new THREE.Vector3(0.2, 0.2, 0.2));
        return geometry;
    }

    /**
     * Neutral identity positions on the source topology.
     * coefficients: PCA weights (~N(0,1)); extra: optional (src Float32Array) => void
     * hook that adds procedural sculpting deltas in place.
     */
    bakeIdentity(coefficients, extra) {
        const out = new Float32Array(this.sourcePositions);
        const count = Math.min(coefficients.length, this.identityModes.length);
        for (let m = 0; m < count; m++) {
            const w = coefficients[m];
            if (!w) continue;
            const { data, scale } = this.identityModes[m];
            const k = w * scale;
            for (let i = 0; i < out.length; i++) out[i] += data[i] * k;
        }
        this._dampEyeIdentity(out);
        if (typeof extra === 'function') extra(out);
        return out;
    }

    /**
     * The expression shapes (look-down lid travel, blinks) were built on the
     * mean eye: once strong identity modes moved the lids relative to the
     * eyeball, a lowered gaze sank the upper lid behind the cornea and the
     * iris showed through it as a dark blob. Around each eye the identity
     * offset is pulled towards the eyeball's own (rigid) offset, so the
     * lid/eyeball relationship stays close to the mean while the eye region
     * still moves, widens and tilts with the face (the structural eye
     * families in sculpt.js are applied afterwards and move eyeball and lids
     * together).
     */
    _dampEyeIdentity(out) {
        const src = this.sourcePositions;
        if (!this._eyeDamp) {
            const r = this.meta.ranges;
            const eyes = [r.eyeball_left, r.eyeball_right].filter(Boolean).map(([a, b]) => {
                const c = [0, 0, 0];
                for (let i = a; i < b; i++) for (let k = 0; k < 3; k++) c[k] += src[i * 3 + k];
                return { a, b, c: c.map(v => v / Math.max(1, b - a)) };
            });
            const verts = [];
            const weights = [];
            for (let i = 0; i < this.sourceCount; i++) {
                let total = 0;
                const w = eyes.map(e => {
                    if (i >= e.a && i < e.b) return 1;
                    const d = Math.hypot(src[i * 3] - e.c[0], src[i * 3 + 1] - e.c[1], src[i * 3 + 2] - e.c[2]);
                    return EYE_IDENTITY_DAMP * (1 - smoothstep(0.018, 0.034, d));
                });
                for (const v of w) total += v;
                if (total <= 1e-4) continue;
                if (total > 1) for (let k = 0; k < w.length; k++) w[k] /= total;
                verts.push(i);
                weights.push(...w);
            }
            this._eyeDamp = { eyes, verts: Int32Array.from(verts), weights: Float32Array.from(weights) };
        }
        const { eyes, verts, weights } = this._eyeDamp;
        if (!eyes.length) return;
        const offsets = eyes.map(e => {
            const d = [0, 0, 0];
            for (let i = e.a; i < e.b; i++) for (let k = 0; k < 3; k++) d[k] += out[i * 3 + k] - src[i * 3 + k];
            return d.map(v => v / Math.max(1, e.b - e.a));
        });
        const n = eyes.length;
        for (let j = 0; j < verts.length; j++) {
            const i = verts[j] * 3;
            for (let k = 0; k < 3; k++) {
                const d = out[i + k] - src[i + k];
                let nd = d;
                for (let e = 0; e < n; e++) nd += weights[j * n + e] * (offsets[e][k] - d);
                out[i + k] = src[i + k] + nd;
            }
        }
    }

    sourceNormals(sourcePositions, triangles = this.sourceTriangles) {
        const normals = new Float32Array(sourcePositions.length);
        const t = triangles;
        const p = sourcePositions;
        for (let i = 0; i < t.length; i += 3) {
            const a = t[i] * 3, b = t[i + 1] * 3, c = t[i + 2] * 3;
            const e1x = p[b] - p[a], e1y = p[b + 1] - p[a + 1], e1z = p[b + 2] - p[a + 2];
            const e2x = p[c] - p[a], e2y = p[c + 1] - p[a + 1], e2z = p[c + 2] - p[a + 2];
            const nx = e1y * e2z - e1z * e2y;
            const ny = e1z * e2x - e1x * e2z;
            const nz = e1x * e2y - e1y * e2x;
            normals[a] += nx; normals[a + 1] += ny; normals[a + 2] += nz;
            normals[b] += nx; normals[b + 1] += ny; normals[b + 2] += nz;
            normals[c] += nx; normals[c + 1] += ny; normals[c + 2] += nz;
        }
        for (let i = 0; i < normals.length; i += 3) {
            const l = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1;
            normals[i] /= l; normals[i + 1] /= l; normals[i + 2] /= l;
        }
        return normals;
    }

    /** Writes baked source positions (+ normals) into the render geometry. */
    applyToGeometry(geometry, sourcePositions) {
        // Render normals come from the refined triangles so the subdivided
        // surface shades smoothly; the returned normals are the original
        // topology's (the values hair and wardrobe work with).
        const normals = this.sourceNormals(sourcePositions);
        const refined = this.refineSource(sourcePositions);
        const rNormals = this.sourceNormals(refined, this.refinedTriangles);
        const pos = geometry.attributes.position.array;
        const nrm = geometry.attributes.normal.array;
        for (let i = 0; i < this.vertexCount; i++) {
            const s = this.source[i] * 3;
            pos[i * 3] = refined[s];
            pos[i * 3 + 1] = refined[s + 1];
            pos[i * 3 + 2] = refined[s + 2];
            nrm[i * 3] = rNormals[s];
            nrm[i * 3 + 1] = rNormals[s + 1];
            nrm[i * 3 + 2] = rNormals[s + 2];
        }
        geometry.attributes.position.needsUpdate = true;
        geometry.attributes.normal.needsUpdate = true;
        return normals;
    }
}
