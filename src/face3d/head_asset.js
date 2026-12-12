// Loader for the morphable head asset produced by tools/face_assets/build_head_mesh.py.
// The asset is derived from the ICT FaceKit light model (MIT): one shared
// topology with 53 ARKit-style expression shapes (+ synthetic tongueOut) and
// PCA identity modes, so every speaker gets a synthetic, non-photographic face.
import * as THREE from 'three';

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

        this.identityModes = meta.identity.map(mode => ({
            data: new Int16Array(buffer, mode.offset, this.sourceCount * 3),
            scale: mode.scale
        }));
        this.expressionNames = meta.expressions.map(e => e.name);
        this._expressionIndex = new Map(this.expressionNames.map((name, i) => [name, i]));
        this.landmarks = meta.landmarks;
    }

    expressionIndex(name) {
        const idx = this._expressionIndex.get(name);
        return idx === undefined ? -1 : idx;
    }

    /** Dense per-source-vertex expression deltas (metres) for one shape. */
    sourceExpressionDelta(index) {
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

    /** Builds the shared head geometry with expression morph targets. */
    createGeometry() {
        const n = this.vertexCount;
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(this.renderPositions), 3));
        geometry.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(this.renderNormals), 3));
        geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(this.uvs), 2));
        const partF = new Float32Array(n);
        for (let i = 0; i < n; i++) partF[i] = this.part[i];
        geometry.setAttribute('aPart', new THREE.BufferAttribute(partF, 1));
        geometry.setAttribute('aAo', new THREE.BufferAttribute(new Uint8Array(this.ao), 1, true));
        geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(this.indices), 1));
        for (const g of this.meta.groups) geometry.addGroup(g.start, g.count, this.meta.groups.indexOf(g));
        geometry.userData.groupNames = this.meta.groups.map(g => g.name);

        // Map source vertex -> list of render vertices (UV seams duplicate vertices).
        const firstRender = new Int32Array(this.sourceCount).fill(-1);
        const nextRender = new Int32Array(n).fill(-1);
        for (let i = n - 1; i >= 0; i--) {
            const s = this.source[i];
            nextRender[i] = firstRender[s];
            firstRender[s] = i;
        }
        const morphPos = [];
        const morphNrm = [];
        for (const e of this.meta.expressions) {
            const verts = new Uint32Array(this.buffer, e.vertices, e.count);
            const deltas = new Int16Array(this.buffer, e.deltas, e.count * 3);
            const ndeltas = new Int8Array(this.buffer, e.normals, e.count * 3);
            const p = new Float32Array(n * 3);
            const q = new Float32Array(n * 3);
            for (let k = 0; k < e.count; k++) {
                const dx = deltas[k * 3] * e.scale;
                const dy = deltas[k * 3 + 1] * e.scale;
                const dz = deltas[k * 3 + 2] * e.scale;
                const nx = ndeltas[k * 3] * (2 / 127);
                const ny = ndeltas[k * 3 + 1] * (2 / 127);
                const nz = ndeltas[k * 3 + 2] * (2 / 127);
                for (let r = firstRender[verts[k]]; r >= 0; r = nextRender[r]) {
                    p[r * 3] = dx; p[r * 3 + 1] = dy; p[r * 3 + 2] = dz;
                    q[r * 3] = nx; q[r * 3 + 1] = ny; q[r * 3 + 2] = nz;
                }
            }
            const pa = new THREE.BufferAttribute(p, 3);
            pa.name = e.name;
            morphPos.push(pa);
            morphNrm.push(new THREE.BufferAttribute(q, 3));
        }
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
        if (typeof extra === 'function') extra(out);
        return out;
    }

    sourceNormals(sourcePositions) {
        const normals = new Float32Array(sourcePositions.length);
        const t = this.sourceTriangles;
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
        const normals = this.sourceNormals(sourcePositions);
        const pos = geometry.attributes.position.array;
        const nrm = geometry.attributes.normal.array;
        for (let i = 0; i < this.vertexCount; i++) {
            const s = this.source[i] * 3;
            pos[i * 3] = sourcePositions[s];
            pos[i * 3 + 1] = sourcePositions[s + 1];
            pos[i * 3 + 2] = sourcePositions[s + 2];
            nrm[i * 3] = normals[s];
            nrm[i * 3 + 1] = normals[s + 1];
            nrm[i * 3 + 2] = normals[s + 2];
        }
        geometry.attributes.position.needsUpdate = true;
        geometry.attributes.normal.needsUpdate = true;
        return normals;
    }
}
