// Procedural neck/shoulders and parliamentary clothing, glasses and jewellery.
//
// The body under the clothes is a loft of superellipse cross-sections fitted
// to the speaker's baked neck (TorsoModel). Garments are tailored panels laid
// out in front-projected (x, y) or polar (y, phi) pattern space and wrapped
// onto offsets of that surface:
//   shirt / shell top / blouse  -> collar band + fall with spread points
//   tie knot + blade (dimple)   -> jacket body with padded shoulders,
//   notch lapels with roll and edge thickness, top collar, pocket, buttons.
// Per-vertex ambient occlusion (vertex colours) darkens overlaps and seams; a
// multiply-blended ring adds the contact shadow of the collar on the neck.
import * as THREE from 'three';
import { mulberry32 } from './persona.js';
import { patchHeadMaterial } from './shader_lib.js';

function smoothstep(a, b, x) {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
}
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const lerp = (a, b, t) => a + (b - a) * t;
// Polynomial smooth minimum (rounded corner of radius ~k).
function smin(a, b, k) {
    const h = Math.max(k - Math.abs(a - b), 0) / k;
    return Math.min(a, b) - h * h * k * 0.25;
}
const gauss = (x, w) => Math.exp(-(x * x) / (w * w));

// ----------------------------------------------------------- torso model

const PROFILE_Y0 = -0.06;
const PROFILE_DY = 0.004;
const PROFILE_ROWS = 42;
const PROFILE_BINS = 48;
const JACKET_OFFSET = 0.011;

/**
 * Body under the clothes as a polar function around the neck axis:
 * r(y, phi), phi = 0 at the front, +phi towards the character's left (+x).
 * The frontal silhouette is a straight trapezius line meeting the arm line in
 * a rounded (padded) corner; the measured radius of the baked neck is merged
 * in so collars always enclose it.
 */
export class TorsoModel {
    constructor(neck, persona) {
        this.neck = neck;               // { cx, cz, a, b, y, profile, smooth }
        this.female = persona.female;
        const build = persona.build;
        const scale = build.headScale / (this.female ? 0.965 : 1);
        // Per-persona body variation (own stream: the persona's draws stay put).
        const br = mulberry32((persona.seed || 1) ^ 0x5401de);
        const ageT = persona.ageT ?? 0.5;
        // Jacket shoulder half-width (lightly padded); the body is inside that.
        this.shoulder = (this.female ? 0.186 : 0.222) * (0.965 + build.fullness * 0.05 + (br() - 0.5) * 0.04) * scale;
        this.bodyShoulder = this.shoulder - JACKET_OFFSET - 0.006;
        this.chest = (this.female ? 0.094 : 0.108) + build.fullness * 0.014;
        // dx/dy of the shoulder line. Real shoulders slope ~24-30 deg (more
        // with age and on narrow frames); a flat 22 deg line with a square,
        // padded corner read as a mannequin.
        this.slope = (this.female ? 2.0 : 2.1) + (br() - 0.5) * 0.3 - 0.22 * ageT + 0.12 * build.fullness;
        // Corner radius between trapezius and arm line (rounder = natural).
        this.corner = 0.056 + br() * 0.014;
        // Padding of the jacket shoulder (0 = soft, unstructured).
        this.padding = this.female ? 0.35 + 0.3 * br() : 0.45 + 0.35 * br();
        this.yTrap = this.female ? -0.124 : -0.142;      // neck-shoulder point (higher on women: shorter visible neck)
        this.aNeck = neck.a + 0.0015;
        // The neck flares into the trapezius over the first `flare` metres of drop.
        this.flare = 0.008;
        this.yAcromion = this.yTrap - (this.bodyShoulder - this.aNeck) / this.slope - this.flare * 0.8;
        this.yTop = -0.09;
        this.yBottom = -0.62;
    }

    /** Parametric section: half width, half depth, exponent, centre z. */
    section(y) {
        const n = this.neck;
        // Trapezius line: leaves the neck steeply (soft flare), then slopes
        // down to the shoulder point; the arm line below it tapers inwards
        // (the sleeves hang slightly inside the deltoids).
        const d = Math.max(0, this.yTrap - y);
        const lineX = this.aNeck + (d - this.flare * (1 - Math.exp(-d / this.flare))) * this.slope;
        const armX = this.bodyShoulder - Math.max(0, this.yAcromion - 0.025 - y) * 0.11;
        const a = smin(lineX, armX, this.corner);
        const depthU = smoothstep(this.yTrap + 0.005, -0.27, y);
        const bNeck = n.b + 0.0015;
        const b = bNeck + (this.chest - bNeck) * Math.pow(depthU, 0.7);
        const cz = n.cz + 0.015 * depthU;
        // Rounder (less boxy) section over the shoulders and chest.
        const e = 2 + 0.85 * smoothstep(this.yTrap, this.yAcromion - 0.03, y);
        return { a, b, cz, e };
    }

    _profile(p, y, phi) {
        const fy = (PROFILE_Y0 - y) / PROFILE_DY;
        if (fy < 0 || fy > PROFILE_ROWS - 1) return 0;
        const fb = ((phi / (Math.PI * 2)) % 1 + 1) % 1 * PROFILE_BINS;
        const y0 = Math.floor(fy), b0 = Math.floor(fb) % PROFILE_BINS;
        const ty = fy - y0, tb = fb - Math.floor(fb);
        const y1 = Math.min(PROFILE_ROWS - 1, y0 + 1), b1 = (b0 + 1) % PROFILE_BINS;
        const v = (r, c) => p[r * PROFILE_BINS + c];
        return (v(y0, b0) * (1 - tb) + v(y0, b1) * tb) * (1 - ty) + (v(y1, b0) * (1 - tb) + v(y1, b1) * tb) * ty;
    }

    /** Raw measured neck radius (max per bin), 0 outside the measured rows. */
    meshRadius(y, phi) {
        return this.neck.profile ? this._profile(this.neck.profile, y, phi) : 0;
    }

    /**
     * Neck surface radius for collars: a mean-smoothed copy of the measured
     * profile, never inside the raw mesh radius (so a collar touches the neck
     * all round instead of standing off where the neck is narrower than its
     * widest neighbour). Falls back to the measured ellipse.
     */
    neckRadius(y, phi) {
        const n = this.neck;
        const sp = Math.sin(phi), cp = Math.cos(phi);
        const ell = 1 / Math.sqrt((sp * sp) / (n.a * n.a) + (cp * cp) / (n.b * n.b));
        if (n.mean && n.profile) {
            const m = this._profile(n.mean, y, phi);
            if (m > 0) return Math.max(m, this._profile(n.profile, y, phi), ell * 0.8);
        }
        const m = n.smooth ? this._profile(n.smooth, y, phi) : 0;
        return Math.max(m, ell * 0.97);
    }

    radius(y, phi) {
        const s = this.section(y);
        const sp = Math.abs(Math.sin(phi)), cp = Math.abs(Math.cos(phi));
        const r = Math.pow(Math.pow(sp / s.a, s.e) + Math.pow(cp / s.b, s.e), -1 / s.e);
        return Math.max(r, this.meshRadius(y, phi) + 0.0015);
    }

    /** Point on the (offset) surface at height y and polar angle phi. */
    point(y, phi, offset, out = new THREE.Vector3()) {
        const s = this.section(y);
        const r = this.radius(y, phi) + offset;
        out.set(this.neck.cx + Math.sin(phi) * r, y, s.cz + Math.cos(phi) * r);
        return out;
    }

    /** Polar angle where the offset surface reaches half-width halfX on the front. */
    phiForX(y, halfX, offset = 0) {
        let lo = 0, hi = Math.PI / 2;
        for (let i = 0; i < 20; i++) {
            const mid = (lo + hi) / 2;
            const x = Math.sin(mid) * (this.radius(y, mid) + offset);
            if (x < halfX) lo = mid; else hi = mid;
        }
        return (lo + hi) / 2;
    }

    /** Pushes a point (hair) out of the clothed torso. */
    collide(p, margin = 0.006) {
        if (p.y > this.yTop) return;
        const s = this.section(p.y);
        const dx = p.x - this.neck.cx, dz = p.z - s.cz;
        const phi = Math.atan2(dx, dz);
        const r = this.radius(p.y, phi) + 0.017 + margin;
        const d = Math.hypot(dx, dz);
        if (d < r) {
            const k = r / Math.max(d, 1e-5);
            p.x = this.neck.cx + dx * k;
            p.z = s.cz + dz * k;
        }
    }
}

/**
 * Measures the neck of the baked head: centre/half-extents below the jaw and
 * a polar radius profile (raw max + smoothed) over the neck.
 */
export function measureNeck(baked, skinEnd) {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    // The neck's lower rim is slanted and its height varies with identity and
    // head scale: where the back of the neck already ends at the reference
    // height only the front is sampled (a flat, forward-shifted ellipse), so
    // move up until the ring is complete.
    for (let yRef = -0.135; yRef <= -0.105; yRef += 0.005) {
        minX = Infinity; maxX = -Infinity; minZ = Infinity; maxZ = -Infinity;
        for (let i = 0; i < skinEnd; i++) {
            const py = baked[i * 3 + 1];
            if (Math.abs(py - yRef) > 0.006) continue;
            const px = baked[i * 3], pz = baked[i * 3 + 2];
            minX = Math.min(minX, px); maxX = Math.max(maxX, px);
            minZ = Math.min(minZ, pz); maxZ = Math.max(maxZ, pz);
        }
        if (maxZ - minZ > (maxX - minX) * 0.6) break;
    }
    if (!Number.isFinite(minX)) return { cx: 0, cz: 0.0, a: 0.058, b: 0.055, y: -0.1, profile: null, smooth: null };
    const neck = { cx: (minX + maxX) / 2, cz: (minZ + maxZ) / 2, a: (maxX - minX) / 2, b: (maxZ - minZ) / 2, y: -0.1 };
    // Lowest point of the neck's front (the chest skin must start above it).
    neck.bottomFront = 0;
    for (let i = 0; i < skinEnd; i++) {
        const py = baked[i * 3 + 1];
        if (py < neck.bottomFront && Math.abs(baked[i * 3] - neck.cx) < 0.015 && baked[i * 3 + 2] > neck.cz) neck.bottomFront = py;
    }
    const profile = new Float32Array(PROFILE_ROWS * PROFILE_BINS);
    for (let i = 0; i < skinEnd; i++) {
        const py = baked[i * 3 + 1];
        const fy = (PROFILE_Y0 - py) / PROFILE_DY;
        if (fy < -0.5 || fy > PROFILE_ROWS - 0.5) continue;
        const dx = baked[i * 3] - neck.cx, dz = baked[i * 3 + 2] - neck.cz;
        // Ignore the jaw/chin, which overhangs the neck at the front.
        if (py > -0.118 && dz > neck.b + 0.004) continue;
        const phi = Math.atan2(dx, dz);
        const row = Math.round(fy);
        const bin = Math.floor(((phi / (Math.PI * 2)) % 1 + 1) % 1 * PROFILE_BINS) % PROFILE_BINS;
        const r = Math.hypot(dx, dz);
        const k = row * PROFILE_BINS + bin;
        if (r > profile[k]) profile[k] = r;
    }
    // Fill empty bins from neighbours; below the end of the mesh keep the last ring.
    for (let row = 0; row < PROFILE_ROWS; row++) {
        for (let pass = 0; pass < 6; pass++) {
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
                if (profile[k] < profile[k - PROFILE_BINS] * 0.97) profile[k] = profile[k - PROFILE_BINS] * 0.99;
            }
        }
    }
    // Smoothed copy (circular blur over bins, light vertical blur) for collars.
    const smooth = new Float32Array(profile.length);
    for (let row = 0; row < PROFILE_ROWS; row++) {
        for (let b = 0; b < PROFILE_BINS; b++) {
            let m = 0;
            for (let dr = -1; dr <= 1; dr++) {
                const rr = clamp(row + dr, 0, PROFILE_ROWS - 1);
                for (let db = -3; db <= 3; db++) {
                    m = Math.max(m, profile[rr * PROFILE_BINS + (b + db + PROFILE_BINS) % PROFILE_BINS] * (1 - Math.abs(db) * 0.004));
                }
            }
            smooth[row * PROFILE_BINS + b] = m;
        }
    }
    // Mean-smoothed copy (circular box blur over +-2 bins, +-1 row): follows
    // the neck's real shape, for collars that hug it.
    const mean = new Float32Array(profile.length);
    for (let row = 0; row < PROFILE_ROWS; row++) {
        for (let b = 0; b < PROFILE_BINS; b++) {
            let m = 0, w = 0;
            for (let dr = -1; dr <= 1; dr++) {
                const rr = clamp(row + dr, 0, PROFILE_ROWS - 1);
                for (let db = -2; db <= 2; db++) {
                    const k = (dr === 0 ? 2 : 1) * (3 - Math.abs(db));
                    m += profile[rr * PROFILE_BINS + (b + db + PROFILE_BINS) % PROFILE_BINS] * k;
                    w += k;
                }
            }
            mean[row * PROFILE_BINS + b] = m / w;
        }
    }
    neck.profile = profile;
    neck.smooth = smooth;
    neck.mean = mean;
    return neck;
}

// --------------------------------------------------------------- textures

const textureCache = new Map();

function cached(key, make) {
    if (!textureCache.has(key)) textureCache.set(key, make());
    return textureCache.get(key);
}

// Hash-based value noise (tileable over `period` cells).
function makeNoise(seed) {
    const rnd = mulberry32(seed);
    const table = new Float32Array(256 * 256);
    for (let i = 0; i < table.length; i++) table[i] = rnd();
    return (x, y, period) => {
        const xi = Math.floor(x), yi = Math.floor(y);
        const tx = x - xi, ty = y - yi;
        const sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
        const at = (a, b) => table[(((b % period) + period) % period) * 256 + (((a % period) + period) % period)];
        const a0 = at(xi, yi), a1 = at(xi + 1, yi), b0 = at(xi, yi + 1), b1 = at(xi + 1, yi + 1);
        return (a0 * (1 - sx) + a1 * sx) * (1 - sy) + (b0 * (1 - sx) + b1 * sx) * sy;
    };
}

function heightToNormal(height, size, strength) {
    const data = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const hx = height[y * size + ((x + 1) % size)] - height[y * size + ((x - 1 + size) % size)];
            const hy = height[((y + 1) % size) * size + x] - height[((y - 1 + size) % size) * size + x];
            const nx = -hx * strength, ny = -hy * strength, nz = 1;
            const l = Math.hypot(nx, ny, nz);
            const o = (y * size + x) * 4;
            data[o] = (nx / l * 0.5 + 0.5) * 255;
            data[o + 1] = (ny / l * 0.5 + 0.5) * 255;
            data[o + 2] = (nz / l * 0.5 + 0.5) * 255;
            data[o + 3] = 255;
        }
    }
    return data;
}

function dataTexture(data, size, srgb = false) {
    const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.anisotropy = 8;
    tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    tex.needsUpdate = true;
    return tex;
}

/**
 * Texture with a hand-built mip chain. Regular weave patterns alias into
 * halftone-like dots once their period approaches a texel of the sampled mip
 * level, so each periodic component fades out over the levels where its
 * period drops below ~4 texels; the irregular base (noise) is box-filtered as
 * usual. encode(h, size, level) turns a height/grey field into RGBA bytes.
 */
function mipTexture(size, base, comps, encode) {
    const mipmaps = [];
    let s = size, b = base, cs = comps.map(c => ({ period: c.period, data: c.data }));
    for (let level = 0; ; level++) {
        const h = new Float32Array(s * s);
        h.set(b);
        for (const c of cs) {
            const texels = c.period / (1 << level);
            const fade = smoothstep(2.5, 6, texels);
            if (fade > 0) for (let i = 0; i < h.length; i++) h[i] += c.data[i] * fade;
        }
        mipmaps.push({ data: encode(h, s, level), width: s, height: s });
        if (s === 1) break;
        const n = s >> 1;
        const down = src => {
            const out = new Float32Array(n * n);
            for (let y = 0; y < n; y++) {
                for (let x = 0; x < n; x++) {
                    const o = 2 * y * s + 2 * x;
                    out[y * n + x] = (src[o] + src[o + 1] + src[o + s] + src[o + s + 1]) * 0.25;
                }
            }
            return out;
        };
        b = down(b);
        for (const c of cs) c.data = down(c.data);
        s = n;
    }
    const tex = new THREE.DataTexture(mipmaps[0].data, size, size, THREE.RGBAFormat);
    tex.mipmaps = mipmaps;
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.generateMipmaps = false;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.anisotropy = 4;
    tex.needsUpdate = true;
    return tex;
}

/** Evaluates fn(x, y) over a size x size grid. */
function field(size, fn) {
    const h = new Float32Array(size * size);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) h[y * size + x] = fn(x, y);
    return h;
}

/**
 * Tileable fabric normal map. One tile covers TILE metres of cloth.
 *  wool  : 2/2 twill (diagonal wales) + heathered slub noise
 *  cotton: fine poplin/oxford basket weave
 *  silk  : dense woven tie silk with a faint diagonal repp
 *  knit  : jersey rib (vertical columns of loops)
 *  satin : very fine, mostly smooth with soft drape noise
 * Periodic components are listed separately (period in texels) so the mip
 * chain can fade them before they alias.
 */
const FABRIC_TILE = { wool: 0.03, cotton: 0.012, silk: 0.02, knit: 0.02, satin: 0.03 };

function fabricNormalTexture(kind) {
    return cached('n:' + kind, () => {
        const size = 512;
        const noise = makeNoise(kind.length * 977 + 13);
        let base, comps;
        if (kind === 'wool') {
            base = field(size, (x, y) => (noise(x / 8, y / 8, 64) - 0.5) * 0.35       // yarn slub
                + (noise(x / 32, y / 32, 16) - 0.5) * 0.45 + (noise(x / 64, y / 64, 8) - 0.5) * 0.35);
            comps = [{ period: 32, data: field(size, (x, y) => Math.sin(((x + y) % 32) / 32 * Math.PI * 2) * 0.12) }];   // 16 wales per tile
        } else if (kind === 'cotton') {
            base = field(size, (x, y) => (noise(x / 16, y / 16, 32) - 0.5) * 0.3);
            comps = [{ period: 8, data: field(size, (x, y) => ((((x >> 3) + (y >> 3)) & 1) ? Math.sin(x * Math.PI / 4) : Math.sin(y * Math.PI / 4)) * 0.4) }];
        } else if (kind === 'silk') {
            base = field(size, (x, y) => (noise(x / 16, y / 16, 32) - 0.5) * 0.15);
            comps = [
                { period: 24, data: field(size, (x, y) => Math.sin((x - y) * Math.PI * 2 / 24) * 0.25) },
                { period: 4, data: field(size, (x, y) => Math.sin(y * Math.PI * 2 / 4) * 0.12) }
            ];
        } else if (kind === 'knit') {
            base = field(size, (x, y) => (noise(x / 8, y / 8, 64) - 0.5) * 0.2);
            comps = [{ period: 16, data: field(size, (x, y) => Math.cos(((x % 16) / 16 - 0.5) * Math.PI * 2) * 0.5
                * (0.7 + 0.3 * Math.sin(((y % 12) / 12) * Math.PI * 2 + (x % 32 < 16 ? 0 : Math.PI)))) }];
        } else {
            base = field(size, (x, y) => (noise(x / 64, y / 64, 8) - 0.5) * 0.4);
            comps = [{ period: 6, data: field(size, (x, y) => Math.sin(y * Math.PI * 2 / 6) * 0.04) }];
        }
        const strength = kind === 'satin' ? 1.2 : 2.2;
        // Height differences per texel double with each level: keep slopes.
        return mipTexture(size, base, comps, (h, s, level) => heightToNormal(h, s, strength / (1 << level)));
    });
}

/** Albedo modulation (grey, ~0.9 mean): heathering, chalk/pin stripes, shirt stripes. */
function fabricAlbedoTexture(kind, pattern) {
    return cached('a:' + kind + ':' + pattern, () => {
        const size = 512;
        const noise = makeNoise(kind.length * 31 + pattern.length * 7 + 5);
        let base, comps = [];
        if (kind === 'wool') {
            base = field(size, (x, y) => 0.9 + (noise(x / 4, y / 4, 128) - 0.5) * 0.07 + (noise(x / 32, y / 32, 16) - 0.5) * 0.05);
            comps.push({ period: 16, data: field(size, (x, y) => 0.012 * Math.sin(((x + y) % 16) / 16 * Math.PI * 2)) });
            if (pattern === 'chalk') comps.push({ period: 256, data: field(size, x => 0.1 * smoothstep(5, 1, Math.abs((x % 256) - 128))) });   // 1 stripe / 1.5 cm
            if (pattern === 'pin') comps.push({ period: 128, data: field(size, x => 0.1 * smoothstep(2.5, 0.5, Math.abs((x % 128) - 64))) });
            if (pattern === 'check') comps.push({ period: 256, data: field(size, (x, y) => 0.05 * smoothstep(3, 0.5, Math.abs((x % 256) - 128)) + 0.05 * smoothstep(3, 0.5, Math.abs((y % 256) - 128))) });
        } else if (kind === 'cotton') {
            base = field(size, (x, y) => 0.93 + (noise(x / 4, y / 4, 128) - 0.5) * 0.04);
            if (pattern === 'stripe') comps.push({ period: 128, data: field(size, x => -0.16 * smoothstep(12, 9, Math.abs((x % 128) - 64))) });       // bengal stripe
            if (pattern === 'fine') comps.push({ period: 32, data: field(size, x => -0.08 * smoothstep(4.5, 2.5, Math.abs((x % 32) - 16))) });
        } else if (kind === 'knit') {
            base = field(size, (x, y) => 0.9 + (noise(x / 8, y / 8, 64) - 0.5) * 0.06);
            comps.push({ period: 16, data: field(size, x => 0.03 * Math.cos(((x % 16) / 16 - 0.5) * Math.PI * 2)) });
        } else {
            base = field(size, (x, y) => 0.92 + (noise(x / 16, y / 16, 32) - 0.5) * 0.03);
        }
        // A faded stripe keeps its mean (so the cloth tone does not shift with distance).
        for (const c of comps) {
            let m = 0;
            for (let i = 0; i < c.data.length; i++) m += c.data[i];
            m /= c.data.length;
            for (let i = 0; i < c.data.length; i++) { c.data[i] -= m; base[i] += m; }
        }
        return mipTexture(size, base, comps, (h, s) => {
            const data = new Uint8Array(s * s * 4);
            for (let i = 0; i < s * s; i++) {
                const c = clamp(Math.round(h[i] * 255), 0, 255);
                data[i * 4] = c; data[i * 4 + 1] = c; data[i * 4 + 2] = c; data[i * 4 + 3] = 255;
            }
            return data;
        });
    });
}

function linearToCss(c) {
    const f = v => Math.round(255 * Math.min(1, Math.max(0, v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055)));
    return `rgb(${f(c[0])}, ${f(c[1])}, ${f(c[2])})`;
}

/**
 * Tie silk print/weave; one tile = 6 cm of tie. Not cached (one per tie
 * colourway would grow without bound); the wardrobe disposes it.
 */
function tiePatternTexture(persona) {
    const cl = persona.clothing;
    return (() => {
        const size = 256;
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = size;
        const ctx = canvas.getContext('2d');
        const base = cl.tieColor;
        ctx.fillStyle = linearToCss(base);
        ctx.fillRect(0, 0, size, size);
        const accent = cl.tieAccent;
        const dark = base.map(v => v * 0.6);
        ctx.save();
        if (cl.tiePattern === 1) {
            // Regimental repp stripes at 45 degrees.
            ctx.translate(size / 2, size / 2);
            ctx.rotate(-Math.PI / 4);
            ctx.translate(-size, -size);
            for (let i = 0; i < size * 2; i += 64) {
                ctx.fillStyle = linearToCss(accent);
                ctx.fillRect(i, 0, 14, size * 2);
                ctx.fillStyle = linearToCss(dark);
                ctx.fillRect(i + 20, 0, 4, size * 2);
            }
        } else if (cl.tiePattern === 2) {
            // Small neat foulard dots.
            ctx.fillStyle = linearToCss(accent);
            for (let y = 0; y < size; y += 32) {
                for (let x = (y / 32) % 2 ? 16 : 0; x < size; x += 32) {
                    ctx.beginPath();
                    ctx.arc(x + 8, y + 8, 3.2, 0, Math.PI * 2);
                    ctx.fill();
                }
            }
        } else if (cl.tiePattern === 3) {
            // Fine micro-check (woven), low contrast.
            ctx.fillStyle = linearToCss(dark);
            for (let i = 0; i < size; i += 8) {
                ctx.globalAlpha = 0.35;
                ctx.fillRect(i, 0, 3, size);
                ctx.fillRect(0, i, size, 3);
            }
        }
        ctx.restore();
        // Woven sheen variation.
        const img = ctx.getImageData(0, 0, size, size);
        for (let i = 0; i < img.data.length; i += 4) {
            const y = (i / 4 / size) | 0;
            const k = 0.94 + 0.06 * ((y & 1) ? 1 : 0);
            img.data[i] *= k; img.data[i + 1] *= k; img.data[i + 2] *= k;
        }
        ctx.putImageData(img, 0, 0);
        const tex = new THREE.CanvasTexture(canvas);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
        tex.anisotropy = 8;
        return tex;
    })();
}

function tortoiseTexture() {
    return cached('tortoise', () => {
        const size = 256;
        const noise = makeNoise(4242);
        const data = new Uint8Array(size * size * 4);
        for (let y = 0; y < size; y++) {
            for (let x = 0; x < size; x++) {
                let n = noise(x / 16, y / 8, 16) * 0.6 + noise(x / 8, y / 4, 32) * 0.4;
                n = smoothstep(0.35, 0.75, n);
                const o = (y * size + x) * 4;
                data[o] = lerp(150, 28, n); data[o + 1] = lerp(92, 14, n); data[o + 2] = lerp(38, 8, n); data[o + 3] = 255;
            }
        }
        return dataTexture(data, size, true);
    });
}

// --------------------------------------------------------------- geometry

/**
 * Grid geometry from a sampler fn(u, v, outPoint) -> ao (or undefined = 1).
 * UVs are derived from the final position by uvFn(p) -> [u, v] (metres).
 */
function gridGeometry(rows, cols, fn, uvFn, uvTile = 1) {
    const pos = new Float32Array((rows + 1) * (cols + 1) * 3);
    const col = new Float32Array((rows + 1) * (cols + 1) * 3);
    const uv = new Float32Array((rows + 1) * (cols + 1) * 2);
    const idx = [];
    const p = new THREE.Vector3();
    let k = 0;
    for (let i = 0; i <= rows; i++) {
        for (let j = 0; j <= cols; j++) {
            const ao = fn(i / rows, j / cols, p);
            const a = ao === undefined ? 1 : clamp(ao, 0, 1);
            pos[k * 3] = p.x; pos[k * 3 + 1] = p.y; pos[k * 3 + 2] = p.z;
            col[k * 3] = a; col[k * 3 + 1] = a; col[k * 3 + 2] = a;
            const t = uvFn(p);
            uv[k * 2] = t[0] / uvTile; uv[k * 2 + 1] = t[1] / uvTile;
            k++;
        }
    }
    for (let i = 0; i < rows; i++) {
        for (let j = 0; j < cols; j++) {
            const a = i * (cols + 1) + j;
            idx.push(a, a + cols + 1, a + 1, a + 1, a + cols + 1, a + cols + 2);
        }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    g.setIndex(idx);
    g.computeVertexNormals();
    return g;
}

/** Ribbon from a polyline on a garment edge down (towards the axis) to the layer below. */
function edgeStrip(points, torso, depth, aoTop = 0.9, aoBottom = 0.45) {
    const n = points.length;
    const pos = new Float32Array(n * 2 * 3);
    const col = new Float32Array(n * 2 * 3);
    const uv = new Float32Array(n * 2 * 2);
    const idx = [];
    for (let i = 0; i < n; i++) {
        const p = points[i];
        const s = torso.section(p.y);
        const dx = p.x - torso.neck.cx, dz = p.z - s.cz;
        const d = Math.hypot(dx, dz) || 1;
        pos.set([p.x, p.y, p.z, p.x - dx / d * depth, p.y, p.z - dz / d * depth], i * 6);
        col.set([aoTop, aoTop, aoTop, aoBottom, aoBottom, aoBottom], i * 6);
        uv.set([i * 0.0004, 0, i * 0.0004, 0.004], i * 4);
        if (i < n - 1) {
            const a = i * 2;
            idx.push(a, a + 1, a + 2, a + 2, a + 1, a + 3);
        }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    g.setIndex(idx);
    g.computeVertexNormals();
    return fixWinding(g, torso);
}

function fixWinding(geometry, torso) {
    // Make normals point away from the torso axis (grid winding varies).
    const pos = geometry.attributes.position;
    const nrm = geometry.attributes.normal;
    let score = 0;
    for (let i = 0; i < pos.count; i += 3) {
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

// Cloth shadows. The stock PCF filter takes 5 rotated taps; with the key
// light's wide radius that shows as a halftone-like per-pixel dither on lit
// cloth, worst on white shirts and light suits. Garments use 16 Vogel-disk
// taps (as the skin does) plus a slope-scaled bias so the wide kernel does
// not self-shadow surfaces lit at a grazing angle.
const CLOTH_SHADOW_SEARCH = 'directLight.color *= ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;';
const CLOTH_SHADOW_REPLACE = 'directLight.color *= ( directLight.visible && receiveShadow ) ? CLOTH_GET_SHADOW( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias - clothSlopeBias( geometryNormal, directLight.direction, directionalLightShadow.shadowRadius / directionalLightShadow.shadowMapSize.x ), directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;';
const CLOTH_SHADOW_PARS = /* glsl */`
#include <shadowmap_pars_fragment>
// Depth offset (shadow-map depth units) covering the filter radius on a
// surface tilted away from the light; the key light's shadow camera spans
// ~0.6 m across and 2.4 m in depth.
float clothSlopeBias( vec3 n, vec3 l, float radiusUv ) {
    float ndl = clamp( abs( dot( n, l ) ), 0.25, 1.0 );
    return radiusUv * 0.6 / 2.4 * sqrt( 1.0 - ndl * ndl ) / ndl;
}
#if defined( USE_SHADOWMAP ) && defined( SHADOWMAP_TYPE_PCF )
float clothShadow( sampler2DShadow shadowMap, vec2 shadowMapSize, float shadowIntensity, float shadowBias, float shadowRadius, vec4 shadowCoord ) {
    shadowCoord.xyz /= shadowCoord.w;
    #ifdef USE_REVERSED_DEPTH_BUFFER
        shadowCoord.z -= shadowBias;
    #else
        shadowCoord.z += shadowBias;
    #endif
    if ( shadowCoord.x < 0.0 || shadowCoord.x > 1.0 || shadowCoord.y < 0.0 || shadowCoord.y > 1.0 || shadowCoord.z > 1.0 ) return 1.0;
    vec2 radius = shadowRadius / shadowMapSize;
    float phi = interleavedGradientNoise( gl_FragCoord.xy ) * PI2;
    float shadow = 0.0;
    for ( int k = 0; k < 16; k ++ ) {
        shadow += texture( shadowMap, vec3( shadowCoord.xy + vogelDiskSample( k, 16, phi ) * radius, shadowCoord.z ) );
    }
    return mix( 1.0, shadow / 16.0, shadowIntensity );
}
#define CLOTH_GET_SHADOW clothShadow
#else
#define CLOTH_GET_SHADOW getShadow
#endif
`;

function clothShadows(material) {
    const chunk = THREE.ShaderChunk.lights_fragment_begin;
    if (!chunk.includes(CLOTH_SHADOW_SEARCH)) return material;
    material.onBeforeCompile = shader => {
        shader.fragmentShader = shader.fragmentShader
            .replace('#include <shadowmap_pars_fragment>', CLOTH_SHADOW_PARS)
            .replace('#include <lights_fragment_begin>', chunk.replace(CLOTH_SHADOW_SEARCH, CLOTH_SHADOW_REPLACE));
    };
    material.customProgramCacheKey = () => 'cloth-shadow';
    return material;
}

function fabricMaterial(color, kind, opts = {}) {
    const linear = new THREE.Color(color[0], color[1], color[2]);
    // Albedo map averages ~0.9: compensate so the requested colour is the mean.
    const base = linear.clone().multiplyScalar(1 / 0.9);
    const m = new THREE.MeshPhysicalMaterial({
        color: base,
        roughness: opts.roughness ?? 0.8,
        metalness: 0,
        sheen: opts.sheen ?? 0.7,
        sheenRoughness: opts.sheenRoughness ?? 0.5,
        sheenColor: linear.clone().lerp(new THREE.Color(1, 1, 1), opts.sheenTint ?? 0.3),
        specularIntensity: opts.specular ?? 0.3,
        envMapIntensity: opts.env ?? 0.75,
        vertexColors: true,
        side: THREE.DoubleSide
    });
    m.normalMap = fabricNormalTexture(kind);
    const ns = opts.normalScale ?? 0.4;
    m.normalScale = new THREE.Vector2(ns, ns);
    m.map = fabricAlbedoTexture(kind, opts.pattern || 'plain');
    m.userData.tile = FABRIC_TILE[kind];
    return clothShadows(m);
}

const cylUv = torso => p => {
    const s = torso.section(p.y);
    return [Math.atan2(p.x - torso.neck.cx, p.z - s.cz) * 0.17, p.y];
};

/**
 * Builds the clothed torso. Returns { group, torso, update(frame, t), dispose }.
 * options.skinColor: linear THREE.Color of the face skin (for open necklines).
 */
export function buildWardrobe(persona, neck, deformUniforms, options = {}) {
    const steps = buildWardrobeSteps(persona, neck, deformUniforms, options);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
}

/**
 * Same as buildWardrobe, as a generator that yields between garment pieces
 * so the renderer can spread a speaker change over several frames. Nothing
 * here touches the scene or shared state; the result is the generator's
 * return value.
 */
export function* buildWardrobeSteps(persona, neck, deformUniforms, options = {}) {
    const group = new THREE.Group();
    group.name = 'wardrobe';
    const torso = new TorsoModel(neck, persona);
    const cl = persona.clothing;
    const female = persona.female;
    const rng = mulberry32(persona.seed ^ 0x51ab);
    // Separate stream for small asymmetries (keeps the main draws stable).
    const rngA = mulberry32(persona.seed ^ 0x7e11);
    const asym = {
        knotShift: (rngA() - 0.5) * 0.005,                  // tie slightly off centre
        roll: [1 + (rngA() - 0.5) * 0.4, 1 + (rngA() - 0.5) * 0.4],   // lapel roll per side
        folds: [0, 1].map(() => ({ x: 0.07 + rngA() * 0.03, ang: 1.05 + rngA() * 0.3, amp: 0.0011 + rngA() * 0.0008 }))
    };
    const disposables = [];
    const uv = cylUv(torso);
    const add = (geometry, material, name, opts = {}) => {
        const mesh = new THREE.Mesh(geometry, material);
        mesh.name = name;
        mesh.castShadow = opts.cast !== false;
        mesh.receiveShadow = true;
        if (opts.renderOrder) mesh.renderOrder = opts.renderOrder;
        group.add(mesh);
        disposables.push(geometry);
        return mesh;
    };
    const ownMaterial = m => { disposables.push(m); return m; };
    // Multiply-blended material for soft contact shadows laid over garments.
    let shadeMat = null;
    const collarShadeMaterial = () => shadeMat || (shadeMat = ownMaterial(new THREE.MeshBasicMaterial({
        vertexColors: true, transparent: true, depthWrite: false,
        blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
        blendSrc: THREE.DstColorFactor, blendDst: THREE.ZeroFactor,
        polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
        side: THREE.DoubleSide
    })));

    const cx = neck.cx;
    const yBottom = torso.yBottom;
    const S = torso.shoulder;
    const kx = S / 0.234;                              // horizontal scale of tailoring
    const nA = neck.a;

    // ---- What is worn.
    const top = female ? cl.collar : 'shirt';          // shirt | blouse | crew
    const tie = !female && cl.tie === 'tie';
    const openShirt = top === 'shirt' && !tie;
    const lapels = cl.lapel;
    const breakY = female ? -0.4 : -0.5;

    // ---- Shirt collar heights (front/back of band; collar is higher behind).
    const lift = female ? 0.006 : 0;
    const band = {
        fb: -0.163 + lift, ft: -0.13 + lift,
        bb: -0.127 + lift, bt: -0.093 + lift
    };
    const hb = phi => (1 - Math.cos(phi)) / 2;
    const bandBottom = phi => lerp(band.fb, band.bb, Math.pow(hb(phi), 0.8));
    const bandTop = phi => lerp(band.ft, band.bt, Math.pow(hb(phi), 0.65)) - (openShirt ? 0.016 * Math.pow(Math.max(0, Math.cos(phi)), 3) : 0);
    // (Measured, not assumed: the band sits just outside the neck surface.)
    const bandR = (y, phi, extra = 0) => torso.neckRadius(y, phi) + 0.0017 + extra;
    const bandPoint = (y, phi, extra, out) => {
        const r = bandR(y, phi, extra);
        out.set(cx + Math.sin(phi) * r, y, neck.cz + Math.cos(phi) * r);
        return out;
    };

    // ---- Jacket opening (lapel roll line) as half-width in front projection.
    const gorgeY = -0.17;
    const rollTopX = nA + 0.017;                       // roll line meets the collar near the neck
    const rollX = y => {
        if (!lapels && female) {
            // Collarless blazer: soft curve from the neck side to the top button.
            const u = clamp((-0.146 - y) / (-0.146 - breakY), 0, 1);
            return (nA + 0.016) * Math.pow(1 - u, 0.5) * (1 - 0.06 * Math.sin(u * Math.PI));
        }
        const gx = (nA + 0.0) * (female ? 1.04 : 1.0);
        if (y >= gorgeY) return gx + (rollTopX - gx) * smoothstep(gorgeY, -0.128, y);
        return gx * Math.pow(clamp((y - breakY) / (gorgeY - breakY), 0, 1), 0.85);
    };
    // Notch lapel outline: gorge G0 on the roll line, notch N on the gorge seam
    // G0 -> C (collar point), lapel peak P, widest point W, break point B.
    const G0 = { x: rollX(gorgeY), y: gorgeY };
    const C = { x: G0.x + 0.053 * kx, y: gorgeY - 0.0055 };
    const nT = 0.62;
    const N = { x: lerp(G0.x, C.x, nT), y: lerp(G0.y, C.y, nT) };
    const P = { x: N.x + 0.03 * kx, y: N.y - 0.027 };
    const Wd = { x: P.x + 0.011 * kx, y: -0.25 };
    const B = { x: 0, y: breakY };
    const lapelOuterX = y => {
        if (y > P.y) return N.x + (P.x - N.x) * clamp((N.y - y) / (N.y - P.y), 0, 1);
        if (y > Wd.y) return P.x + (Wd.x - P.x) * Math.sin(((P.y - y) / (P.y - Wd.y)) * Math.PI / 2);
        return Wd.x * clamp((y - breakY) / (Wd.y - breakY), 0, 1);
    };
    // Boundary curves of the lapel in front projection (for a Coons patch).
    const lapelTop = v => {
        const lenA = Math.hypot(N.x - G0.x, N.y - G0.y), lenB = Math.hypot(P.x - N.x, P.y - N.y);
        const d = v * (lenA + lenB);
        if (d <= lenA) { const t = d / lenA; return { x: lerp(G0.x, N.x, t), y: lerp(G0.y, N.y, t) + 0.0006 }; }
        const t = (d - lenA) / lenB;
        return { x: lerp(N.x, P.x, t), y: lerp(N.y, P.y, t) };
    };
    const lapelInner = u => { const y = lerp(G0.y, B.y, u); return { x: rollX(y), y }; };
    const lapelOuter = u => {
        // P -> W (belly) -> B, parametrised by height.
        const y = lerp(P.y, B.y, u);
        return { x: lapelOuterX(y), y };
    };

    // ---- Tie knot (needed early: collar points ride over it).
    const knot = tie ? {
        top: band.ft + 0.001,              // covers the band gap (snug under the collar)
        h: 0.043 + rng() * 0.006,
        wTop: 0.0235 + rng() * 0.003,
        wBot: 0.012,
        lean: (rng() - 0.5) * 0.004,
        shift: asym.knotShift
    } : null;
    const frontZ = y => torso.point(y, 0, 0, new THREE.Vector3()).z;
    const bandFrontZ = y => neck.cz + bandR(y, 0, 0.001);
    const knotBaseZ = y => Math.max(frontZ(y) + 0.002, y > band.fb - 0.004 ? bandFrontZ(y) : -1);
    const knotDepth = (u, w) => (0.0145 + 0.0045 * Math.sin(u * Math.PI * 0.9)) * Math.pow(Math.max(0, 1 - Math.pow(Math.abs(w), 2.4)), 0.55);
    const knotZ = (x, y) => {
        if (!knot) return -Infinity;
        const u = (knot.top - y) / knot.h;
        if (u < 0 || u > 1) return -Infinity;
        const hw = lerp(knot.wTop, knot.wBot, Math.pow(u, 0.9));
        const w = (x - knot.shift - knot.lean * u) / hw;
        if (Math.abs(w) >= 1) return -Infinity;
        return knotBaseZ(y) + knotDepth(u, w);
    };

    // ================================================================ SKIN
    if (openShirt || top === 'blouse') {
        // The skin pipeline may supply its own material (options.chestMaterial,
        // not disposed here); otherwise a plain stand-in in the persona's
        // base skin colour, without any extra tone adjustment.
        const chestMat = options.chestMaterial || ownMaterial(new THREE.MeshPhysicalMaterial({
            color: options.skinColor ? options.skinColor.clone() : new THREE.Color(...persona.skin.base),
            roughness: 0.5, sheen: 0.25, sheenColor: new THREE.Color(0.35, 0.22, 0.18),
            specularIntensity: 0.35, envMapIntensity: 0.55, vertexColors: true
        }));
        const vDepth = top === 'blouse' ? -0.225 : -0.2;
        // Short necks (small heads) end above the usual start height: start
        // higher there so no gap opens between neck rim and chest.
        const y0 = Math.max(-0.16, Math.min(-0.145, (neck.bottomFront ?? -0.2) + 0.008));
        const dy0 = y0 + 0.16;
        add(fixWinding(gridGeometry(22, 30, (u, v, p) => {
            const y = y0 - u * (0.09 + dy0);
            const phi = (v - 0.5) * 2.4;
            // Starts just above the lower rim of the baked neck and tucks
            // under it, so the neck covers the join.
            torso.point(y, phi, -0.0014 - 0.008 * smoothstep(-0.185 + dy0, y0, y), p);
            // Sternal notch and collarbone hint as AO.
            const x = p.x - cx;
            const notch = gauss(x / 0.012, 1) * gauss((y + 0.165) / 0.012, 1);
            const clav = gauss((y - (-0.172 - Math.abs(x) * 0.12)) / 0.006, 1) * smoothstep(0.02, 0.05, Math.abs(x));
            const neckline = smoothstep(vDepth + 0.04, vDepth, y);
            return 1 - 0.25 * notch - 0.1 * clav - 0.35 * neckline;
        }, uv), torso), chestMat, 'chest-skin', { cast: false });
    }

    yield 'skin';
    // ================================================================ SHIRT / TOP
    const shirtPattern = female ? 'plain' : pickPattern(rng, [['plain', 5], ['fine', 2], ['stripe', 1.2]]);
    const shirtMat = ownMaterial(fabricMaterial(cl.shirt, top === 'crew' ? 'knit' : top === 'blouse' ? 'satin' : 'cotton', {
        roughness: top === 'blouse' ? 0.42 : top === 'crew' ? 0.88 : 0.62,
        sheen: top === 'crew' ? 0.8 : top === 'blouse' ? 0.45 : 0.3,
        sheenRoughness: top === 'blouse' ? 0.3 : 0.6,
        specular: top === 'blouse' ? 0.55 : 0.3,
        normalScale: top === 'crew' ? 0.55 : top === 'blouse' ? 0.25 : 0.32,
        env: 0.8,
        pattern: shirtPattern
    }));
    const shirtTile = shirtMat.userData.tile;
    // Open fronts (V of an open shirt or blouse): half-width of the opening.
    const vOpen = y => {
        // Open placket: the fronts part from the collar down to the first
        // fastened button (~-0.225), slightly convex like real cloth.
        if (openShirt) return 0.031 * Math.pow(smoothstep(-0.226, -0.148, y), 0.8) + 0.004;
        if (top === 'blouse') return (nA + 0.006) * smoothstep(-0.228, -0.125, y);
        return 0;
    };
    // Neckline heights: low at the front, on the trapezius at the sides and
    // rising only right behind the neck (corners must not show above the
    // shoulders in a frontal view).
    const necklineY = (front, side, back) => phi => {
        const a = Math.abs(Math.atan2(Math.sin(phi), Math.cos(phi)));
        return front + (side - front) * smoothstep(0, 1.5, a) + (back - side) * smoothstep(2.2, Math.PI, a);
    };
    // Round neckline: a real U that dips at the front towards the sternal
    // notch (a nearly level cut read as a stiff bib), never below the skin.
    const crewFront = Math.max(-0.164, Math.min(-0.152, (neck.bottomFront ?? -0.2) + 0.008));
    const crewTop = necklineY(crewFront, -0.139, -0.129);
    {
        // Front panel(s) inside the jacket; sides reach under the collar.
        const halves = vOpen(-0.15) > 0 ? [-1, 1] : [0];
        for (const side of halves) {
            add(fixWinding(gridGeometry(56, 48, (u, v, p) => {
                // Columns: phi from the opening edge (or centre) to the side.
                let phiIn, phiOut;
                // Same row height as `y` below (front top of the panel), so the
                // opening edge matches vOpen(y) and the placket/blouse edges.
                const yProbe = lerp(top === 'blouse' ? -0.125 : bandBottom(0) + 0.004, yBottom, Math.pow(u, 1.15));
                if (side === 0) {
                    // A crew top is a closed tube (its neckline shows all round).
                    const span = top === 'crew' ? Math.PI : 1.9;
                    phiIn = -span; phiOut = span;
                } else {
                    phiIn = torso.phiForX(yProbe, vOpen(yProbe), 0.002) - (yProbe < -0.222 ? 0.08 : 0);
                    phiOut = 1.9;
                }
                const phi0 = lerp(phiIn, phiOut, v);
                const phi = side === 0 ? phi0 : phi0 * side;
                const topY = top === 'crew' ? crewTop(phi) : top === 'blouse' ? lerp(-0.125, -0.12, hb(phi)) : bandBottom(phi) + 0.004;
                const y = lerp(topY, yBottom, Math.pow(u, 1.15));
                const x = Math.abs(Math.sin(phi)) * 0.1;
                // Gentle drape folds below the opening, slight blousing near the waist seam.
                let off = 0.0015 + (top === 'blouse' ? 0.002 : 0);
                const fold = Math.sin(phi * 18 + y * 30) * 0.0006 * smoothstep(-0.18, -0.35, y);
                off += fold;
                if (top === 'blouse') off += 0.0018 * Math.sin(phi * 9 + 1.3) * smoothstep(-0.16, -0.3, y);
                if (top === 'crew') {
                    off += 0.0008 * smoothstep(0.004, 0, Math.abs(y - topY));
                    // Soft knit folds below the neckline (the fabric eases
                    // round the neck and over the chest, a few shallow ripples).
                    const near = smoothstep(topY - 0.045, topY - 0.006, y) * (1 - smoothstep(topY - 0.004, topY, y));
                    off += near * (0.0009 * Math.sin(phi * 9 + 0.7 + asym.knotShift * 400) + 0.0005 * Math.sin(phi * 17 - 1.1)) * (0.5 + 0.5 * Math.max(0, Math.cos(phi)));
                }
                torso.point(y, phi, off, p);
                // AO: under the collar band, along the jacket opening, beside the tie.
                let ao = 1;
                const X = Math.abs(p.x - cx);
                const dJacket = rollX(y) - X;
                ao *= 1 - 0.45 * Math.exp(-Math.max(0, dJacket) / 0.009);
                if (top === 'shirt') ao *= 1 - 0.35 * Math.exp(-Math.max(0, bandBottom(phi) - y) / 0.006);
                if (tie) {
                    const tw = tieHalfWidth(y);
                    ao *= 1 - 0.4 * Math.exp(-Math.max(0, X - tw) / 0.006);
                }
                // Shade along the opening edge, fading out below the V (only the
                // faint placket fold remains on the closed front).
                if (side !== 0) ao *= 1 - (0.08 + 0.22 * smoothstep(-0.236, -0.212, y)) * Math.exp(-Math.max(0, X - vOpen(y)) / 0.004);
                return ao * (1 - 0.15 * smoothstep(0.08, 0.16, x));
            }, uv, shirtTile), torso), shirtMat, 'shirt');
        }
        if (top === 'crew') {
            // Ribbed neckband.
            add(fixWinding(gridGeometry(4, 72, (u, v, p) => {
                const phi = (v - 0.5) * 2 * Math.PI;
                const y = crewTop(phi) - u * 0.008;
                torso.point(y, phi, 0.0012 + 0.0006 * Math.sin(u * Math.PI), p);
                return 0.85 + 0.15 * Math.sin(u * Math.PI);
            }, uv, shirtTile), torso), shirtMat, 'neckband');
        }
        if (openShirt) {
            // Placket edges of the open front, slightly rolled outwards.
            for (const side of [-1, 1]) {
                const pts = [];
                for (let i = 0; i <= 40; i++) {
                    const y = lerp(bandBottom(0.42) + 0.002, -0.222, i / 40);
                    const phi = side * torso.phiForX(y, vOpen(y), 0.002);
                    pts.push(torso.point(y, phi, 0.0042, new THREE.Vector3()));
                }
                add(edgeStrip(pts, torso, 0.0026, 0.86, 0.6), shirtMat, 'placket-edge');
            }
        }
        if (top === 'blouse') {
            // Turned V edge with facing (visible thickness).
            for (const side of [-1, 1]) {
                const pts = [];
                for (let i = 0; i <= 40; i++) {
                    const y = lerp(-0.124, -0.226, i / 40);
                    const phi = side * torso.phiForX(y, vOpen(y), 0.004);
                    pts.push(torso.point(y, phi, 0.0045, new THREE.Vector3()));
                }
                add(edgeStrip(pts, torso, 0.0035, 0.75, 0.45), shirtMat, 'blouse-edge');
            }
        }
    }

    yield 'shirt';
    // ---- Collar band + fall with spread points (shirts).
    if (top === 'shirt') {
        const gap = openShirt ? 0.42 : 0.003;
        add(fixWinding(gridGeometry(10, 80, (u, v, p) => {
            const phi = gap + v * (Math.PI * 2 - 2 * gap);
            const y = lerp(bandBottom(phi), bandTop(phi), u);
            // Slight cone: band hugs at the top, sits off the neck at the bottom.
            // Open collars: the unbuttoned band ends lean away from the neck.
            const flare = openShirt ? 0.007 * Math.pow(Math.max(0, Math.cos(phi)), 4) * u : 0;
            bandPoint(y, phi, 0.0009 * (1 - u) + 0.0005 * Math.sin(u * Math.PI) + flare, p);
            return 0.8 + 0.2 * u;
        }, uv, shirtTile), torso), shirtMat, 'collar-band');
        // Top button of the band (open shirts show it, closed ones hide it under the knot).
        const phi0 = openShirt ? 0.4 : 0.13;
        // Semi-spread points (~7 cm long) for ties; open collars lie wider.
        const tipX = openShirt ? 0.074 * kx : 0.046 * kx;
        const tipY = openShirt ? -0.19 : -0.183;
        for (const side of [-1, 1]) {
            const phiTip = torso.phiForX(tipY, tipX, 0.006);
            const edgePts = [];
            const frontPts = [];
            const rows = 22, cols = 110;           // fine enough that the jacket intersection line stays smooth
            const fallPoint = (t, v, p) => {
                const phiBase = phi0 + (Math.PI - phi0) * v;
                // A sliver of the band shows above the fall at the sides and back.
                const foldY = bandTop(phiBase) + 0.0018 - 0.0042 * smoothstep(0.12, 0.45, v);
                const dropFront = foldY - tipY;
                // Outer edge runs nearly straight from the point up towards the
                // shoulder (no rounded lobe beside the jacket gorge).
                // The outer edge (t = 1) runs straight from the point up and out
                // to where it passes under the jacket collar: angle and drop are
                // interpolated together over the leaf (a separate angle shear and
                // drop made it go out, then up - a rounded club shape).
                const vE = 0.4, k = clamp(v / vE, 0, 1);
                const phiSide = phi0 + (Math.PI - phi0) * vE;
                const phiEdge = v < vE ? lerp(phiTip, phiSide, k) : phiBase;
                const drop = lerp(dropFront, foldY - bandBottom(phiBase) + 0.004, k);
                const shear = phiEdge - phiBase;
                const y = foldY - t * drop;
                const phi = (phiBase + t * shear) * side;
                const front = 1 - smoothstep(0, 0.35, v);
                const base = Math.max(bandR(y, phi, 0.0024), torso.radius(y, phi) + 0.0024);
                const r = base + 0.0006 * t + 0.0012 * Math.sin(Math.PI * Math.min(1, t * 1.2)) + 0.0015 * front * t * t;
                p.set(cx + Math.sin(phi) * r, y, neck.cz + Math.cos(phi) * r);
                if (y < -0.118) {
                    // Over the shirt front the centre is the torso section centre.
                    const s = torso.section(y);
                    const rr = Math.max(base, torso.radius(y, phi) + 0.0026) + (r - base);
                    const q = new THREE.Vector3(cx + Math.sin(phi) * rr, y, s.cz + Math.cos(phi) * rr);
                    if (q.z > p.z) p.copy(q);
                }
                const kz = knotZ(p.x - cx, p.y);
                if (kz > p.z - 0.0018) p.z = kz + 0.0018;
                // Collar points under the jacket collar get darker toward the shoulders.
                return (1 - 0.3 * smoothstep(0.35, 1, t) * smoothstep(0.2, 0.45, v)) * (0.88 + 0.12 * (1 - t));
            };
            add(fixWinding(gridGeometry(rows, cols, (u, v, p) => fallPoint(u, v, p), uv, shirtTile), torso), shirtMat, 'collar-fall');
            for (let j = 0; j <= cols; j++) { const q = new THREE.Vector3(); fallPoint(1, j / cols, q); edgePts.push(q); }
            for (let i = 0; i <= rows; i++) { const q = new THREE.Vector3(); fallPoint(i / rows, 0, q); frontPts.push(q); }
            add(edgeStrip(edgePts.slice(0, Math.round(cols * 0.6)), torso, 0.0028, 0.9, 0.5), shirtMat, 'collar-edge');
            add(edgeStrip(frontPts, torso, 0.0028, 0.9, 0.72), shirtMat, 'collar-front-edge');
            // Soft shadow under the leaf's outer edge (on the shirt front or
            // the tie): a multiply-blended band just below the edge.
            const shadowPts = edgePts.slice(0, Math.round(cols * 0.42));
            const n = shadowPts.length - 1;
            const shade = gridGeometry(4, n, (u, v, p) => {
                // Offset away from the leaf, perpendicular to its edge.
                const j = Math.round(v * n);
                const q = shadowPts[j];
                const q0 = shadowPts[Math.max(0, j - 1)], q1 = shadowPts[Math.min(n, j + 1)];
                const ex = q1.x - q0.x, ey = q1.y - q0.y, el = Math.hypot(ex, ey) || 1;
                const nx = side * ey / el, ny = -side * ex / el;
                const d = 0.0012 + u * 0.0075;
                const y = q.y + ny * d;
                const x = q.x - cx + nx * d;
                const phi = Math.sign(x) * torso.phiForX(y, Math.abs(x), 0.0032);
                torso.point(y, phi, 0.0032, p);
                const kz = knotZ(p.x - cx, p.y);
                if (kz + 0.001 > p.z) p.z = kz + 0.001;
                if (tie) {
                    // Over the blade.
                    const bz = frontZ(y) + 0.0032 + 0.011 * Math.exp(-(knot.top - knot.h + 0.005 - y) / 0.05) + 0.0035;
                    if (Math.abs(p.x - cx - knot.lean - knot.shift) < tieHalfWidth(y) && bz > p.z) p.z = bz;
                }
                const ends = smoothstep(0, 0.12, v) * smoothstep(1, 0.75, v);
                return 1 - 0.42 * Math.pow(1 - u, 1.6) * ends;
            }, () => [0, 0]);
            add(shade, collarShadeMaterial(), 'collar-shadow', { cast: false, renderOrder: 2 });
        }
        if (openShirt) {
            // Placket buttons.
            const btnMat = ownMaterial(new THREE.MeshPhysicalMaterial({ color: new THREE.Color(...cl.shirt).multiplyScalar(0.92), roughness: 0.25, clearcoat: 0.6 }));
            const geo = new THREE.CylinderGeometry(0.0046, 0.0046, 0.0016, 18);
            disposables.push(geo);
            for (const y of [-0.235, -0.33]) {
                const b = new THREE.Mesh(geo, btnMat);
                const pz = torso.point(y, 0, 0.0035, new THREE.Vector3());
                b.position.set(cx + 0.006, y, pz.z);
                b.rotation.x = Math.PI / 2;
                group.add(b);
            }
        }
    }

    yield 'collar';
    // ================================================================ TIE
    function tieHalfWidth(y) {
        if (!knot) return 0;
        const yt = knot.top - knot.h;
        if (y > yt) return lerp(knot.wTop, knot.wBot, clamp((knot.top - y) / knot.h, 0, 1));
        return Math.min(0.043, 0.0118 + (yt - y) * 0.078);
    }
    if (tie) {
        const tieMat = ownMaterial(fabricMaterial([1, 1, 1], 'silk', {
            roughness: 0.34, sheen: 0.55, sheenRoughness: 0.32, sheenTint: 0.5, normalScale: 0.18, specular: 0.65, env: 1.0
        }));
        tieMat.map = tiePatternTexture(persona);
        disposables.push(tieMat.map);
        tieMat.color.set(0xffffff);
        tieMat.sheenColor.setRGB(...cl.tieColor.map(v => Math.min(1, v * 1.6 + 0.08)));
        const k = knot;
        const knotTileU = 0.06;
        // Knot: wrapped band seen as an inverted trapezoid with a diagonal fold.
        add(gridGeometry(22, 26, (u, v, p) => {
            const w = (v - 0.5) * 2;
            const hw = lerp(k.wTop, k.wBot, Math.pow(u, 0.9));
            const y = k.top - u * k.h;
            const x = w * hw + k.lean * u + k.shift;
            let z = knotBaseZ(y) + knotDepth(u, w);
            // Diagonal crease where the front band wraps over itself.
            const crease = w - (0.55 - 1.1 * u);
            z -= 0.0011 * gauss(crease, 0.12) * (1 - Math.abs(w)) ;
            z += 0.0006 * Math.sin(u * 9 + w * 3);
            p.set(cx + x, y, z);
            return (1 - 0.3 * Math.exp(-u / 0.08)) * (1 - 0.25 * Math.pow(Math.abs(w), 3)) * (1 - 0.15 * gauss(crease, 0.08));
        }, p => [(p.x - cx) * 0.7 + (p.y - k.top) * 0.7, (p.y - k.top) * 0.7 - (p.x - cx) * 0.7], knotTileU), tieMat, 'tie-knot');
        // Blade with dimple below the knot, rolled edges.
        const yt = k.top - k.h + 0.005;
        const sway = (rng() - 0.5) * 0.008;
        const bladeAt = (u, v, p) => {
            const y = yt - u * (yt - (yBottom + 0.05));
            const dist = yt - y;
            const hw = tieHalfWidth(y);
            const w = (v - 0.5) * 2;
            const aw = Math.abs(w);
            const xc = k.lean + k.shift + sway * smoothstep(0.02, 0.3, dist);
            let z = frontZ(y) + 0.0032 + 0.011 * Math.exp(-dist / 0.05);
            z = Math.max(z, knotBaseZ(Math.min(y, k.top)) + 0.004 * Math.exp(-dist / 0.02));
            z += 0.0028 * (1 - w * w);
            // Dimple: centre crease with raised folds either side, fading down.
            const dim = Math.exp(-dist / 0.024);
            z -= 0.0042 * dim * gauss(w, 0.2);
            z += 0.0014 * dim * gauss(aw - 0.5, 0.2);
            // Edges roll back towards the shirt (visible thickness).
            if (aw > 0.86) z -= 0.004 * Math.pow((aw - 0.86) / 0.14, 2);
            const x = xc + w * hw * (aw > 0.86 ? 1 - 0.04 * (aw - 0.86) / 0.14 : 1);
            p.set(cx + x, y, z);
            return (1 - 0.5 * Math.exp(-dist / 0.012)) * (1 - 0.28 * dim * gauss(w, 0.18)) * (1 - 0.2 * Math.pow(aw, 6));
        };
        add(gridGeometry(60, 24, bladeAt, p => [p.x - cx, p.y], 0.06), tieMat, 'tie-blade');
    }

    yield 'tie';
    // ================================================================ JACKET
    const jacketPattern = pickPattern(rng, female ? [['plain', 6], ['check', 0.6]] : [['plain', 6], ['pin', 1], ['chalk', 0.7], ['check', 0.5]]);
    const jacketMat = ownMaterial(fabricMaterial(cl.suit, 'wool', {
        roughness: 0.82, sheen: 0.9, sheenRoughness: 0.45, sheenTint: 0.28, normalScale: 0.35, specular: 0.22, env: 0.7,
        pattern: jacketPattern
    }));
    const jTile = jacketMat.userData.tile;
    const yA = torso.yAcromion;
    const Sb = torso.bodyShoulder;
    // Collar outer edge (y as function of |phi|), used for AO on the shoulders.
    const phiC = torso.phiForX(C.y, C.x, JACKET_OFFSET);
    const phiF0 = torso.phiForX(gorgeY, rollX(gorgeY), JACKET_OFFSET);
    const collarDrop = top === 'shirt' ? 0 : 0.012;
    // Fold line well below the shirt collar's top edge: the jacket collar
    // lies on the shoulders instead of standing up beside the neck.
    const collarFoldBack = band.bt - 0.03 - collarDrop;
    const collarFoldSide = lerp(band.ft, band.bt, 0.64) - 0.023 - collarDrop;
    const collarOuterSide = torso.yTrap - 0.011;
    const collarOuterY = v => v < 0.3 ? lerp(C.y, collarOuterSide, smoothstep(0, 0.3, v)) : lerp(collarOuterSide, collarFoldBack - 0.041, smoothstep(0.3, 1, v));
    const collarFoldY = v => v < 0.22 ? lerp(gorgeY, collarFoldSide, smoothstep(0, 0.22, v)) : lerp(collarFoldSide, collarFoldBack, smoothstep(0.22, 1, v));
    const phiToV = (phiAbs, phiStart) => clamp((phiAbs - phiStart) / (Math.PI - phiStart), 0, 1);

    // Jacket surface offset: padding at the shoulder, armhole seam and sleeve head,
    // hollow below the collarbone, faint drape.
    const jacketOffset = (y, phi) => {
        const sp = Math.abs(Math.sin(phi));
        const front = Math.max(0, Math.cos(phi));
        let off = JACKET_OFFSET;
        // Lightly padded shoulder over the sleeve head (persona-dependent:
        // soft, unstructured shoulders on some jackets).
        const pad = torso.padding;
        off += 0.0035 * pad * smoothstep(0.7, 1, sp) * gauss((y - (yA - 0.015)) / 0.045, 1);
        off += 0.003 * pad * smoothstep(0.88, 1, sp) * gauss((y - (yA + 0.002)) / 0.026, 1);
        const pt = torso.point(y, phi, 0, tmpV);
        const X = Math.abs(pt.x - cx);
        // Cloth over the shoulder: shallow folds running from the collar out
        // towards the shoulder point, and slight sag between the collar and
        // the shoulder, so the jacket does not read inflated.
        {
            const shoulderBand = smoothstep(torso.aNeck + 0.02, torso.aNeck + 0.05, X) * smoothstep(Sb + 0.005, Sb - 0.03, X)
                * gauss((y - (torso.yTrap - 0.012 - Math.max(0, X - torso.aNeck) / torso.slope)) / 0.022, 1);
            if (shoulderBand > 0.01) {
                const side = Math.sin(phi) >= 0 ? 1 : 0;
                const ph = asym.folds[side].ang * 9.0;
                const along = X * 0.94 - y * 0.34;
                off += shoulderBand * (0.00055 * Math.sin(along * 210 + ph) + 0.00035 * Math.sin(along * 330 - ph * 1.7) - 0.0008);
            }
        }
        // Armhole seam runs down from the shoulder point, curving inwards.
        const t = clamp((yA - y) / 0.2, 0, 1);
        const seamX = Sb - 0.026 - 0.02 * t * t;
        if (y < yA + 0.01) {
            off -= 0.0009 * gauss((X - seamX) / 0.0022, 1) * front;
            off += 0.0022 * gauss((X - seamX - 0.012) / 0.01, 1) * smoothstep(yA + 0.01, yA - 0.03, y) * (1 - t) * front;
        }
        // Hollow between chest and sleeve head.
        off -= 0.003 * gauss((X - (seamX - 0.035)) / 0.028, 1) * gauss((y - (yA - 0.085)) / 0.05, 1) * front;
        // Chest drape and a few soft diagonal wrinkles towards the button.
        off += 0.0014 * gauss((X - (0.09 * kx)) / 0.05, 1) * smoothstep(-0.18, -0.3, y) * front;
        off += 0.0005 * Math.sin(X * 140 - y * 70) * smoothstep(-0.25, -0.4, y) * smoothstep(0.05, 0.12, X) * front;
        off += 0.00035 * Math.sin(phi * 23 + y * 41) + 0.00025 * Math.sin(phi * 47 - y * 63);
        // One broad, soft fold per side running from the shoulder down over
        // the chest (seeded position/angle/depth, so the sides differ).
        {
            const f = asym.folds[Math.sin(phi) >= 0 ? 1 : 0];
            const fx = f.x * kx, fy = torso.yTrap - 0.015 - Math.max(0, fx - torso.aNeck) / torso.slope;
            const dx = -Math.cos(f.ang), dy = -Math.sin(f.ang);    // down and slightly inwards
            const rx = X - fx, ry = y - fy;
            const along = rx * dx + ry * dy;
            const across = rx * dy - ry * dx;
            if (along > 0) {
                const env = smoothstep(0, 0.03, along) * (1 - smoothstep(0.1, 0.2, along));
                off += f.amp * (gauss(across / 0.013, 1) - 0.35 * gauss((Math.abs(across) - 0.022) / 0.009, 1)) * env * front;
            }
        }
        // Drag folds from the armpit towards the fastened button: a few soft
        // diagonal ridges with shallow valleys between them.
        if (y < yA - 0.06) {
            const ax = seamX - 0.012, ay = yA - 0.11;
            for (let k = 0; k < 3; k++) {
                const ang = -0.55 - k * 0.22;                 // radians below horizontal, inwards
                const dx = Math.cos(ang), dy = Math.sin(ang);
                const rx = X - ax, ry = y - ay;
                const along = -(rx * dx) + ry * dy;           // distance travelled from the armpit
                const across = rx * dy + ry * dx;
                if (along > 0) {
                    const env = smoothstep(0, 0.02, along) * (1 - smoothstep(0.05, 0.14 - k * 0.02, along));
                    off += (0.0016 - k * 0.0003) * (gauss(across / 0.0055, 1) - 0.45 * gauss((Math.abs(across) - 0.009) / 0.004, 1)) * env * front;
                }
            }
        }
        return off;
    };
    const tmpV = new THREE.Vector3();
    // Collarless blazer neckline: sits at the base of the neck (on the
    // trapezius at the sides), a little higher behind.
    const collarlessTop = necklineY(-0.149, -0.139, -0.132);
    const jacketPoint = (y, phi, extra, out) => torso.point(y, phi, jacketOffset(y, phi) + extra, out);

    {
        const rows = 90, cols = 150;
        // Front edge angle as a lookup table over height (the bisection per
        // vertex and iteration dominated the build time).
        const edgeN = 640, edgeTop = -0.09;
        const edgeTable = new Float32Array(edgeN + 1);
        for (let i = 0; i <= edgeN; i++) {
            const y = lerp(edgeTop, yBottom, i / edgeN);
            edgeTable[i] = torso.phiForX(y, Math.max(0, rollX(y) - 0.003), JACKET_OFFSET);
        }
        const edgeAt = y => {
            const f = clamp((edgeTop - y) / (edgeTop - yBottom), 0, 1) * edgeN;
            const i = Math.min(edgeN - 1, Math.floor(f));
            return lerp(edgeTable[i], edgeTable[i + 1], f - i);
        };
        add(fixWinding(gridGeometry(rows, cols, (u, v, p) => {
            let y = lerp(-0.12, yBottom, u);
            let phi = 0;
            for (let it = 0; it < 3; it++) {
                const edge = edgeAt(y);
                phi = edge + v * (Math.PI * 2 - 2 * edge);
                const vv = phiToV(Math.abs(Math.atan2(Math.sin(phi), Math.cos(phi))), phiF0);
                // Under the collar the body stops below the fold (it must not
                // peek out where the collar hugs the shirt collar).
                const topY = lapels ? collarFoldY(vv) - 0.001 - 0.014 * smoothstep(0.02, 0.14, vv) : collarlessTop(phi);
                y = lerp(Math.min(topY, -0.105), yBottom, u);
            }
            jacketPoint(y, phi, 0, p);
            // AO: beside the lapel edge and below the collar edge, armpit crease.
            const X = Math.abs(p.x - cx);
            let ao = 1;
            if (lapels && y < N.y + 0.004) {
                const e = X - lapelOuterX(y);
                if (e > -0.002) ao *= 1 - 0.5 * Math.exp(-Math.max(0, e) / 0.0045);
            }
            if (lapels) {
                const pa = Math.abs(Math.atan2(Math.sin(phi), Math.cos(phi)));
                const cv = phiToV(pa, phiC);
                if (pa > phiC - 0.05) ao *= 1 - 0.42 * Math.exp(-Math.max(0, collarOuterY(cv) - y) / 0.006);
            } else {
                ao *= 1 - 0.3 * Math.exp(-Math.max(0, X - rollX(y)) / 0.005);
            }
            const sp = Math.abs(Math.sin(phi));
            ao *= 1 - 0.35 * smoothstep(0.9, 1, sp) * smoothstep(yA - 0.1, yA - 0.2, y);
            ao *= 1 - 0.18 * smoothstep(0.55, 0.95, Math.abs(Math.cos(phi))) * (Math.cos(phi) < 0 ? 1 : 0);
            return ao;
        }, uv, jTile), torso), jacketMat, 'jacket');
    }

    yield 'jacket';
    if (lapels) {
        // ---- Lapels: Coons patch between roll line, gorge/notch edge and outer edge.
        for (const side of [-1, 1]) {
            const rows = 100, cols = 40;
            const yClip = yBottom + 0.03;
            const lapelAt = (u, v, p) => {
                const uu = u * clamp((G0.y - yClip) / (G0.y - B.y), 0, 1);
                const I = lapelInner(uu), O = lapelOuter(uu), T = lapelTop(v);
                const x = (1 - v) * I.x + v * O.x + (1 - uu) * T.x + uu * B.x
                    - ((1 - uu) * (1 - v) * G0.x + (1 - uu) * v * P.x + uu * B.x);
                const y = (1 - v) * I.y + v * O.y + (1 - uu) * T.y + uu * B.y
                    - ((1 - uu) * (1 - v) * G0.y + (1 - uu) * v * P.y + uu * B.y);
                const xx = x - 0.0025 * (1 - v) ;
                const phi = side * torso.phiForX(y, Math.max(0.0005, xx), JACKET_OFFSET);
                const topFade = 1 - smoothstep(-0.2, -0.38, y);
                let extra = 0.0034;
                extra += 0.0042 * asym.roll[side > 0 ? 1 : 0] * (1 - smoothstep(0, 0.32, v)) * (0.45 + 0.55 * topFade);
                if (v < 0.05) extra -= 0.007 * Math.pow(1 - v / 0.05, 2);
                extra += 0.0012 * Math.sin(Math.PI * v);
                // Soft ripples along the roll (cloth, not a moulded plate).
                extra += 0.0004 * Math.sin(uu * 36 + side * 1.3 + asym.roll[side > 0 ? 1 : 0] * 3) * (1 - smoothstep(0.1, 0.6, v)) * topFade;
                jacketPoint(y, phi, extra, p);
                let ao = 1 - 0.45 * Math.pow(1 - smoothstep(0, 0.06, v), 2);
                ao *= 1 - 0.22 * Math.exp(-uu * (G0.y - B.y) / 0.003);
                // Buttonhole on the wearer's left lapel.
                if (side > 0) {
                    const bx = lapelOuterX(-0.232) - 0.024 * kx, by = -0.232;
                    const along = (x - bx) * 0.94 + (y - by) * 0.34;
                    const across = -(x - bx) * 0.34 + (y - by) * 0.94;
                    if (Math.abs(along) < 0.011) ao *= 1 - 0.45 * gauss(across, 0.0011);
                }
                return ao;
            };
            add(fixWinding(gridGeometry(rows, cols, lapelAt, uv, jTile), torso), jacketMat, 'lapel');
            // Edge thickness: outer edge and gorge/notch edge.
            const edge = [];
            for (let i = 0; i <= rows; i++) { const q = new THREE.Vector3(); lapelAt(i / rows, 1, q); edge.push(q); }
            add(edgeStrip(edge, torso, 0.0045, 0.85, 0.35), jacketMat, 'lapel-edge');
            const topEdge = [];
            for (let j = Math.floor(cols * 0.5); j <= cols; j++) { const q = new THREE.Vector3(); lapelAt(0, j / cols, q); topEdge.push(q); }
            add(edgeStrip(topEdge, torso, 0.0042, 0.8, 0.35), jacketMat, 'lapel-top');
        }

        // ---- Top collar: fold line hugging the shirt collar, fall onto the shoulders.
        // Its front edge runs along the gorge seam G0 -> C (shared with the lapel).
        for (const side of [-1, 1]) {
            const rows = 30, cols = 140;
            const collarAt = (t, v, p) => {
                const tt = t * 1.3 - 0.3;           // < 0: inner stand, > 0: visible fall
                const phiF = lerp(phiF0, Math.PI, v);
                const phiO = lerp(phiC, Math.PI, v);
                const yF = collarFoldY(v);
                const yO = collarOuterY(v);
                let y, phi, r;
                if (tt < 0) {
                    const k = -tt / 0.3;
                    y = yF - k * 0.022;
                    phi = side * phiF;
                    r = bandR(y, phi, 0.0056 + 0.0015 * (1 - k));
                } else {
                    y = lerp(yF, yO, tt);
                    phi = lerp(phiF, phiO, tt);
                    // Near the gorge follow the seam line exactly (front projection).
                    const wFront = 1 - smoothstep(0, 0.16, v);
                    if (wFront > 0) {
                        const fx = lerp(G0.x, C.x, tt) + 0.0008, fy = lerp(G0.y, C.y, tt) - 0.0016 * Math.sin(Math.PI * Math.min(1, tt * 1.4));
                        const yy = lerp(y, fy, wFront);
                        const pf = torso.phiForX(yy, fx, JACKET_OFFSET);
                        y = yy;
                        phi = lerp(phi, pf, wFront);
                    }
                    phi *= side;
                    const off = jacketOffset(y, phi) + 0.0038 + 0.0035 * Math.sin(Math.PI * Math.min(1, tt * 1.15));
                    r = Math.max(torso.radius(y, phi) + off + 0.0012 * (1 - smoothstep(0, 0.16, v)), bandR(y, phi, 0.0068 + 0.002 * (1 - tt)));
                    // Away from the gorge the fold hugs the shirt collar and the
                    // fall then lies down onto the shoulders; a fold standing off
                    // the neck shows as dark wings beside it from the front.
                    const wHug = smoothstep(0.08, 0.25, v) * (1 - smoothstep(0.05, 0.6, tt));
                    if (wHug > 0) {
                        const hug = Math.max(bandR(y, phi, 0.0062), torso.radius(y, phi) + 0.0085);
                        r = lerp(r, Math.min(r, hug), wHug);
                    }
                }
                const sec = torso.section(y);
                const czz = y > -0.13 ? lerp(neck.cz, sec.cz, smoothstep(-0.11, -0.13, y)) : sec.cz;
                p.set(cx + Math.sin(phi) * r, y, czz + Math.cos(phi) * r);
                return tt < 0 ? 0.45 : (0.84 + 0.16 * Math.sin(Math.PI * Math.min(1, tt * 1.2)));
            };
            add(fixWinding(gridGeometry(rows, cols, collarAt, uv, jTile), torso), jacketMat, 'jacket-collar');
            const outer = [];
            for (let j = 0; j <= cols; j++) { const q = new THREE.Vector3(); collarAt(1, j / cols, q); outer.push(q); }
            add(edgeStrip(outer, torso, 0.0042, 0.85, 0.35), jacketMat, 'collar-edge');
            const front = [];
            for (let i = Math.ceil(rows * 0.3 + nT * rows * 0.7); i <= rows; i++) { const q = new THREE.Vector3(); collarAt(i / rows, 0, q); front.push(q); }
            add(edgeStrip(front, torso, 0.0042, 0.85, 0.35), jacketMat, 'collar-front');
        }
    } else {
        // Collarless blazer: bound front edge with visible thickness.
        for (const side of [-1, 1]) {
            const pts = [];
            for (let i = 0; i <= 60; i++) {
                const y = lerp(-0.1475, Math.max(breakY, yBottom + 0.03), i / 60);
                const phi = side * torso.phiForX(y, rollX(y), JACKET_OFFSET);
                pts.push(jacketPoint(y, phi, 0.001, new THREE.Vector3()));
            }
            add(edgeStrip(pts, torso, 0.0055, 0.85, 0.35), jacketMat, 'jacket-edge');
        }
        // Back neckline band.
        add(fixWinding(gridGeometry(3, 64, (u, v, p) => {
            const edge = torso.phiForX(-0.146, rollX(-0.146), JACKET_OFFSET);
            const phi = edge + v * (Math.PI * 2 - 2 * edge);
            const y = collarlessTop(phi) + 0.0015 - u * 0.01;
            jacketPoint(y, phi, 0.001 + 0.0015 * Math.sin(u * Math.PI), p);
            return 0.85;
        }, uv, jTile), torso), jacketMat, 'jacket-neckline');
    }

    yield 'lapels';
    // ---- Breast welt pocket (wearer's left), optional pocket square.
    {
        const py = -0.33 + (female ? 0.03 : 0);
        const px0 = Wd.x * 0.98 + 0.01, px1 = px0 + 0.1 * kx;
        if (py > yBottom + 0.05) {
            add(fixWinding(gridGeometry(3, 24, (u, v, p) => {
                const x = lerp(px0, px1, v);
                const y = py + (x - px0) * 0.08 - u * 0.022;
                const phi = torso.phiForX(y, x, JACKET_OFFSET);
                jacketPoint(y, phi, 0.0016 * Math.sin(u * Math.PI) + 0.0012, p);
                return 0.9 - 0.25 * Math.max(gauss(u, 0.15), gauss(1 - u, 0.15));
            }, uv, jTile), torso), jacketMat, 'welt');
            if (!female && cl.pocketSquare) {
                const sqMat = ownMaterial(fabricMaterial([0.86, 0.86, 0.84], 'cotton', { roughness: 0.55, sheen: 0.3, normalScale: 0.3 }));
                add(fixWinding(gridGeometry(4, 14, (u, v, p) => {
                    const x = lerp(px0 + 0.03 * kx, px1 - 0.03 * kx, v);
                    const y = py + (x - px0) * 0.08 + u * 0.012 * (1 - 0.6 * Math.abs(v - 0.5) * 2);
                    const phi = torso.phiForX(y, x, JACKET_OFFSET);
                    jacketPoint(y, phi, 0.0028, p);
                    return 0.75 + 0.25 * u;
                }, uv, 0.012), torso), sqMat, 'pocket-square');
            }
        }
    }

    // ---- Lapel pin (party disc or national tricolour) at the buttonhole.
    if (cl.pin && lapels) {
        const y = -0.232;
        const x = lapelOuterX(y) - 0.024 * kx;
        const phi = torso.phiForX(y, x, JACKET_OFFSET);
        const pos = jacketPoint(y, phi, 0.0105, new THREE.Vector3());
        const pin = new THREE.Group();
        if (cl.pinStyle === 'flag') {
            const cols = [[0.85, 0.6, 0.02], [0.0, 0.3, 0.12], [0.55, 0.03, 0.04]];
            cols.forEach((c, i) => {
                const m = ownMaterial(new THREE.MeshPhysicalMaterial({ color: new THREE.Color(...c), roughness: 0.25, clearcoat: 1, clearcoatRoughness: 0.1 }));
                const g = new THREE.BoxGeometry(0.012, 0.0028, 0.0012);
                disposables.push(g);
                const b = new THREE.Mesh(g, m);
                b.position.set(0, 0.0028 - i * 0.0028, 0);
                b.castShadow = true;
                pin.add(b);
            });
            const frameG = new THREE.BoxGeometry(0.0134, 0.0098, 0.0008);
            const frameM = ownMaterial(new THREE.MeshPhysicalMaterial({ color: 0xd8b26a, metalness: 1, roughness: 0.3 }));
            disposables.push(frameG);
            const fm = new THREE.Mesh(frameG, frameM);
            fm.position.z = -0.0005;
            pin.add(fm);
        } else {
            const pinMat = ownMaterial(new THREE.MeshPhysicalMaterial({ color: new THREE.Color(...cl.accent), metalness: 0.2, roughness: 0.3, clearcoat: 1 }));
            const rimMat = ownMaterial(new THREE.MeshPhysicalMaterial({ color: 0xcfb06a, metalness: 1, roughness: 0.28 }));
            const g = new THREE.CylinderGeometry(0.0042, 0.0042, 0.0014, 24);
            const rg = new THREE.TorusGeometry(0.0043, 0.0006, 6, 24);
            disposables.push(g, rg);
            const disc = new THREE.Mesh(g, pinMat);
            disc.rotation.x = Math.PI / 2;
            disc.castShadow = true;
            const rim = new THREE.Mesh(rg, rimMat);
            pin.add(disc, rim);
        }
        pin.position.copy(pos);
        pin.rotation.y = phi * 0.8;
        pin.rotation.z = -0.15;
        group.add(pin);
    }

    // ---- Necklace (pearls / gold chain) on open or crew necklines.
    if (cl.necklace && (top === 'crew' || top === 'blouse' || openShirt)) {
        const pearl = rng() > 0.5;
        const beadMat = ownMaterial(pearl
            ? new THREE.MeshPhysicalMaterial({ color: 0xe9e2d4, roughness: 0.16, clearcoat: 1, clearcoatRoughness: 0.05, iridescence: 0.35, sheen: 0.4, sheenColor: new THREE.Color(1, 0.95, 0.9) })
            : new THREE.MeshPhysicalMaterial({ color: 0xd8b26a, metalness: 1, roughness: 0.22 }));
        const count = pearl ? 74 : 160;
        const radius = pearl ? 0.0031 : 0.0011;
        const beads = new THREE.InstancedMesh(new THREE.SphereGeometry(radius, pearl ? 14 : 6, pearl ? 10 : 4), beadMat, count);
        const m = new THREE.Matrix4();
        const q = new THREE.Vector3();
        const sag = top === 'crew' ? 0.012 : 0.036;
        for (let i = 0; i < count; i++) {
            const phi = (i / count) * Math.PI * 2 - Math.PI;
            const front = Math.pow(Math.max(0, Math.cos(phi / 2)), 6);
            const y = (top === 'crew' ? crewTop(phi) - 0.006 : -0.118 - 0.012 * hb(phi) * 0) - sag * front - (top === 'crew' ? 0 : 0.006);
            const r = torso.radius(y, phi) + radius + (top === 'crew' ? 0.0035 : -0.0008);
            const s = torso.section(y);
            q.set(cx + Math.sin(phi) * r, y, (y > -0.13 ? neck.cz : s.cz) + Math.cos(phi) * r);
            m.makeTranslation(q.x, q.y, q.z);
            beads.setMatrixAt(i, m);
        }
        beads.castShadow = true;
        group.add(beads);
        disposables.push(beads.geometry);
    }

    yield 'trims';
    // ---- Contact shadow of the collar/neckline on the neck (multiply blend).
    {
        const aoMat = ownMaterial(new THREE.MeshBasicMaterial({
            vertexColors: true,
            transparent: true,
            depthWrite: false,
            blending: THREE.CustomBlending,
            blendEquation: THREE.AddEquation,
            blendSrc: THREE.DstColorFactor,
            blendDst: THREE.ZeroFactor,
            polygonOffset: true,
            polygonOffsetFactor: -2,
            polygonOffsetUnits: -2
        }));
        patchHeadMaterial(aoMat, deformUniforms, { cacheKey: 'neck-ao' });
        const edgeY = phi => {
            if (top === 'shirt') return bandTop(phi);
            if (top === 'crew') return crewTop(phi);
            return lapels ? collarFoldY(phiToV(Math.abs(phi), phiF0)) : collarlessTop(phi);
        };
        const height = 0.024;
        const g = gridGeometry(12, 96, (u, v, p) => {
            const phi = (v - 0.5) * Math.PI * 2;
            const y = edgeY(phi) - 0.002 + u * height;
            const r = Math.max(torso.meshRadius(y, phi), torso.neckRadius(y, phi) * 0.98) + 0.0007;
            p.set(cx + Math.sin(phi) * r, y, neck.cz + Math.cos(phi) * r);
            // Contact shadow: a dark, narrow core where cloth touches skin and
            // a wide soft falloff (light blocked by the collar).
            const k = 0.55 * Math.pow(1 - u, 5) + 0.45 * Math.pow(1 - u, 1.6);
            // Stronger at the sides and back where the collar hugs the neck;
            // an open collar only touches behind and at the sides.
            let strength = (top === 'shirt' ? 0.6 : 0.45) * (0.7 + 0.3 * hb(phi));
            if (openShirt) strength *= smoothstep(0.5, 1.4, Math.abs(phi));
            return 1 - strength * k;
        }, () => [0, 0]);
        const ring = add(g, aoMat, 'neck-contact', { cast: false, renderOrder: 3 });
        ring.frustumCulled = false;
        if (top === 'blouse') ring.visible = false;
    }

    group.traverse(o => { if (o.isMesh) o.frustumCulled = false; });

    // Subtle breathing and shoulders following the head.
    const breathPhase = rng() * Math.PI * 2;
    const breathRate = 2 * Math.PI / (3.8 + rng() * 1.4);
    return {
        group,
        torso,
        update(frame, time) {
            const head = (frame && frame.head) || {};
            const breath = Math.sin(time * breathRate + breathPhase);
            group.position.set((+head.x || 0) * 0.25, (+head.y || 0) * 0.3 + breath * 0.0008, (+head.z || 0) * 0.2);
            group.rotation.set(0, (+head.yaw || 0) * 0.07, (+head.roll || 0) * 0.05);
            group.scale.set(1 + breath * 0.0012, 1, 1 + breath * 0.002);
        },
        dispose() {
            for (const d of disposables) d.dispose();
        }
    };
}

function pickPattern(rng, entries) {
    const total = entries.reduce((s, e) => s + e[1], 0);
    let r = rng() * total;
    for (const [value, weight] of entries) {
        r -= weight;
        if (r <= 0) return value;
    }
    return entries[0][0];
}

// ----------------------------------------------------------------- glasses

function lensOutline(style, w, h) {
    const pts = [];
    const n = 64;
    for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        const c = Math.cos(a), s = Math.sin(a);
        let x, y;
        if (style === 'round') {
            x = c * w * 0.5; y = s * h * 0.5;
        } else {
            // Soft rectangle (superellipse), deeper on the outer-bottom, flatter top.
            const e = style === 'rimless' ? 3.2 : style === 'browline' ? 3.6 : 4;
            x = Math.sign(c) * Math.pow(Math.abs(c), 2 / e) * w * 0.5;
            y = Math.sign(s) * Math.pow(Math.abs(s), 2 / e) * h * 0.5;
            if (y < 0) y *= 1 + 0.1 * Math.max(0, x / (w * 0.5)) - 0.06 * Math.max(0, -x / (w * 0.5));
            if (y > 0) y *= 1 - 0.06 * Math.max(0, -x / (w * 0.5));
        }
        pts.push(new THREE.Vector2(x, y));
    }
    return pts;
}

/** Half-width of the skin around the arm path (z from front to the ear). */
function measureTemples(baked, skinEnd, yArm) {
    const zs = [];
    for (let z = 0.075; z >= -0.03; z -= 0.005) {
        let m = 0;
        for (let i = 0; i < skinEnd; i++) {
            const y = baked[i * 3 + 1], zz = baked[i * 3 + 2];
            if (Math.abs(y - yArm) < 0.005 && Math.abs(zz - z) < 0.004) m = Math.max(m, Math.abs(baked[i * 3]));
        }
        zs.push([z, m]);
    }
    return zs;
}

function noseSide(baked, skinEnd, y, x) {
    let best = -Infinity;
    for (let i = 0; i < skinEnd; i++) {
        if (Math.abs(baked[i * 3 + 1] - y) < 0.003 && Math.abs(Math.abs(baked[i * 3]) - x) < 0.0025) best = Math.max(best, baked[i * 3 + 2]);
    }
    return best;
}

export function buildGlasses(persona, head, deformUniforms) {
    const gl = persona.glasses;
    if (!gl) return null;
    const group = new THREE.Group();
    group.name = 'glasses';
    const disposables = [];
    const rng = mulberry32(persona.seed ^ 0x6a55);
    const brown = gl.frame[0] > gl.frame[2] * 1.4 && gl.frame[0] > 0.02;
    const tortoise = !gl.metal && brown && gl.style !== 'rimless';
    const frameMat = new THREE.MeshPhysicalMaterial({
        color: tortoise ? 0xffffff : new THREE.Color(...gl.frame),
        metalness: gl.metal ? 1 : 0,
        roughness: gl.metal ? 0.22 : 0.14,
        clearcoat: gl.metal ? 0 : 1,
        clearcoatRoughness: 0.06,
        envMapIntensity: gl.metal ? 1.4 : 1.0,
        transmission: 0
    });
    if (gl.metal) {
        // Metal frames read as gunmetal / silver / gold, never pure black wire.
        const tone = gl.frame[0] + gl.frame[1] + gl.frame[2];
        if (tone < 0.05) frameMat.color.setRGB(0.18, 0.18, 0.19);
        else if (brown) frameMat.color.setRGB(0.75, 0.56, 0.3);
        else frameMat.color.setRGB(0.55, 0.56, 0.58);
    }
    if (tortoise) frameMat.map = tortoiseTexture();
    patchHeadMaterial(frameMat, deformUniforms, { cacheKey: 'glasses-frame' });
    const lensMat = new THREE.MeshPhysicalMaterial({
        color: new THREE.Color(0.94, 0.96, 0.95),
        metalness: 0,
        roughness: 0.04,
        transparent: true,
        opacity: 0.045,
        envMapIntensity: 1.3,
        specularIntensity: 1,
        clearcoat: 1,
        clearcoatRoughness: 0.02,
        iridescence: 0.35,
        iridescenceIOR: 1.8,
        iridescenceThicknessMinimum: 250,
        iridescenceThicknessMaximum: 420,
        depthWrite: false,
        side: THREE.DoubleSide
    });
    patchHeadMaterial(lensMat, deformUniforms, { cacheKey: 'glasses-lens' });
    const edgeMat = new THREE.MeshPhysicalMaterial({
        color: 0xdfe6e8, roughness: 0.12, transparent: true, opacity: 0.22, envMapIntensity: 1.4, depthWrite: false
    });
    patchHeadMaterial(edgeMat, deformUniforms, { cacheKey: 'glasses-edge' });
    const padMat = new THREE.MeshPhysicalMaterial({ color: 0xd8cfc2, roughness: 0.25, transparent: true, opacity: 0.32, clearcoat: 1, depthWrite: false });
    patchHeadMaterial(padMat, deformUniforms, { cacheKey: 'glasses-pad' });
    disposables.push(frameMat, lensMat, edgeMat, padMat);
    const addMesh = (geom, mat, cast = true) => {
        const mesh = new THREE.Mesh(geom, mat);
        mesh.castShadow = cast;
        group.add(mesh);
        disposables.push(geom);
        return mesh;
    };

    const eyeY = (head.eyeCentres[0].y + head.eyeCentres[1].y) / 2;
    const eyeX = (Math.abs(head.eyeCentres[0].x) + Math.abs(head.eyeCentres[1].x)) / 2;
    const yArm = eyeY + 0.007;
    const temples = head.baked ? measureTemples(head.baked, head.skinEnd, yArm) : null;
    const templeAt = z => {
        if (!temples) return head.templeHalfWidth;
        let best = temples[0];
        for (const t of temples) if (Math.abs(t[0] - z) < Math.abs(best[0] - z)) best = t;
        return best[1] || head.templeHalfWidth;
    };
    const frontZ = head.corneaFrontZ + 0.012;
    // Frame front spans the head at the temples (no arms flaring outwards).
    const headHalf = Math.max(templeAt(frontZ - 0.015), templeAt(frontZ - 0.025)) || head.templeHalfWidth;
    const endX = Math.min(headHalf + 0.0035, 0.074);
    const bridge = 0.0085 + rng() * 0.002;
    let w = (endX - 0.004 - bridge) ;                        // lens width
    w = clamp(w, 0.044, 0.056) * (gl.style === 'round' ? 0.9 : 1);
    const h = (gl.style === 'round' ? w * 0.86 : gl.style === 'half' ? 0.029 : 0.034 + rng() * 0.004);
    const lensCx = bridge + w / 2;
    const acetate = !gl.metal && gl.style !== 'rimless';
    const rimR = acetate ? 0.0019 : gl.style === 'browline' ? 0.0026 : 0.00075;
    const outline = lensOutline(gl.style, w, h);
    const centreY = eyeY - 0.0025;

    const lensPoint = (x, y, sgn, out = new THREE.Vector3()) => {
        // Face-form wrap (~6 deg), pantoscopic tilt (~8 deg), base curve.
        const X = sgn * (lensCx + x);
        const z = frontZ - Math.pow(x / w, 2) * 0.004 - (x) * 0.1 - (y) * 0.14 - y * y * 0.4;
        return out.set(X, centreY + y, z);
    };

    for (const sgn of [1, -1]) {
        const curve = outline.map(p => lensPoint(p.x, p.y, sgn));
        if (gl.style !== 'rimless') {
            let pts = curve;
            const partial = gl.style === 'half' || gl.style === 'browline';
            if (partial) pts = curve.filter((_p, i) => i <= outline.length / 2);
            const path = new THREE.CatmullRomCurve3(pts, !partial, 'centripetal');
            const geom = new THREE.TubeGeometry(path, 128, rimR, acetate ? 10 : 6, !partial);
            addMesh(geom, frameMat);
            if (gl.style === 'browline' || gl.style === 'half') {
                const lower = new THREE.CatmullRomCurve3(curve.slice(outline.length / 2 - 1).concat([curve[0]]), false);
                addMesh(new THREE.TubeGeometry(lower, 64, gl.style === 'browline' ? 0.0005 : 0.00035, 5, false), gl.style === 'browline' ? new THREE.MeshPhysicalMaterial({ color: 0x8a8c90, metalness: 1, roughness: 0.25 }) : edgeMat, false);
            }
        } else {
            addMesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(curve, true), 128, 0.0005, 5, true), edgeMat, false);
        }
        // Lens.
        const shape = new THREE.Shape(outline.map(p => new THREE.Vector2(p.x, p.y)));
        const lg = new THREE.ShapeGeometry(shape, 16);
        const lp = lg.attributes.position;
        const tmp = new THREE.Vector3();
        for (let i = 0; i < lp.count; i++) {
            lensPoint(lp.getX(i), lp.getY(i), sgn, tmp);
            lp.setXYZ(i, tmp.x, tmp.y, tmp.z);
        }
        lg.computeVertexNormals();
        const lens = addMesh(lg, lensMat, false);
        lens.renderOrder = 4;
        // Endpiece + hinge: from the outer rim straight back to the temple line.
        const outerPt = lensPoint(w * 0.5, h * 0.22, sgn);
        const hinge = new THREE.Vector3(sgn * endX, outerPt.y, frontZ - 0.008);
        const endPath = new THREE.CatmullRomCurve3([outerPt, new THREE.Vector3(sgn * (endX - 0.001), outerPt.y, frontZ - 0.002), hinge]);
        addMesh(new THREE.TubeGeometry(endPath, 12, acetate ? 0.0021 : 0.0011, 6, false), frameMat);
        // Temple arm hugging the head back to the ear, then bending down behind it.
        const armPts = [hinge];
        for (let z = frontZ - 0.018; z > -0.004; z -= 0.008) {
            const x = Math.min(templeAt(z) + 0.0028, Math.abs(hinge.x) + 0.002);
            armPts.push(new THREE.Vector3(sgn * x, lerp(hinge.y, head.earTopY + 0.002, (frontZ - 0.018 - z) / (frontZ - 0.012)), z));
        }
        const last = armPts[armPts.length - 1];
        armPts.push(new THREE.Vector3(last.x * 0.97, head.earTopY - 0.012, last.z - 0.012));
        armPts.push(new THREE.Vector3(last.x * 0.93, head.earTopY - 0.03, last.z - 0.016));
        const armPath = new THREE.CatmullRomCurve3(armPts, false, 'centripetal');
        const armG = new THREE.TubeGeometry(armPath, 64, acetate ? 0.0017 : 0.0008, 6, false);
        if (acetate) {
            // Acetate temples are taller than thick.
            const ps = armG.attributes.position;
            const c = new THREE.Vector3();
            for (let i = 0; i < ps.count; i++) {
                const t = Math.floor(i / 7) / 64;
                armPath.getPointAt(Math.min(1, t), c);
                ps.setX(i, c.x + (ps.getX(i) - c.x) * 0.55);
                ps.setY(i, c.y + (ps.getY(i) - c.y) * 1.5);
            }
            armG.computeVertexNormals();
        }
        addMesh(armG, frameMat);
        // Nose pads on metal / rimless frames.
        if (!acetate) {
            const py = centreY - h * 0.18;
            const px = bridge * 0.85;
            const nz = head.baked ? noseSide(head.baked, head.skinEnd, py, px + 0.0015) : frontZ - 0.01;
            const padZ = Number.isFinite(nz) ? nz + 0.0018 : frontZ - 0.01;
            const pad = addMesh(new THREE.SphereGeometry(0.0034, 12, 8), padMat, false);
            pad.scale.set(0.35, 1, 0.75);
            pad.position.set(sgn * (px + 0.001), py, padZ);
            pad.rotation.y = -sgn * 0.6;
            const armP = new THREE.CatmullRomCurve3([
                lensPoint(-w * 0.5 + 0.002, -h * 0.05, sgn),
                new THREE.Vector3(sgn * (px + 0.002), py + 0.004, (frontZ + padZ) / 2),
                new THREE.Vector3(sgn * (px + 0.0016), py + 0.001, padZ + 0.001)
            ]);
            addMesh(new THREE.TubeGeometry(armP, 10, 0.0004, 4, false), frameMat, false);
        }
    }
    // Bridge.
    const bl = lensPoint(-w * 0.5, h * 0.2, 1);
    const br = lensPoint(-w * 0.5, h * 0.2, -1);
    const bridgePts = [bl, new THREE.Vector3(0, centreY + h * (acetate ? 0.18 : 0.28), frontZ + 0.003), br];
    addMesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(bridgePts), 24, acetate ? 0.0022 : 0.0008, 6, false), frameMat);
    if (gl.metal && gl.style !== 'rimless' && rng() > 0.5) {
        // Double (aviator-style) top bar.
        const tl = lensPoint(-w * 0.3, h * 0.5 + 0.001, 1), tr = lensPoint(-w * 0.3, h * 0.5 + 0.001, -1);
        addMesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3([tl, new THREE.Vector3(0, tl.y + 0.0015, frontZ + 0.002), tr]), 16, 0.0006, 5, false), frameMat);
    }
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
