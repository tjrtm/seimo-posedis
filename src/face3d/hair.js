// Procedural strand grooms: scalp hair, eyebrows and facial hair.
//
// Strands are grown per speaker from the identity-baked head surface:
//  * roots are scattered over regions defined by the same hairline / brow /
//    beard fields used to paint the skin (so painted scalp and strands match);
//  * a few hundred guide strands are simulated (comb direction field, lift,
//    gravity, curl, collision against a fitted skull ellipsoid and the torso);
//  * thousands of child strands follow their nearest guide with clumping,
//    which gives the lock structure that makes hair read as hair;
//  * strands render as camera-facing ribbons with a dual-lobe Kajiya-Kay /
//    Marschner-style shading model, transmission for back light, root-to-tip
//    occlusion and alpha-to-coverage edges; they cast and receive shadows.
// Brow and beard strands inherit the expression morph targets of the skin
// triangle they are rooted in, so they move with the face.
import * as THREE from 'three';
import { mulberry32 } from './persona.js';
import { patchHeadMaterial } from './shader_lib.js';

const CM = 0.01;

function smoothstep(a, b, x) {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
}

function interp(x, xs, ys) {
    if (x <= xs[0]) return ys[0];
    for (let i = 1; i < xs.length; i++) {
        if (x <= xs[i]) {
            const t = (x - xs[i - 1]) / (xs[i] - xs[i - 1]);
            return ys[i - 1] + (ys[i] - ys[i - 1]) * t;
        }
    }
    return ys[ys.length - 1];
}

const HAIRLINE_T = [0.0, 0.30, 0.52, 0.70, 0.86, 0.98, 1.06, 1.16, 1.30, 1.60, 1.95, 2.20, 2.50, Math.PI];
const HAIRLINE_Y = [11.6, 11.3, 10.2, 9.2, 7.6, 5.4, 3.6, 3.4, 6.4, 7.3, 6.6, 1.0, -4.4, -6.6];

/** Scalp field (0..1, 0.5 = nominal hairline) at a generic-head point in cm. */
export function scalpField(x, y, z) {
    const theta = Math.atan2(x, z - 2.0);
    const hairline = interp(Math.abs(theta), HAIRLINE_T, HAIRLINE_Y);
    return Math.min(1, Math.max(0, 0.5 + (y - hairline) / 3.0));
}

/** Beard field matching tools/face_assets/build_skin_textures.py (cm). */
export function beardField(x, y, z) {
    const ax = Math.abs(x);
    const cheekLine = interp(ax, [0.0, 1.8, 3.2, 4.6, 5.8, 6.6, 7.4], [-1.25, -1.0, -0.6, -0.1, 0.6, 2.6, 3.6]);
    let upper = smoothstep(0.0, 0.9, cheekLine - y);
    const sideburn = smoothstep(5.6, 6.3, ax) * smoothstep(5.6, 3.8, z) * smoothstep(4.8, 3.0, y);
    upper = Math.max(upper, sideburn);
    const lower = smoothstep(-13.5, -11.0, y);
    const behind = smoothstep(1.0, 3.0, z + 0.6 * (y + 6.0));
    const underNose = smoothstep(11.5, 10.4, z) * (ax < 2.2 ? 1 : 0) * (y > -1.4 ? 1 : 0);
    let v = upper * lower * behind * (1 - underNose);
    v *= 1 - smoothstep(6.9, 7.6, ax) * smoothstep(3.2, 1.2, z);
    return v;
}

// ---------------------------------------------------------------- material

export function createHairUniforms() {
    return {
        uHairColor: { value: new THREE.Color(0.05, 0.035, 0.025) },
        uHairGrey: { value: new THREE.Color(0.55, 0.53, 0.5) },
        uGreyAmount: { value: 0 },
        uHairWidth: { value: 0.0005 },
        uSpecShift: { value: 0.08 },
        uSpecPower: { value: 140 },
        uSpecStrength: { value: 0.3 },
        uTransmission: { value: 0.6 },
        uOpacityScale: { value: 1 }
    };
}

const HAIR_VERTEX_PARS = /* glsl */`
attribute vec3 aTangent;
attribute vec4 aHair;           // side (-1..1), t (root 0..tip 1), random, width scale
uniform float uHairWidth;
varying vec3 vHairT;
varying vec4 vHairData;
`;

const HAIR_VERTEX_BEGIN = /* glsl */`
vec3 transformed = vec3( position );
{
    // Expand the strand into a camera (or light) facing ribbon in object space.
    mat3 mv = mat3( modelViewMatrix );
    vec4 mvp = modelViewMatrix * vec4( position, 1.0 );
    vec3 tv = normalize( mv * aTangent );
    vec3 viewDirV = normalize( mvp.xyz );
    vec3 sideV = cross( tv, viewDirV );
    float sl = length( sideV );
    sideV = sl > 1e-4 ? sideV / sl : vec3( 1.0, 0.0, 0.0 );
    vec3 sideO = transpose( mv ) * sideV;
    float taper = mix( 1.0, 0.22, aHair.y * aHair.y );
    transformed += sideO * aHair.x * uHairWidth * aHair.w * taper;
    vHairData = aHair;
    vHairT = normalize( normalMatrix * seimasDeformNormal( aTangent, position ) );
}
`;

const HAIR_NORMAL = /* glsl */`
vec3 objectNormal = vec3( normal );
`;

const HAIR_FRAGMENT_PARS = /* glsl */`
uniform vec3 uHairColor;
uniform vec3 uHairGrey;
uniform float uGreyAmount;
uniform float uSpecShift;
uniform float uSpecPower;
uniform float uSpecStrength;
uniform float uTransmission;
uniform float uOpacityScale;
varying vec3 vHairT;
varying vec4 vHairData;
vec3 hairBase;
float hairOcclusion;
`;

const HAIR_DIRECT = /* glsl */`
#include <lights_physical_pars_fragment>
void RE_Direct_Hair( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial material, inout ReflectedLight reflectedLight ) {
    vec3 T = normalize( vHairT );
    vec3 L = directLight.direction;
    vec3 V = geometryViewDir;
    vec3 H = normalize( L + V );
    float rnd = vHairData.z;
    // Diffuse: Kajiya-Kay with a soft wrap through the hair volume.
    float TL = dot( T, L );
    float sinTL = sqrt( max( 0.0, 1.0 - TL * TL ) );
    float wrapNL = saturate( dot( geometryNormal, L ) * 0.6 + 0.4 );
    vec3 diffuse = material.diffuseColor * sinTL * wrapNL * 0.85;
    // Primary reflection (R): shifted towards the root, white-ish.
    vec3 T1 = normalize( T + geometryNormal * ( uSpecShift + (rnd - 0.5) * 0.08 ) );
    vec3 T2 = normalize( T - geometryNormal * ( uSpecShift * 1.6 + (rnd - 0.5) * 0.1 ) );
    float th1 = dot( T1, H );
    float th2 = dot( T2, H );
    float spec1 = pow( max( 0.0, sqrt( max( 0.0, 1.0 - th1 * th1 ) ) ), uSpecPower );
    float spec2 = pow( max( 0.0, sqrt( max( 0.0, 1.0 - th2 * th2 ) ) ), uSpecPower * 0.35 );
    float sparkle = 0.75 + 0.5 * fract( rnd * 91.7 );
    float facing = saturate( dot( geometryNormal, L ) + 0.35 );
    vec3 spec = vec3( spec1 ) * 0.8 + material.diffuseColor * 1.8 * spec2 * sparkle;
    // Transmission (TT): back light glowing through the fibres.
    float back = pow( saturate( dot( -L, V ) ), 6.0 );
    vec3 tt = material.diffuseColor * 3.0 * back * uTransmission * ( 0.4 + 0.6 * vHairData.y );
    reflectedLight.directDiffuse += directLight.color * ( diffuse + tt ) * hairOcclusion;
    reflectedLight.directSpecular += directLight.color * spec * uSpecStrength * facing * hairOcclusion;
}
#undef RE_Direct
#define RE_Direct RE_Direct_Hair
`;

const HAIR_ALBEDO = /* glsl */`
{
    float rnd = vHairData.z;
    float t = vHairData.y;
    // Per-strand melanin variation, grey strands, lighter sun-bleached tips.
    float variation = 0.88 + 0.24 * fract( rnd * 13.37 );
    vec3 c = uHairColor * variation;
    // Greying as a per-strand blend (binary white/dark strands read as stripes
    // at ribbon scale).
    float greyMix = clamp( uGreyAmount + ( fract( rnd * 7.13 ) - 0.5 ) * 0.45 * ( 1.0 - uGreyAmount * 0.5 ), 0.0, 1.0 );
    c = mix( c, uHairGrey * ( 0.9 + 0.2 * fract( rnd * 3.1 ) ), greyMix );
    c *= mix( 1.0, 1.18, t * t );
    hairBase = c;
    // Root-to-tip and inner-layer occlusion inside the hair volume.
    hairOcclusion = mix( 0.45, 1.0, smoothstep( 0.0, 0.55, t ) ) * mix( 0.72, 1.0, fract( rnd * 5.71 ) );
    diffuseColor.rgb = c;
    // Ribbon edge coverage + tip fade (resolved by alpha-to-coverage).
    float across = abs( vHairData.x );
    diffuseColor.a = ( 1.0 - smoothstep( 0.25, 1.0, across ) ) * ( 1.0 - smoothstep( 0.82, 1.0, t ) ) * uOpacityScale;
}
`;

const HAIR_AO = /* glsl */`
reflectedLight.indirectDiffuse *= hairOcclusion * 0.85;
reflectedLight.indirectSpecular *= hairOcclusion * 0.35;
`;

export function createHairMaterial(deformUniforms, hairUniforms, cacheKey = 'hair') {
    const material = new THREE.MeshPhysicalMaterial({
        color: 0xffffff,
        roughness: 0.55,
        metalness: 0,
        envMapIntensity: 0.5,
        side: THREE.DoubleSide,
        alphaToCoverage: true,
        alphaTest: 0.08
    });
    const extra = {
        cacheKey,
        uniforms: hairUniforms,
        vertexPars: HAIR_VERTEX_PARS,
        vertexBegin: HAIR_VERTEX_BEGIN,
        fragmentPars: HAIR_FRAGMENT_PARS,
        fragmentReplace: [
            ['#include <lights_physical_pars_fragment>', HAIR_DIRECT],
            ['#include <map_fragment>', HAIR_ALBEDO],
            ['#include <aomap_fragment>', HAIR_AO]
        ],
        onShader(shader) {
            shader.vertexShader = shader.vertexShader.replace('#include <beginnormal_vertex>', HAIR_NORMAL);
        }
    };
    patchHeadMaterial(material, deformUniforms, extra);
    const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
    patchHeadMaterial(depth, deformUniforms, {
        cacheKey: 'depth:' + cacheKey,
        uniforms: hairUniforms,
        vertexPars: HAIR_VERTEX_PARS,
        vertexBegin: HAIR_VERTEX_BEGIN
    });
    return { material, depth };
}

// ------------------------------------------------------------ head context

/**
 * Collects what groom generation needs from the baked head:
 * per-source-vertex positions/normals (baked, metres) and generic positions (cm)
 * for field evaluation, the skin triangles, and a fitted skull ellipsoid.
 */
export function buildHeadContext(asset, baked, bakedNormals) {
    const skinEnd = asset.meta.ranges.head_neck[1];
    const generic = asset.sourcePositions;
    const tris = [];
    const t = asset.sourceTriangles;
    for (let i = 0; i < t.length; i += 3) {
        if (t[i] < skinEnd && t[i + 1] < skinEnd && t[i + 2] < skinEnd) tris.push(t[i], t[i + 1], t[i + 2]);
    }
    // Skull ellipsoid from scalp vertices (generic field >= 0.35).
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let v = 0; v < skinEnd; v++) {
        const gx = generic[v * 3] / CM, gy = generic[v * 3 + 1] / CM, gz = generic[v * 3 + 2] / CM;
        if (scalpField(gx, gy, gz) < 0.35 || gy < 2) continue;
        const x = baked[v * 3], y = baked[v * 3 + 1], z = baked[v * 3 + 2];
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minY = Math.min(minY, y); maxY = Math.max(maxY, y);
        minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
    }
    const centre = new THREE.Vector3((minX + maxX) / 2, minY + (maxY - minY) * 0.12, (minZ + maxZ) / 2);
    const radii = new THREE.Vector3((maxX - minX) / 2, maxY - centre.y, (maxZ - minZ) / 2);
    return { asset, baked, bakedNormals, generic, skinEnd, triangles: new Uint32Array(tris), skull: { centre, radii } };
}

function pushOutOfSkull(p, skull, offset) {
    const c = skull.centre, r = skull.radii;
    const qx = (p.x - c.x) / (r.x + offset);
    const qy = (p.y - c.y) / (r.y + offset);
    const qz = (p.z - c.z) / (r.z + offset);
    const d = Math.sqrt(qx * qx + qy * qy + qz * qz);
    // Only the upper skull / behind the face acts as a collider.
    if (d < 1 && (p.y > c.y - r.y * 0.35 || p.z < c.z)) {
        p.x = c.x + qx / d * (r.x + offset);
        p.y = c.y + qy / d * (r.y + offset);
        p.z = c.z + qz / d * (r.z + offset);
    }
}

/**
 * Returns a point filter that pushes hair sideways out of the face region
 * (below the brows, in front of the temples). Fringes above the brows stay.
 */
export function createFaceGuard(headInfo) {
    const eyeY = (headInfo.eyeCentres[0].y + headInfo.eyeCentres[1].y) / 2;
    const half = headInfo.templeHalfWidth + 0.004;
    const top = eyeY + 0.022;
    const chin = eyeY - 0.125;
    return p => {
        if (p.y > top || p.y < chin - 0.01 || p.z < 0.03) return;
        // Face half-width narrows from the cheekbones to the chin.
        const k = smoothstep(eyeY - 0.045, chin, p.y);
        let w = half * (1 - 0.32 * k);
        // Blend in from the brow line so strands bend instead of kinking.
        w *= smoothstep(top, top - 0.012, p.y) * 0.25 + 0.75;
        if (Math.abs(p.x) < w) p.x = (p.x < 0 ? -1 : 1) * w;
    };
}

// --------------------------------------------------------------- sampling

/**
 * Scatters roots over skin triangles with a density function evaluated at
 * the generic (cm) centroid. Returns root records with barycentric anchors.
 */
function scatterRoots(ctx, rng, densityFn, targetCount) {
    const { triangles, baked, generic } = ctx;
    const triCount = triangles.length / 3;
    const weights = new Float32Array(triCount);
    let total = 0;
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
    for (let i = 0; i < triCount; i++) {
        const i0 = triangles[i * 3], i1 = triangles[i * 3 + 1], i2 = triangles[i * 3 + 2];
        const gx = (generic[i0 * 3] + generic[i1 * 3] + generic[i2 * 3]) / 3 / CM;
        const gy = (generic[i0 * 3 + 1] + generic[i1 * 3 + 1] + generic[i2 * 3 + 1]) / 3 / CM;
        const gz = (generic[i0 * 3 + 2] + generic[i1 * 3 + 2] + generic[i2 * 3 + 2]) / 3 / CM;
        const d = densityFn(gx, gy, gz);
        if (d <= 0) continue;
        a.fromArray(baked, i0 * 3); b.fromArray(baked, i1 * 3); c.fromArray(baked, i2 * 3);
        const area = b.clone().sub(a).cross(c.clone().sub(a)).length() * 0.5;
        weights[i] = area * d;
        total += weights[i];
    }
    if (total <= 0) return [];
    // Cumulative distribution for O(log n) sampling.
    const cdf = new Float32Array(triCount);
    let acc = 0;
    for (let i = 0; i < triCount; i++) {
        acc += weights[i];
        cdf[i] = acc;
    }
    const roots = [];
    for (let k = 0; k < targetCount; k++) {
        const r = rng() * acc;
        let lo = 0, hi = triCount - 1;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (cdf[mid] < r) lo = mid + 1; else hi = mid;
        }
        let u = rng(), v = rng();
        if (u + v > 1) { u = 1 - u; v = 1 - v; }
        const w = 1 - u - v;
        const i0 = triangles[lo * 3], i1 = triangles[lo * 3 + 1], i2 = triangles[lo * 3 + 2];
        roots.push({ tri: [i0, i1, i2], bary: [w, u, v] });
    }
    return roots;
}

function anchorPoint(ctx, root) {
    const { baked, bakedNormals, generic } = ctx;
    const [i0, i1, i2] = root.tri;
    const [w0, w1, w2] = root.bary;
    const p = new THREE.Vector3(), n = new THREE.Vector3(), g = new THREE.Vector3();
    for (const [i, w] of [[i0, w0], [i1, w1], [i2, w2]]) {
        p.x += baked[i * 3] * w; p.y += baked[i * 3 + 1] * w; p.z += baked[i * 3 + 2] * w;
        n.x += bakedNormals[i * 3] * w; n.y += bakedNormals[i * 3 + 1] * w; n.z += bakedNormals[i * 3 + 2] * w;
        g.x += generic[i * 3] * w; g.y += generic[i * 3 + 1] * w; g.z += generic[i * 3 + 2] * w;
    }
    n.normalize();
    g.multiplyScalar(1 / CM);
    return { p, n, g };
}

// ------------------------------------------------------------ style rules

function scalpDensity(style, hair) {
    const rec = hair.recession || 0;
    return (x, y, z) => {
        let f = scalpField(x, y, z);
        if (f <= 0.3) return 0;
        const theta = Math.atan2(x, z - 2.0);
        const at = Math.abs(theta);
        // Recession: raise the hairline at the front and (more) at the temples.
        if (rec > 0) {
            const front = smoothstep(1.0, 0.2, at);
            const temple = Math.exp(-Math.pow((at - 0.55) / 0.2, 2));
            f -= rec * (0.28 * front + 0.32 * temple);
        }
        let d = smoothstep(0.42, 0.62, f);
        if (rec > 0) {
            // Crown thinning.
            const cr = Math.hypot(x, z + 3.5, (y - 13.0) * 0.8);
            d *= 1 - rec * 0.7 * Math.exp(-Math.pow(cr / 3.8, 2));
        }
        if (style === 'bald_fringe') {
            d *= smoothstep(8.8, 6.8, y) * smoothstep(0.85, 1.25, at);
        }
        if (style === 'bald') return 0;
        return d;
    };
}

/** Desired comb direction (unnormalised, world/head space) for a root. */
function combDirection(style, hair, g, n, out) {
    const ps = hair.partSide;
    const top = smoothstep(7.5, 10.5, g.y);
    const backness = smoothstep(0, -6, g.z);
    const frontness = smoothstep(4, 9, g.z);
    const sideX = Math.sign(g.x) || 1;
    switch (style) {
        case 'buzz':
        case 'crew': {
            // Natural growth radiating from the crown whorl, front lifted back.
            out.set(g.x, g.y - 13, g.z + 4).multiplyScalar(0.1);
            out.y -= 0.6;
            if (frontness > 0) out.addScaledVector(new THREE.Vector3(0, 0.6, -1), frontness * top);
            break;
        }
        case 'swept': {
            out.set(0, 0.15, -1).multiplyScalar(top).add(new THREE.Vector3(0, -1, -0.35).multiplyScalar(1 - top));
            break;
        }
        case 'bob':
        case 'shoulder':
        case 'long': {
            const partX = ps * 1.8;
            const away = Math.sign(g.x - partX) || ps;
            out.set(away * 0.55, -0.45, -0.25).multiplyScalar(top);
            out.add(new THREE.Vector3(0, -1, -0.25).multiplyScalar(1 - top));
            if (backness > 0.2) out.add(new THREE.Vector3(0, -0.6, -0.4));
            break;
        }
        case 'pixie': {
            out.set(-ps * 0.8, 0.0, 0.5).multiplyScalar(top);
            out.add(new THREE.Vector3(sideX * 0.1, -1, -0.4).multiplyScalar(1 - top));
            break;
        }
        case 'updo':
        case 'ponytail': {
            const gather = style === 'updo' ? new THREE.Vector3(0, 9.5, -9.5) : new THREE.Vector3(0, 7.5, -9.6);
            out.copy(gather).sub(g);
            break;
        }
        default: {
            // Classic side-parted men's cut (short_side, side_part, receding, medium, bald_fringe).
            const partX = ps * 3.0;
            const big = (g.x - partX) * ps < 0;
            if (big) out.set(-ps * 0.9, 0.05, -0.55);
            else out.set(ps * 0.6, -0.4, -0.5);
            out.multiplyScalar(top);
            out.add(new THREE.Vector3(sideX * 0.05, -1, -0.45).multiplyScalar(1 - top));
            break;
        }
    }
    // Project to the tangent plane.
    out.addScaledVector(n, -out.dot(n));
    if (out.lengthSq() < 1e-8) out.set(0, -1, 0).addScaledVector(n, -n.y);
    return out.normalize();
}

function styleLength(style, hair, g) {
    const L = hair.length;
    const top = smoothstep(6.0, 10.5, g.y);
    const back = smoothstep(2, -6, g.z);
    switch (style) {
        case 'buzz': return 0.5 * CM;
        case 'bald_fringe': return 0.9 * CM;
        case 'crew': return (0.8 + 1.8 * top) * CM;
        case 'short_side':
        case 'receding': return L * (0.32 + 0.68 * top) * (1 - 0.25 * back * (1 - top));
        case 'side_part':
        case 'swept':
        case 'medium': {
            // Tapered sides and nape (classic cut), longer on top.
            const side = smoothstep(3.5, 6.5, Math.abs(g.x)) * (1 - top);
            return L * (0.3 + 0.7 * top) * (1 - 0.35 * back * (1 - top)) * (1 - 0.45 * side);
        }
        case 'pixie': return L * (0.4 + 0.6 * top);
        case 'updo':
        case 'ponytail': return 0; // computed from the gather point
        default: return L * (0.85 + 0.15 * top);
    }
}

// ------------------------------------------------------------------ growth

const _tmp = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _comb = new THREE.Vector3();

function growStrand(ctx, anchor, style, hair, rng, segments, layer, options) {
    const { p, n, g } = anchor;
    const comb = combDirection(style, hair, g, n, _comb).clone();
    let length = styleLength(style, hair, g);
    const gather = style === 'updo' ? new THREE.Vector3(0, 0.095, -0.095) : style === 'ponytail' ? new THREE.Vector3(0, 0.075, -0.096) : null;
    if (gather) length = p.distanceTo(gather) * 1.05;
    length *= 0.88 + rng() * 0.24;
    if (length < 0.0008) return null;
    const pts = [p.clone().addScaledVector(n, 0.0002)];
    const longHair = length > 0.1;
    const shortHair = length < 0.03;
    const lift = shortHair ? 0.3 : longHair ? 0.18 : 0.32;
    const volumeOffset = (0.0012 + layer * (longHair ? 0.011 : 0.006) * hair.volume) * (shortHair ? 0.35 : 1);
    const seg = length / segments;
    _dir.copy(n).multiplyScalar(lift).addScaledVector(comb, 1 - lift).normalize();
    const curlAmp = hair.curl * (longHair ? 0.0035 : 0.0012);
    const curlFreq = 1.5 + hair.curl * 2.5;   // gentle waves, not crimp
    const curlPhase = rng() * Math.PI * 2;
    const down = new THREE.Vector3(0, -1, 0);
    const cur = pts[0].clone();
    for (let i = 1; i <= segments; i++) {
        const t = i / segments;
        // Gravity grows with length along the strand (stiff short hair resists).
        const gravity = shortHair ? 0.08 * t : longHair ? 0.25 + smoothstep(0.0, 0.3, t) * 0.7 : 0.35 * t;
        _tmp.copy(comb).multiplyScalar(1 - gravity).addScaledVector(down, gravity);
        if (gather) _tmp.copy(gather).sub(cur).normalize();
        _dir.lerp(_tmp, shortHair ? 0.55 : 0.4).normalize();
        cur.addScaledVector(_dir, seg);
        if (curlAmp > 0) {
            const ph = curlPhase + t * curlFreq * Math.PI * 2;
            cur.x += Math.cos(ph) * curlAmp * t;
            cur.z += Math.sin(ph) * curlAmp * t;
        }
        pushOutOfSkull(cur, ctx.skull, volumeOffset * Math.min(1, t * 3 + 0.3));
        if (options.torso) options.torso(cur);
        pts.push(cur.clone());
    }
    return pts;
}

// --------------------------------------------------------- geometry build

class StrandBuffer {
    constructor(morphTargets = 0) {
        this.pos = [];
        this.tan = [];
        this.nrm = [];
        this.hair = [];
        this.index = [];
        this.morphTargets = morphTargets;
        this.anchors = [];   // per vertex: [i0,i1,i2,w0,w1,w2] for morph inheritance
    }

    add(points, normal, rnd, width, anchor) {
        const base = this.pos.length / 3;
        const count = points.length;
        for (let i = 0; i < count; i++) {
            const p = points[i];
            const prev = points[Math.max(0, i - 1)];
            const next = points[Math.min(count - 1, i + 1)];
            _tmp.copy(next).sub(prev);
            if (_tmp.lengthSq() < 1e-12) _tmp.copy(normal);
            _tmp.normalize();
            const t = i / (count - 1);
            for (const side of [-1, 1]) {
                this.pos.push(p.x, p.y, p.z);
                this.tan.push(_tmp.x, _tmp.y, _tmp.z);
                this.nrm.push(normal.x, normal.y, normal.z);
                this.hair.push(side, t, rnd, width);
                if (anchor) this.anchors.push(anchor);
            }
            if (i > 0) {
                const a = base + (i - 1) * 2;
                this.index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
            }
        }
    }

    get vertexCount() {
        return this.pos.length / 3;
    }

    toGeometry(morphSource) {
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
        g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nrm, 3));
        g.setAttribute('aTangent', new THREE.Float32BufferAttribute(this.tan, 3));
        g.setAttribute('aHair', new THREE.Float32BufferAttribute(this.hair, 4));
        g.setIndex(this.vertexCount > 65535 ? new THREE.Uint32BufferAttribute(this.index, 1) : new THREE.Uint16BufferAttribute(this.index, 1));
        if (morphSource) {
            // Inherit the expression deltas of the anchoring skin triangle.
            const n = this.vertexCount;
            const morphs = [];
            for (let m = 0; m < morphSource.length; m++) {
                const src = morphSource[m];
                const arr = new Float32Array(n * 3);
                for (let v = 0; v < n; v++) {
                    const an = this.anchors[v];
                    for (let k = 0; k < 3; k++) {
                        const s = an[k] * 3;
                        const w = an[k + 3];
                        arr[v * 3] += src[s] * w;
                        arr[v * 3 + 1] += src[s + 1] * w;
                        arr[v * 3 + 2] += src[s + 2] * w;
                    }
                }
                morphs.push(new THREE.BufferAttribute(arr, 3));
            }
            g.morphAttributes.position = morphs;
            g.morphTargetsRelative = true;
        }
        g.computeBoundingSphere();
        if (g.boundingSphere) g.boundingSphere.radius += 0.02;
        return g;
    }
}

/** Scalp groom. quality: 0.4 .. 1 scales strand counts. */
export function buildScalpHair(ctx, persona, quality = 1, torsoCollider = null, faceGuard = null) {
    const hair = persona.hair;
    const style = hair.style;
    if (style === 'bald') return null;
    const rng = mulberry32(persona.seed ^ 0x9e3779b9);
    const densityFn = scalpDensity(style, hair);
    const isShort = ['buzz', 'crew', 'bald_fringe'].includes(style);
    const isLong = ['bob', 'shoulder', 'long', 'updo', 'ponytail'].includes(style);
    const strandCount = Math.round((isShort ? 42000 : isLong ? 46000 : 36000) * quality * hair.density);
    const segments = isShort ? 3 : style === 'pixie' || hair.length < 0.07 ? 6 : isLong ? 14 : 8;
    const width = isShort ? 0.9 : isLong ? 1.0 : 1.05;
    const roots = scatterRoots(ctx, rng, densityFn, strandCount);
    const buffer = new StrandBuffer();
    const bufferAdd = buffer.add.bind(buffer);
    // Keep strands out of the eyes/cheeks: long styles otherwise fall across the face.
    buffer.add = (pts, ...rest) => {
        if (faceGuard && isLong) for (let i = 1; i < pts.length; i++) faceGuard(pts[i]);
        bufferAdd(pts, ...rest);
    };
    const options = { torso: torsoCollider };

    if (isShort || style === 'pixie') {
        for (const root of roots) {
            const a = anchorPoint(ctx, root);
            const pts = growStrand(ctx, a, style, hair, rng, segments, rng(), options);
            if (pts) buffer.add(pts, a.n, rng(), width * (0.8 + rng() * 0.4));
        }
    } else {
        // Guides + clumped children.
        const guideCount = Math.max(160, Math.round(roots.length / 30));
        const guides = [];
        for (let i = 0; i < guideCount; i++) {
            const root = roots[Math.floor(rng() * roots.length)];
            const a = anchorPoint(ctx, root);
            const pts = growStrand(ctx, a, style, hair, rng, segments, 0.5 + rng() * 0.5, options);
            if (pts) guides.push({ root: a.p, pts, n: a.n });
        }
        if (!guides.length) return null;
        const clump = isLong ? 0.45 : 0.4;
        const offset = new THREE.Vector3();
        for (const root of roots) {
            const a = anchorPoint(ctx, root);
            // Nearest guide (linear scan; a few hundred guides).
            let best = null;
            let bestD = Infinity;
            for (const gd of guides) {
                const d = gd.root.distanceToSquared(a.p);
                if (d < bestD) { bestD = d; best = gd; }
            }
            if (!best || bestD > 0.0009) {
                const pts = growStrand(ctx, a, style, hair, rng, segments, rng(), options);
                if (pts) buffer.add(pts, a.n, rng(), width);
                continue;
            }
            offset.copy(a.p).sub(best.root);
            const layer = rng();
            const lenScale = 0.9 + rng() * 0.15;
            const pts = [];
            const jitter = new THREE.Vector3((rng() - 0.5), (rng() - 0.5), (rng() - 0.5)).multiplyScalar(0.0012);
            const count = Math.max(2, Math.round(best.pts.length * lenScale));
            for (let i = 0; i < Math.min(count, best.pts.length); i++) {
                const t = i / (best.pts.length - 1);
                const q = best.pts[i].clone().addScaledVector(offset, 1 - clump * Math.pow(t, 0.7));
                q.addScaledVector(jitter, t);
                // Inner layers sit slightly lower in the volume.
                q.addScaledVector(best.n, (layer - 0.5) * 0.002 * smoothstep(0, 0.3, t));
                if (i > 0) pushOutOfSkull(q, ctx.skull, 0.0008 + layer * 0.003);
                pts.push(q);
            }
            pts[0].copy(a.p).addScaledVector(a.n, 0.0002);
            buffer.add(pts, a.n, rng(), width * (0.8 + rng() * 0.4));
        }
        // Ponytail / bun: extra strands hanging from (or wrapped around) the gather point.
        if (style === 'ponytail' || style === 'updo') {
            const gather = style === 'updo' ? new THREE.Vector3(0, 0.095, -0.098) : new THREE.Vector3(0, 0.075, -0.1);
            const n = style === 'updo' ? 5000 : 7000;
            for (let i = 0; i < n * quality; i++) {
                const pts = [];
                const ang = rng() * Math.PI * 2;
                const rad = Math.sqrt(rng()) * (style === 'updo' ? 0.022 : 0.012);
                if (style === 'updo') {
                    // Bun: strands coiled around the gather point.
                    const turns = 1.2 + rng();
                    for (let s = 0; s <= 12; s++) {
                        const t = s / 12;
                        const a2 = ang + t * turns * Math.PI * 2;
                        const r2 = rad * (1 - 0.3 * t) + 0.004;
                        pts.push(new THREE.Vector3(gather.x + Math.cos(a2) * r2, gather.y + Math.sin(a2) * r2 * 0.8, gather.z - 0.012 + Math.sin(a2 * 0.5) * 0.008 - t * 0.006));
                    }
                } else {
                    const len = 0.16 + rng() * 0.08;
                    for (let s = 0; s <= 12; s++) {
                        const t = s / 12;
                        const sway = Math.sin(t * 3 + ang) * 0.006 * t;
                        pts.push(new THREE.Vector3(
                            gather.x + Math.cos(ang) * rad * (1 + t * 1.5) + sway,
                            gather.y - t * len,
                            gather.z - 0.01 - t * 0.04 + Math.sin(ang) * rad * (1 + t)));
                    }
                }
                buffer.add(pts, new THREE.Vector3(0, 0, -1), rng(), width);
            }
        }
    }
    if (!buffer.vertexCount) return null;
    return buffer.toGeometry(null);
}

// ------------------------------------------------------- brows & beard

function browPolyline(ctx, side) {
    // Multi-PIE brow landmarks (17..21 right, 22..26 left), medial first.
    const L = ctx.asset.landmarks;
    const ids = side < 0 ? [21, 20, 19, 18, 17] : [22, 23, 24, 25, 26];
    const pts = ids.map(i => {
        const g = ctx.generic;
        return new THREE.Vector3(g[L[i] * 3] / CM, g[L[i] * 3 + 1] / CM + 0.12, g[L[i] * 3 + 2] / CM);
    });
    const med = pts[0].clone().add(pts[0].clone().sub(pts[1]).multiplyScalar(0.35));
    const lat = pts[pts.length - 1].clone().add(pts[pts.length - 1].clone().sub(pts[pts.length - 2]).multiplyScalar(0.25));
    return [med, ...pts, lat];
}

function polylineDistance(p, line) {
    let best = Infinity, bestT = 0;
    const segs = line.length - 1;
    const ab = new THREE.Vector3(), ap = new THREE.Vector3();
    for (let k = 0; k < segs; k++) {
        ab.copy(line[k + 1]).sub(line[k]);
        ap.copy(p).sub(line[k]);
        const t = Math.min(1, Math.max(0, ap.dot(ab) / ab.lengthSq()));
        const d = ap.addScaledVector(ab, -t).length();
        if (d < best) { best = d; bestT = (k + t) / segs; }
    }
    return { d: best, t: bestT };
}

export function buildBrows(ctx, persona, morphSource, quality = 1) {
    const rng = mulberry32(persona.seed ^ 0x51ed270b);
    const thick = persona.brows.thickness;
    const lines = [browPolyline(ctx, -1), browPolyline(ctx, 1)];
    const gp = new THREE.Vector3();
    const densityFn = (x, y, z) => {
        if (y < 3.5 || y > 8 || z < 6) return 0;
        gp.set(x, y, z);
        const side = x < 0 ? 0 : 1;
        const { d, t } = polylineDistance(gp, lines[side]);
        const half = (0.62 - 0.36 * t) * (0.7 + 0.5 * thick);
        // No hair across the glabella: fade out towards the midline.
        const medial = smoothstep(1.0, 1.8, Math.abs(x));
        return d < half ? ((1 - d / half) * 0.7 + 0.3) * medial : 0;
    };
    const count = Math.round(1100 * quality * persona.brows.density);
    const roots = scatterRoots(ctx, rng, densityFn, count);
    const buffer = new StrandBuffer();
    for (const root of roots) {
        const a = anchorPoint(ctx, root);
        const side = a.g.x < 0 ? -1 : 1;
        const { t } = polylineDistance(a.g, lines[a.g.x < 0 ? 0 : 1]);
        // Medial hairs point up, the body/tail sweeps laterally and slightly down.
        const dir = new THREE.Vector3(side * smoothstep(0.05, 0.35, t), 1 - smoothstep(0.0, 0.4, t) * 0.85, 0.15);
        if (t > 0.6) dir.y -= (t - 0.6) * 0.9;
        dir.addScaledVector(a.n, -dir.dot(a.n)).normalize();
        const len = (0.4 + rng() * 0.35) * (1 - 0.35 * t) * CM;
        const pts = [];
        const cur = a.p.clone().addScaledVector(a.n, 0.0001);
        const segs = 3;
        for (let s = 0; s <= segs; s++) {
            pts.push(cur.clone());
            // Brow hairs leave the skin at a shallow angle and lie down towards the tip.
            const lift = 0.22 * (1 - s / segs);
            cur.addScaledVector(dir, len / segs).addScaledVector(a.n, len / segs * (lift - 0.06));
        }
        const anchor = [root.tri[0], root.tri[1], root.tri[2], root.bary[0], root.bary[1], root.bary[2]];
        buffer.add(pts, a.n, rng(), 0.95 + rng() * 0.35, anchor);
    }
    if (!buffer.vertexCount) return null;
    return buffer.toGeometry(morphSource);
}

export function buildFacialHair(ctx, persona, morphSource, quality = 1) {
    const fh = persona.facialHair;
    if (fh.style === 'none' || fh.style === 'stubble') return null;
    const rng = mulberry32(persona.seed ^ 0x2545f491);
    const style = fh.style;
    const densityFn = (x, y, z) => {
        let v = beardField(x, y, z);
        const ax = Math.abs(x);
        const mustache = (y > -2.7 && y < -1.1 && ax < 2.9 && z > 9.5) ? 1 : 0;
        const chin = (y < -4.6 && ax < 2.4 && z > 7.5) ? 1 : 0;
        if (style === 'mustache') v = mustache * v;
        else if (style === 'goatee') v = Math.max(mustache, chin) * v;
        else if (style === 'short_beard') v = v * (y > -12 ? 1 : 0.4);
        return v > 0.35 ? v : 0;
    };
    const baseCount = style === 'mustache' ? 2600 : style === 'goatee' ? 5000 : 16000;
    const roots = scatterRoots(ctx, rng, densityFn, Math.round(baseCount * quality * fh.density));
    const buffer = new StrandBuffer();
    const len0 = (style === 'full_beard' ? 1.6 : style === 'short_beard' ? 0.55 : 0.8) * (0.6 + fh.length * 0.6) * CM;
    for (const root of roots) {
        const a = anchorPoint(ctx, root);
        const g = a.g;
        // Grows downward along the surface; mustache hairs angle down-outward.
        const dir = new THREE.Vector3(Math.sign(g.x) * (g.y > -2.8 && g.y < -1 ? 0.5 : 0.15), -1, g.y < -6 ? -0.2 : 0.2);
        dir.addScaledVector(a.n, -dir.dot(a.n)).normalize();
        const len = len0 * (0.6 + rng() * 0.6);
        const pts = [];
        const cur = a.p.clone().addScaledVector(a.n, 0.0001);
        const segs = style === 'full_beard' ? 4 : 3;
        for (let s = 0; s <= segs; s++) {
            pts.push(cur.clone());
            const t = (s + 1) / segs;
            cur.addScaledVector(dir, len / segs).addScaledVector(a.n, len / segs * (0.55 - 0.5 * t));
            cur.x += (rng() - 0.5) * len * 0.12;
        }
        const anchor = [root.tri[0], root.tri[1], root.tri[2], root.bary[0], root.bary[1], root.bary[2]];
        buffer.add(pts, a.n, rng(), 0.8 + rng() * 0.3, anchor);
    }
    if (!buffer.vertexCount) return null;
    return buffer.toGeometry(morphSource);
}
