// Procedural neck/shoulders and parliamentary clothing (suit jacket with
// lapels, shirt + collar + tie, or blazer + blouse), glasses and jewellery.
// The torso is a loft of superellipse cross-sections fitted to the speaker's
// baked neck; clothing layers are offsets of the same surface, so hair and
// clothes share one collider.
import * as THREE from 'three';
import { mulberry32 } from './persona.js';
import { patchHeadMaterial } from './shader_lib.js';

function smoothstep(a, b, x) {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
}

// ----------------------------------------------------------- torso model

const PROFILE_Y0 = -0.06;
const PROFILE_DY = 0.004;
const PROFILE_ROWS = 30;
const PROFILE_BINS = 48;

/**
 * Torso as a polar function around the neck axis: r(y, phi) (phi = 0 at the
 * front, +phi towards the character's left). A parametric shoulder/chest
 * superellipse is combined with the measured radius of the baked head mesh
 * (whose neck flares into the trapezius) so clothing always encloses it.
 */
export class TorsoModel {
    constructor(neck, persona) {
        this.neck = neck;               // { cx, cz, a, b, y, profile }
        this.female = persona.female;
        const build = persona.build;
        this.shoulder = (this.female ? 0.188 : 0.216) * (0.97 + build.fullness * 0.06) * (build.headScale / (this.female ? 0.94 : 1));
        this.chest = this.female ? 0.09 : 0.1 + build.fullness * 0.012;
        this.yTop = neck.y + 0.014;
        this.yBottom = -0.62;
    }

    /** Parametric section: half width, half depth, exponent, centre z. */
    section(y) {
        const n = this.neck;
        const a0 = n.a + 0.003;
        const yNeck = n.y - 0.012;             // where the trapezius starts
        const yShoulder = n.y - 0.062;         // acromion height
        let a;
        if (y >= yNeck) a = a0;
        else if (y >= yShoulder) {
            const u = (yNeck - y) / (yNeck - yShoulder);
            // Nearly straight trapezius line from the neck to the shoulder point.
            a = a0 + (this.shoulder * 0.9 - a0) * (0.15 * (1 - Math.pow(1 - u, 3)) + 0.85 * u);
        } else {
            // Rounded (padded) shoulder corner, then the upper arm.
            const u = Math.min(1, (yShoulder - y) / 0.05);
            a = this.shoulder * 0.9 + this.shoulder * 0.1 * Math.sin(u * Math.PI / 2);
            a -= Math.max(0, yShoulder - 0.07 - y) * 0.05;
        }
        const depthU = smoothstep(yNeck + 0.01, yShoulder - 0.11, y);
        const b = (n.b + 0.003) + (this.chest - n.b - 0.003) * Math.pow(depthU, 0.8);
        const cz = n.cz + 0.008 * depthU;
        const e = 2 + 1.3 * smoothstep(yNeck, yShoulder - 0.03, y);
        return { a, b, cz, e };
    }

    meshRadius(y, phi) {
        const p = this.neck.profile;
        if (!p) return 0;
        const fy = (PROFILE_Y0 - y) / PROFILE_DY;
        if (fy < 0 || fy > PROFILE_ROWS - 1) return 0;
        let fb = ((phi / (Math.PI * 2)) % 1 + 1) % 1 * PROFILE_BINS;
        const y0 = Math.floor(fy), b0 = Math.floor(fb) % PROFILE_BINS;
        const ty = fy - y0, tb = fb - Math.floor(fb);
        const y1 = Math.min(PROFILE_ROWS - 1, y0 + 1), b1 = (b0 + 1) % PROFILE_BINS;
        const v = (r, c) => p[r * PROFILE_BINS + c];
        return (v(y0, b0) * (1 - tb) + v(y0, b1) * tb) * (1 - ty) + (v(y1, b0) * (1 - tb) + v(y1, b1) * tb) * ty;
    }

    radius(y, phi) {
        const s = this.section(y);
        const sp = Math.abs(Math.sin(phi)), cp = Math.abs(Math.cos(phi));
        const r = Math.pow(Math.pow(sp / s.a, s.e) + Math.pow(cp / s.b, s.e), -1 / s.e);
        return Math.max(r, this.meshRadius(y, phi) + 0.002);
    }

    /** Point on the (offset) surface at height y and polar angle phi. */
    point(y, phi, offset, out = new THREE.Vector3()) {
        const s = this.section(y);
        const r = this.radius(y, phi) + offset;
        out.set(this.neck.cx + Math.sin(phi) * r, y, s.cz + Math.cos(phi) * r);
        return out;
    }

    /** Polar angle where the surface reaches half-width halfX on the front. */
    phiForX(y, halfX, offset = 0) {
        let lo = 0, hi = Math.PI / 2;
        for (let i = 0; i < 18; i++) {
            const mid = (lo + hi) / 2;
            const x = Math.sin(mid) * (this.radius(y, mid) + offset);
            if (x < halfX) lo = mid; else hi = mid;
        }
        return (lo + hi) / 2;
    }

    /** Pushes a point (hair) out of the clothed torso. */
    collide(p, margin = 0.006) {
        if (p.y > this.yTop - 0.004) return;
        const s = this.section(p.y);
        const dx = p.x - this.neck.cx, dz = p.z - s.cz;
        const phi = Math.atan2(dx, dz);
        const r = this.radius(p.y, phi) + 0.016 + margin;
        const d = Math.hypot(dx, dz);
        if (d < r) {
            const k = r / Math.max(d, 1e-5);
            p.x = this.neck.cx + dx * k;
            p.z = s.cz + dz * k;
        }
    }
}

/**
 * Measures the neck of the baked head: centre/half-extents at collar height
 * and a polar radius profile over the lower neck and trapezius flare.
 */
export function measureNeck(baked, skinEnd) {
    const y = -0.1;
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < skinEnd; i++) {
        const py = baked[i * 3 + 1];
        if (Math.abs(py - y) > 0.005) continue;
        const px = baked[i * 3], pz = baked[i * 3 + 2];
        minX = Math.min(minX, px); maxX = Math.max(maxX, px);
        minZ = Math.min(minZ, pz); maxZ = Math.max(maxZ, pz);
    }
    if (!Number.isFinite(minX)) return { cx: 0, cz: 0.0, a: 0.058, b: 0.058, y, profile: null };
    const neck = { cx: (minX + maxX) / 2, cz: (minZ + maxZ) / 2, a: (maxX - minX) / 2, b: (maxZ - minZ) / 2, y };
    const profile = new Float32Array(PROFILE_ROWS * PROFILE_BINS);
    for (let i = 0; i < skinEnd; i++) {
        const py = baked[i * 3 + 1];
        const fy = (PROFILE_Y0 - py) / PROFILE_DY;
        if (fy < -0.5 || fy > PROFILE_ROWS - 0.5) continue;
        const dx = baked[i * 3] - neck.cx, dz = baked[i * 3 + 2] - neck.cz;
        // Ignore the jaw/chin, which overhangs the neck at the front.
        if (py > -0.112 && dz > neck.b + 0.006) continue;
        const phi = Math.atan2(dx, dz);
        const row = Math.round(fy);
        const bin = Math.floor(((phi / (Math.PI * 2)) % 1 + 1) % 1 * PROFILE_BINS) % PROFILE_BINS;
        const r = Math.hypot(dx, dz);
        const k = row * PROFILE_BINS + bin;
        if (r > profile[k]) profile[k] = r;
    }
    // Fill empty bins from neighbours and enforce monotone growth downwards.
    for (let row = 0; row < PROFILE_ROWS; row++) {
        for (let pass = 0; pass < 4; pass++) {
            for (let b = 0; b < PROFILE_BINS; b++) {
                const k = row * PROFILE_BINS + b;
                if (profile[k] > 0) continue;
                const l = profile[row * PROFILE_BINS + (b + PROFILE_BINS - 1) % PROFILE_BINS];
                const r = profile[row * PROFILE_BINS + (b + 1) % PROFILE_BINS];
                profile[k] = Math.max(l, r);
            }
        }
        if (row > 0) {
            for (let b = 0; b < PROFILE_BINS; b++) {
                const k = row * PROFILE_BINS + b;
                profile[k] = Math.max(profile[k], profile[k - PROFILE_BINS] * 0.98);
            }
        }
    }
    neck.profile = profile;
    return neck;
}

// --------------------------------------------------------------- textures

function makeCanvas(size) {
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    return c;
}

/** Tileable fabric height -> normal map (twill / oxford weave). */
function fabricNormalTexture(kind) {
    const size = 256;
    const data = new Uint8Array(size * size * 4);
    const height = new Float32Array(size * size);
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            let h;
            if (kind === 'twill') {
                const d = ((x + y) % 8) / 8;
                h = Math.sin(d * Math.PI * 2) * 0.5 + 0.25 * Math.sin((x - y) * Math.PI * 2 / 32);
            } else if (kind === 'silk') {
                h = Math.sin(y * Math.PI * 2 / 4) * 0.3 + Math.sin(x * Math.PI * 2 / 64) * 0.1;
            } else {
                const wx = Math.sin(x * Math.PI * 2 / 6), wy = Math.sin(y * Math.PI * 2 / 6);
                h = (((Math.floor(x / 3) + Math.floor(y / 3)) & 1) ? wx : wy) * 0.5;
            }
            height[y * size + x] = h;
        }
    }
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const hx = height[y * size + ((x + 1) % size)] - height[y * size + ((x - 1 + size) % size)];
            const hy = height[((y + 1) % size) * size + x] - height[((y - 1 + size) % size) * size + x];
            const nx = -hx * 0.9, ny = hy * 0.9, nz = 1;
            const l = Math.hypot(nx, ny, nz);
            const o = (y * size + x) * 4;
            data[o] = (nx / l * 0.5 + 0.5) * 255;
            data[o + 1] = (ny / l * 0.5 + 0.5) * 255;
            data[o + 2] = (nz / l * 0.5 + 0.5) * 255;
            data[o + 3] = 255;
        }
    }
    const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.anisotropy = 4;
    tex.needsUpdate = true;
    return tex;
}

function linearToCss(c) {
    const f = v => Math.round(255 * Math.min(1, Math.max(0, v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055)));
    return `rgb(${f(c[0])}, ${f(c[1])}, ${f(c[2])})`;
}

function tiePatternTexture(persona) {
    const canvas = makeCanvas(256);
    const ctx = canvas.getContext('2d');
    const base = persona.clothing.tieColor;
    ctx.fillStyle = linearToCss(base);
    ctx.fillRect(0, 0, 256, 256);
    const light = base.map(v => Math.min(1, v * 1.9 + 0.03));
    const dark = base.map(v => v * 0.55);
    if (persona.clothing.tiePattern === 1) {
        ctx.strokeStyle = linearToCss(light);
        ctx.lineWidth = 9;
        for (let i = -256; i < 512; i += 48) {
            ctx.beginPath();
            ctx.moveTo(i, 0);
            ctx.lineTo(i + 256, 256);
            ctx.stroke();
        }
        ctx.strokeStyle = linearToCss(dark);
        ctx.lineWidth = 3;
        for (let i = -240; i < 512; i += 48) {
            ctx.beginPath();
            ctx.moveTo(i, 0);
            ctx.lineTo(i + 256, 256);
            ctx.stroke();
        }
    } else if (persona.clothing.tiePattern === 2) {
        ctx.fillStyle = linearToCss(light);
        for (let y = 0; y < 256; y += 32) {
            for (let x = (y / 32) % 2 ? 16 : 0; x < 256; x += 32) {
                ctx.beginPath();
                ctx.arc(x + 8, y + 8, 3.5, 0, Math.PI * 2);
                ctx.fill();
            }
        }
    }
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = 4;
    return tex;
}

// --------------------------------------------------------------- geometry

/** Grid geometry from a (rows x cols) sampler: fn(i/rows, j/cols) -> Vector3. */
function gridGeometry(rows, cols, fn, uvScale = [1, 1]) {
    const pos = [];
    const uv = [];
    const idx = [];
    const p = new THREE.Vector3();
    for (let i = 0; i <= rows; i++) {
        for (let j = 0; j <= cols; j++) {
            const u = i / rows, v = j / cols;
            fn(u, v, p);
            pos.push(p.x, p.y, p.z);
            uv.push(v * uvScale[0], u * uvScale[1]);
        }
    }
    for (let i = 0; i < rows; i++) {
        for (let j = 0; j < cols; j++) {
            const a = i * (cols + 1) + j;
            idx.push(a, a + cols + 1, a + 1, a + 1, a + cols + 1, a + cols + 2);
        }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setIndex(idx);
    g.computeVertexNormals();
    return g;
}

function fixWinding(geometry, torso) {
    // Make normals point away from the torso axis (grid winding varies).
    const pos = geometry.attributes.position;
    const nrm = geometry.attributes.normal;
    let score = 0;
    for (let i = 0; i < pos.count; i += 7) {
        const dx = pos.getX(i) - torso.neck.cx;
        const s = torso.section(pos.getY(i));
        const dz = pos.getZ(i) - s.cz;
        score += dx * nrm.getX(i) + dz * nrm.getZ(i);
    }
    if (score < 0) {
        const idx = geometry.index.array;
        for (let i = 0; i < idx.length; i += 3) {
            const t = idx[i + 1];
            idx[i + 1] = idx[i + 2];
            idx[i + 2] = t;
        }
        geometry.index.needsUpdate = true;
        geometry.computeVertexNormals();
    }
    return geometry;
}

function fabricMaterial(color, kind, opts = {}) {
    const linear = new THREE.Color(color[0], color[1], color[2]);
    const m = new THREE.MeshPhysicalMaterial({
        color: linear,
        roughness: opts.roughness ?? 0.8,
        metalness: 0,
        sheen: opts.sheen ?? 0.7,
        sheenRoughness: opts.sheenRoughness ?? 0.55,
        sheenColor: linear.clone().lerp(new THREE.Color(1, 1, 1), 0.35),
        specularIntensity: opts.specular ?? 0.35,
        envMapIntensity: opts.env ?? 0.7,
        side: THREE.DoubleSide
    });
    m.normalMap = fabricNormalTexture(kind);
    m.normalScale = new THREE.Vector2(opts.normalScale ?? 0.35, opts.normalScale ?? 0.35);
    return m;
}

/**
 * Builds the clothed torso. Returns { group, torso, dispose }.
 */
export function buildWardrobe(persona, neck, deformUniforms) {
    const group = new THREE.Group();
    group.name = 'wardrobe';
    const torso = new TorsoModel(neck, persona);
    const cl = persona.clothing;
    const female = persona.female;
    const disposables = [];
    const add = (geometry, material, name) => {
        const mesh = new THREE.Mesh(geometry, material);
        mesh.name = name;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        group.add(mesh);
        disposables.push(geometry, material);
        if (material.normalMap) disposables.push(material.normalMap);
        if (material.map) disposables.push(material.map);
        return mesh;
    };

    const yC = neck.y;                       // collar reference height (-0.10 m)
    const yBottom = torso.yBottom;
    const shirtCollar = !female || cl.collar === 'shirt';
    const openNeck = cl.tie === 'open' || (female && cl.collar !== 'shirt');
    const yGorge = yC - 0.03;                 // where lapels meet the jacket collar
    const yButton = female ? -0.35 : -0.41;
    const gorgeHalf = neck.a + (female ? 0.012 : openNeck ? 0.03 : 0.022);
    const openHalf = y => {
        if (y >= yGorge) return gorgeHalf;
        if (y <= yButton) return 0.0;
        const u = (yGorge - y) / (yGorge - yButton);
        return gorgeHalf * (1 - u);
    };

    // ---- Skin of the lower neck / upper chest visible in open necklines.
    if (openNeck) {
        const st = persona.skin.base;
        const chestMat = new THREE.MeshPhysicalMaterial({
            color: new THREE.Color(st[0] * 0.95, st[1] * 0.86, st[2] * 0.83),
            roughness: 0.55, sheen: 0.3, sheenColor: new THREE.Color(0.3, 0.2, 0.18), envMapIntensity: 0.6
        });
        add(fixWinding(gridGeometry(16, 24, (u, v, p) => {
            const y = yC - 0.004 - u * 0.15;
            torso.point(y, (v - 0.5) * 2.2, -0.001, p);
        }), torso), chestMat, 'chest-skin');
    }

    // ---- Shirt / blouse front, visible inside the jacket opening.
    const shirtMat = fabricMaterial(cl.shirt, female ? 'silk' : 'oxford', {
        roughness: female ? 0.5 : 0.64, sheen: female ? 0.6 : 0.35, normalScale: female ? 0.15 : 0.22, env: 0.8
    });
    const necklineDepth = !openNeck ? 0 : female && cl.collar === 'crew' ? 0.012 : 0.04;
    const shirtTop = yC - 0.012;
    add(fixWinding(gridGeometry(30, 30, (u, v, p) => {
        const y0 = shirtTop - u * (shirtTop - yBottom);
        const edge = torso.phiForX(y0, openHalf(y0) + 0.02, 0.004) + 0.25;
        const phi = (v - 0.5) * 2 * edge;
        // Open necklines dip in the centre (V / scoop).
        const dip = necklineDepth * Math.pow(Math.max(0, Math.cos(phi * 1.7)), 2) * (1 - u) * (1 - u);
        torso.point(y0 - dip * (1 - u), phi, 0.003, p);
    }, [6, 8]), torso), shirtMat, 'shirt');

    // ---- Shirt collar: band conforming to the neck + fold-down leaves.
    if (shirtCollar) {
        const gap = openNeck ? 0.38 : 0.11;
        const bandBottom = phi => yC - 0.024 + 0.008 * Math.max(0, -Math.cos(phi));
        const bandTop = phi => yC + 0.012 + 0.008 * Math.max(0, -Math.cos(phi)) - (openNeck ? 0.012 * Math.max(0, Math.cos(phi)) : 0);
        add(fixWinding(gridGeometry(6, 48, (u, v, p) => {
            const phi = gap + v * (Math.PI * 2 - 2 * gap);
            const y = bandBottom(phi) + (bandTop(phi) - bandBottom(phi)) * u;
            torso.point(y, phi, 0.003 + 0.001 * (1 - u), p);
        }, [10, 1]), torso), shirtMat, 'collar-band');
        add(fixWinding(gridGeometry(8, 48, (u, v, p) => {
            const phi = gap * 0.8 + v * (Math.PI * 2 - 1.6 * gap);
            const front = Math.pow(Math.max(0, Math.cos(phi)), 4);
            const top = bandTop(phi) + 0.0015;
            const drop = 0.026 + 0.03 * front * (openNeck ? 0.75 : 1);
            const y = top - u * drop;
            // Collar points spread slightly outwards and lie on the shirt/jacket.
            const spread = Math.sign(Math.sin(phi)) * front * u * (openNeck ? 0.12 : 0.07);
            const p0 = torso.point(y, phi + spread, 0.0045 + u * 0.0025 + front * u * 0.002, p);
            return p0;
        }, [10, 1]), torso), shirtMat, 'collar-leaves');
    }

    // ---- Tie (knot under the collar points, blade down the placket).
    if (cl.tie === 'tie') {
        const tieMat = fabricMaterial(cl.tieColor, 'silk', { roughness: 0.36, sheen: 0.9, sheenRoughness: 0.35, normalScale: 0.12, specular: 0.6, env: 1.0 });
        tieMat.map = tiePatternTexture(persona);
        tieMat.color.set(0xffffff);
        const frontZ = y => torso.point(y, 0, 0.003, new THREE.Vector3()).z;
        const knotTop = yC + 0.006;
        add(gridGeometry(8, 16, (u, v, p) => {
            const w = 0.019 - u * 0.007;
            const x = (v - 0.5) * 2 * w;
            const y = knotTop - u * 0.032;
            const bulge = Math.cos((v - 0.5) * Math.PI) * 0.007 * (1 - u * 0.3);
            p.set(neck.cx + x, y, frontZ(y) + 0.006 + bulge);
        }, [1, 1]), tieMat, 'tie-knot');
        add(gridGeometry(30, 8, (u, v, p) => {
            const y = knotTop - 0.028 - u * 0.42;
            const w = 0.016 + u * 0.028;
            const x = (v - 0.5) * 2 * w;
            const z = frontZ(y) + 0.006 + Math.cos((v - 0.5) * Math.PI) * 0.003;
            p.set(neck.cx + x, y, z);
        }, [1, 3]), tieMat, 'tie-blade');
    }

    // ---- Jacket body with collar at the back of the neck.
    const jacketMat = fabricMaterial(cl.suit, 'twill', { roughness: 0.82, sheen: 0.85, normalScale: 0.4 });
    const jacketTop = phi => yC - 0.014 + 0.012 * Math.max(0, -Math.cos(phi));
    add(fixWinding(gridGeometry(44, 72, (u, v, p) => {
        // Rows run from the jacket's top edge down; columns around the body
        // excluding the front opening.
        const yProbe = yC - 0.02 - u * (yC - 0.02 - yBottom);
        const edge = torso.phiForX(yProbe, openHalf(yProbe), 0.012);
        const phi = edge + v * (Math.PI * 2 - 2 * edge);
        const top = jacketTop(phi);
        const y = top - u * (top - yBottom);
        const stand = 0.003 * (1 - smoothstep(0, 0.06, u)) * Math.max(0, -Math.cos(phi));
        torso.point(y, phi, 0.012 + stand, p);
    }, [10, 6]), torso), jacketMat, 'jacket');

    // ---- Lapels: folded strips along the opening with a notch.
    if (cl.lapel) {
        const notchY = yGorge - 0.055;
        for (const side of [-1, 1]) {
            add(fixWinding(gridGeometry(34, 6, (u, v, p) => {
                const y = yGorge + 0.012 - u * (yGorge + 0.012 - (yButton + 0.01));
                const half = openHalf(Math.min(y, yGorge));
                let w;
                if (y > notchY) w = 0.022 + (yGorge + 0.012 - y) * 0.25;            // collar part
                else w = 0.03 + 0.045 * smoothstep(notchY, notchY - 0.02, y) * (1 - smoothstep(notchY - 0.06, yButton, y));
                if (Math.abs(y - notchY) < 0.005) w *= 0.5;                          // notch
                const phiIn = torso.phiForX(y, half, 0.012);
                const phiOut = torso.phiForX(y, half + w, 0.012);
                const phi = side * (phiIn + v * (phiOut - phiIn));
                const roll = 0.004 + 0.004 * Math.sin(v * Math.PI) * (1 - u * 0.6);
                torso.point(y, phi, 0.013 + roll, p);
            }, [1, 4]), torso), jacketMat, 'lapel');
        }
    }

    // ---- Party pin on the wearer's left lapel.
    if (cl.pin && cl.lapel) {
        const pinMat = new THREE.MeshPhysicalMaterial({ color: new THREE.Color(...cl.accent), metalness: 0.6, roughness: 0.3, clearcoat: 1 });
        const pin = new THREE.Mesh(new THREE.CylinderGeometry(0.0045, 0.0045, 0.0015, 20), pinMat);
        const y = yGorge - 0.09;
        const phi = torso.phiForX(y, openHalf(y) + 0.035, 0.012);
        pin.position.copy(torso.point(y, phi, 0.02, new THREE.Vector3()));
        pin.rotation.x = Math.PI / 2;
        pin.castShadow = true;
        group.add(pin);
        disposables.push(pin.geometry, pinMat);
    }

    // ---- Necklace (pearls / gold chain) on open necklines.
    if (cl.necklace && openNeck) {
        const rng = mulberry32(persona.seed ^ 0x77aa);
        const pearl = rng() > 0.5;
        const beadMat = pearl
            ? new THREE.MeshPhysicalMaterial({ color: 0xefe8dc, roughness: 0.18, clearcoat: 1, iridescence: 0.4, sheen: 0.5 })
            : new THREE.MeshPhysicalMaterial({ color: 0xd8b26a, metalness: 1, roughness: 0.25 });
        const count = 80;
        const radius = pearl ? 0.0032 : 0.0014;
        const beads = new THREE.InstancedMesh(new THREE.SphereGeometry(radius, 12, 8), beadMat, count);
        const m = new THREE.Matrix4();
        const q = new THREE.Vector3();
        for (let i = 0; i < count; i++) {
            const phi = (i / (count - 1) - 0.5) * 4.4;
            const y = yC - 0.018 - 0.045 * Math.pow(Math.max(0, Math.cos(phi / 2.2)), 8);
            torso.point(y, phi, 0.002 + radius, q);
            m.makeTranslation(q.x, q.y, q.z);
            beads.setMatrixAt(i, m);
        }
        beads.castShadow = true;
        group.add(beads);
        disposables.push(beads.geometry, beadMat);
    }

    return {
        group,
        torso,
        dispose() {
            for (const d of disposables) d.dispose();
        }
    };
}

// ----------------------------------------------------------------- glasses

function lensOutline(style, w, h) {
    const pts = [];
    const n = 48;
    for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        const c = Math.cos(a), s = Math.sin(a);
        let x, y;
        if (style === 'round') {
            x = c * w * 0.46; y = s * h * 0.58;
        } else {
            // Rounded rectangle via superellipse, slightly deeper at the outer-bottom.
            const e = style === 'rimless' ? 3 : 4;
            x = Math.sign(c) * Math.pow(Math.abs(c), 2 / e) * w * 0.5;
            y = Math.sign(s) * Math.pow(Math.abs(s), 2 / e) * h * 0.5;
            if (y < 0) y *= 1 + 0.12 * Math.max(0, x / (w * 0.5));
        }
        pts.push(new THREE.Vector2(x, y));
    }
    return pts;
}

export function buildGlasses(persona, head, deformUniforms) {
    const gl = persona.glasses;
    if (!gl) return null;
    const group = new THREE.Group();
    group.name = 'glasses';
    const disposables = [];
    const frameMat = new THREE.MeshPhysicalMaterial({
        color: new THREE.Color(...gl.frame),
        metalness: gl.metal ? 0.9 : 0,
        roughness: gl.metal ? 0.25 : 0.18,
        clearcoat: gl.metal ? 0 : 1,
        clearcoatRoughness: 0.08,
        envMapIntensity: 1.2
    });
    patchHeadMaterial(frameMat, deformUniforms, { cacheKey: 'glasses-frame' });
    const lensMat = new THREE.MeshPhysicalMaterial({
        color: 0xffffff,
        metalness: 0,
        roughness: 0.02,
        transparent: true,
        opacity: 0.08,
        envMapIntensity: 2.2,
        specularIntensity: 1,
        depthWrite: false,
        side: THREE.DoubleSide
    });
    patchHeadMaterial(lensMat, deformUniforms, { cacheKey: 'glasses-lens' });
    disposables.push(frameMat, lensMat);

    const scale = persona.build.headScale;
    const w = 0.046 * scale * (gl.style === 'round' ? 0.92 : 1);
    const h = (gl.style === 'round' ? 0.038 : gl.style === 'half' ? 0.028 : 0.031) * scale;
    const wire = gl.metal || gl.style === 'rimless' ? 0.0009 : 0.0021;
    const outline = lensOutline(gl.style, w, h);
    const lensCentres = head.eyeCentres.map(c => new THREE.Vector3(c.x * 1.06, c.y - 0.001, head.corneaFrontZ + 0.014));

    for (let side = 0; side < 2; side++) {
        const centre = lensCentres[side];
        const sgn = centre.x > 0 ? 1 : -1;
        const curve = outline.map(p => new THREE.Vector3(centre.x + p.x * sgn, centre.y + p.y, centre.z - Math.pow(p.x / w, 2) * 0.006 - (p.x * sgn) * 0.05));
        // Frame rim (full, top-only for half-rims, none for rimless).
        if (gl.style !== 'rimless') {
            let pts = curve;
            if (gl.style === 'half' || gl.style === 'browline') {
                pts = curve.filter((_p, i) => i <= outline.length / 2 + 1);
            }
            const closed = !(gl.style === 'half' || gl.style === 'browline');
            const path = new THREE.CatmullRomCurve3(pts, closed, 'centripetal');
            const radius = gl.style === 'browline' ? 0.0028 : wire;
            const geom = new THREE.TubeGeometry(path, 96, radius, 8, closed);
            const mesh = new THREE.Mesh(geom, frameMat);
            mesh.castShadow = true;
            group.add(mesh);
            disposables.push(geom);
            if (gl.style === 'browline') {
                const lower = new THREE.CatmullRomCurve3(curve.slice(outline.length / 2), false);
                const g2 = new THREE.TubeGeometry(lower, 48, 0.0007, 6, false);
                const m2 = new THREE.Mesh(g2, frameMat);
                group.add(m2);
                disposables.push(g2);
            }
        }
        // Lens.
        const shape = new THREE.Shape(outline.map(p => new THREE.Vector2(p.x, p.y)));
        const lg = new THREE.ShapeGeometry(shape, 12);
        const lp = lg.attributes.position;
        for (let i = 0; i < lp.count; i++) {
            const x = lp.getX(i), y = lp.getY(i);
            lp.setXYZ(i, centre.x + x * sgn, centre.y + y, centre.z - Math.pow(x / w, 2) * 0.006 - (x * sgn) * 0.05 - (y * y) * 0.6);
        }
        lg.computeVertexNormals();
        group.add(new THREE.Mesh(lg, lensMat));
        disposables.push(lg);
        // Temple arm from the outer edge back to the ear.
        const outer = new THREE.Vector3(centre.x + sgn * w * 0.5, centre.y + h * 0.18, centre.z - 0.006 - w * 0.5 * 0.05);
        const hinge = new THREE.Vector3(sgn * (head.templeHalfWidth + 0.003), outer.y + 0.001, outer.z - 0.012);
        const ear = new THREE.Vector3(sgn * (head.templeHalfWidth + 0.004), head.earTopY, head.earZ);
        const behind = new THREE.Vector3(sgn * (head.templeHalfWidth - 0.002), head.earTopY - 0.022, head.earZ - 0.018);
        const armPath = new THREE.CatmullRomCurve3([outer, hinge, ear, behind]);
        const ag = new THREE.TubeGeometry(armPath, 48, gl.metal ? 0.0009 : 0.0016, 6, false);
        const arm = new THREE.Mesh(ag, frameMat);
        arm.castShadow = true;
        group.add(arm);
        disposables.push(ag);
    }
    // Bridge.
    const l = lensCentres[0], r = lensCentres[1];
    const left = l.x > r.x ? l : r;
    const right = l.x > r.x ? r : l;
    const bridgePts = [
        new THREE.Vector3(left.x - w * 0.47, left.y + h * 0.18, left.z + 0.001),
        new THREE.Vector3(0, left.y + h * 0.22, left.z + 0.004),
        new THREE.Vector3(right.x + w * 0.47, right.y + h * 0.18, right.z + 0.001)
    ];
    const bg = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(bridgePts), 24, wire * 0.9, 6, false);
    group.add(new THREE.Mesh(bg, frameMat));
    disposables.push(bg);
    group.traverse(o => { o.frustumCulled = false; });
    return {
        group,
        dispose() {
            for (const d of disposables) d.dispose();
        }
    };
}

export function buildEarrings(persona, head, deformUniforms) {
    if (!persona.clothing.earrings || !head.earlobes) return null;
    const rng = mulberry32(persona.seed ^ 0x3311);
    const pearl = rng() > 0.5;
    const mat = pearl
        ? new THREE.MeshPhysicalMaterial({ color: 0xf1ebe0, roughness: 0.15, clearcoat: 1, iridescence: 0.5 })
        : new THREE.MeshPhysicalMaterial({ color: 0xd9b46c, metalness: 1, roughness: 0.22 });
    patchHeadMaterial(mat, deformUniforms, { cacheKey: 'earring' });
    const geo = new THREE.SphereGeometry(pearl ? 0.0035 : 0.0028, 16, 12);
    const group = new THREE.Group();
    for (const lobe of head.earlobes) {
        const m = new THREE.Mesh(geo, mat);
        m.position.copy(lobe);
        m.castShadow = true;
        group.add(m);
    }
    return {
        group,
        dispose() {
            geo.dispose();
            mat.dispose();
        }
    };
}
