// Procedural strand grooms: scalp hair, hair cap, eyebrows, eyelashes,
// beards / moustaches / stubble.
//
// Strands are grown per speaker from the identity-baked head surface:
//  * roots are scattered over the skin with density fields (hairline with
//    recession / widow's peak / irregular edge, crown and diffuse thinning,
//    parting gap, beard and brow bands) evaluated on the generic head;
//  * guide strands are integrated through a comb direction field (style
//    pattern + low-frequency flow noise), lift, gravity, wave and collision
//    against the real scalp surface (nearest skin vertex plane) and torso;
//  * child strands follow their nearest guide with clumping, frizz, layering,
//    flyaways and fine vellus "baby hairs" at the hairline;
//  * a per-strand ambient occlusion term is baked from a density voxel grid
//    (deep-opacity style self shadowing inside the volume);
//  * a soft "hair cap" shell under the strands darkens the scalp where hair
//    is dense so sparse areas never expose bright skin, and fades out at
//    the hairline / thinning crown;
//  * strands render as camera-facing ribbons, clamped to a minimum pixel
//    width (no sub-pixel sparkle) and resolved with alpha-to-coverage +
//    MSAA, shaded with a Kajiya-Kay diffuse and two shifted Marschner-style
//    specular lobes (white R towards the root, tinted TRT towards the tip)
//    with per-strand shift noise and back-light transmission;
//  * facial grooms (brows, lashes, beard, stubble, hair cap) follow the
//    expression blendshapes: each strand vertex stores up to four skin
//    anchors, and a tiny per-frame texture of anchor deltas (computed on the
//    CPU from the current influences) moves them in the vertex shader.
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

// Math.hypot is slow in hot loops.
function len3(x, y, z) {
    return Math.sqrt(x * x + y * y + z * z);
}

function len2(x, y) {
    return Math.sqrt(x * x + y * y);
}

function hash3i(i, j, k) {
    let h = Math.imul(i, 73856093) ^ Math.imul(j, 19349663) ^ Math.imul(k, 83492791);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
}

/** Smooth value noise in [-1, 1]. */
function noise3(x, y, z) {
    const i = Math.floor(x), j = Math.floor(y), k = Math.floor(z);
    const fx = x - i, fy = y - j, fz = z - k;
    const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy), uz = fz * fz * (3 - 2 * fz);
    let v = 0;
    for (let c = 0; c < 8; c++) {
        const dx = c & 1, dy = (c >> 1) & 1, dz = (c >> 2) & 1;
        const w = (dx ? ux : 1 - ux) * (dy ? uy : 1 - uy) * (dz ? uz : 1 - uz);
        v += w * hash3i(i + dx, j + dy, k + dz);
    }
    return v * 2 - 1;
}

const HAIRLINE_T = [0.0, 0.30, 0.52, 0.70, 0.86, 0.98, 1.06, 1.16, 1.30, 1.60, 1.95, 2.20, 2.50, Math.PI];
// (Above the ear the hairline sits ~1 cm over the ear, not a bare band.)
const HAIRLINE_Y = [11.6, 11.3, 10.2, 9.2, 7.6, 5.4, 3.6, 3.4, 6.4, 6.5, 5.9, 1.0, -4.4, -6.6];

/** Scalp field (0..1, 0.5 = nominal hairline) at a generic-head point in cm. */
export function scalpField(x, y, z) {
    const theta = Math.atan2(x, z - 2.0);
    const hairline = interp(Math.abs(theta), HAIRLINE_T, HAIRLINE_Y);
    return Math.min(1, Math.max(0, 0.5 + (y - hairline) / 3.0));
}

// Hairline for cuts that show the ears (short crops, pixie, gathered hair):
// the hair comes down in front of the ear into the sideburn, arcs ~0.7 cm
// over the ear and drops behind it to the nape, like a real hairline,
// instead of leaving a bare band above the ear. (The ear spans about
// z -2..2, y -3.5..4.5 on the generic head; theta 1.45 is just in front of
// it, 1.6..2.0 over it.)
const EAR_HAIRLINE_T = [0.0, 0.30, 0.52, 0.70, 0.86, 0.98, 1.06, 1.16, 1.30, 1.45, 1.60, 1.80, 1.95, 2.10, 2.20, 2.50, Math.PI];
const EAR_HAIRLINE_Y = [11.6, 11.3, 10.2, 9.2, 7.6, 5.4, 3.6, 2.6, 2.0, 2.4, 4.9, 5.3, 5.1, 3.2, 0.6, -4.6, -6.6];

/** Height (cm) above the ear-showing hairline at a generic point. */
function aboveEarHairline(x, y, z) {
    return y - interp(Math.abs(Math.atan2(x, z - 2.0)), EAR_HAIRLINE_T, EAR_HAIRLINE_Y);
}

/**
 * scalpField for ear-showing cuts: the ear-hugging hairline and, around the
 * ear and down the nape, a ramp about twice as steep (a short cut is dense
 * right down to a soft edge, not thinning over 2 cm).
 */
function scalpFieldEar(x, y, z) {
    const at = Math.abs(Math.atan2(x, z - 2.0));
    const hairline = interp(at, EAR_HAIRLINE_T, EAR_HAIRLINE_Y);
    const steep = 1 + 0.65 * smoothstep(1.1, 1.4, at);
    return Math.min(1, Math.max(0, 0.5 + (y - hairline) * steep / 3.0));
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

// ================================================================ materials

function createStrandUniforms() {
    return {
        uHairColor: { value: new THREE.Color(0.05, 0.035, 0.025) },
        uHairWhite: { value: new THREE.Color(0.62, 0.6, 0.56) },
        uHairWidth: { value: 0.00012 },
        uMinPixel: { value: 0.55 },
        uPixelScale: { value: 0.001 },
        uPixelOrtho: { value: 0 },
        uCovAlpha: { value: 0.35 },
        uCovGain: { value: 1 },
        uCovGainFar: { value: 0 },
        uTaper: { value: 0.25 },
        uVariation: { value: 0.55 },
        uLockVariation: { value: 0 },
        uRedVariation: { value: 0.4 },
        uRootDark: { value: 0.7 },
        uTipLight: { value: 0.12 },
        uSpecShift: { value: 0.07 },
        uSpecPower: { value: 120 },
        uSpecStrength: { value: 0.3 },
        uTransmission: { value: 0.5 },
        uSkinOcclude: { value: 0 },
        uGreyBlend: { value: 0 },
        uSpecMax: { value: 0.12 },
        uOpacityScale: { value: 1 },
        // Highlight break-up: per-strand tangent wobble and roughness spread,
        // per-lock highlight shift (0 = coherent band).
        uSpecWobble: { value: 0 },
        uSpecLockShift: { value: 0 },
        uTipFade: { value: 0.8 },
        uMorphTex: { value: null }
    };
}

const MORPH_PARS = /* glsl */`
#ifdef HAIR_MORPH
attribute vec4 aAnchor;
attribute vec4 aAnchorW;
uniform highp sampler2D uMorphTex;
vec3 hairMorphFetch( float slot ) {
    int i = int( slot + 0.5 );
    int w = textureSize( uMorphTex, 0 ).x;
    return texelFetch( uMorphTex, ivec2( i - ( i / w ) * w, i / w ), 0 ).xyz;
}
vec3 hairMorph() {
    vec3 d = hairMorphFetch( aAnchor.x ) * aAnchorW.x;
    if ( aAnchorW.y != 0.0 ) d += hairMorphFetch( aAnchor.y ) * aAnchorW.y;
    if ( aAnchorW.z != 0.0 ) d += hairMorphFetch( aAnchor.z ) * aAnchorW.z;
    if ( aAnchorW.w != 0.0 ) d += hairMorphFetch( aAnchor.w ) * aAnchorW.w;
    return d;
}
#endif
`;

const HAIR_VERTEX_PARS = /* glsl */`
attribute vec3 aTangent;
attribute vec4 aHair;           // side (-1..1), t (root 0..tip 1), random, width scale
attribute vec4 aHair2;          // occlusion, whiteness, opacity, lock (clump) random
uniform float uHairWidth;
uniform float uMinPixel;
uniform float uPixelScale;
uniform float uPixelOrtho;
uniform float uTaper;
varying vec3 vHairT;
varying vec4 vHairData;
varying vec4 vHairData2;
varying float vHairCov;
varying float vHairFoot;
` + MORPH_PARS;

const HAIR_VERTEX_BEGIN = /* glsl */`
vec3 transformed = vec3( position );
#ifdef HAIR_MORPH
transformed += hairMorph();
#endif
{
    // Expand the strand into a camera (or light) facing ribbon in object space,
    // never thinner than uMinPixel pixels (thin strands lose opacity instead).
    mat3 mv = mat3( modelViewMatrix );
    vec4 mvp = modelViewMatrix * vec4( transformed, 1.0 );
    vec3 tv = normalize( mv * aTangent );
    vec3 viewDirV = normalize( mvp.xyz );
    vec3 sideV = cross( tv, viewDirV );
    float sl = length( sideV );
    sideV = sl > 1e-4 ? sideV / sl : vec3( 1.0, 0.0, 0.0 );
    vec3 sideO = transpose( mv ) * sideV;
    float taper = mix( 1.0, uTaper, aHair.y * aHair.y );
    float w = uHairWidth * aHair.w * taper;
    // Pixel footprint (m) at this depth; vHairFoot (mm per pixel) drives the
    // per-groom level of detail by screen size in the fragment shader.
    float foot = uPixelScale * max( -mvp.z, 0.01 ) + uPixelOrtho;
    vHairFoot = foot * 1000.0;
    float wMin = uMinPixel * foot;
    float cov = 1.0;
    if ( w < wMin ) {
        cov = w / wMin;
        w = wMin;
    }
    vHairCov = cov;
    transformed += sideO * ( aHair.x * 0.5 * w );
    vHairData = aHair;
    vHairData2 = aHair2;
    vHairT = normalize( normalMatrix * seimasDeformNormal( aTangent, position ) );
}
`;

const HAIR_NORMAL = /* glsl */`
vec3 objectNormal = vec3( normal );
`;

const HAIR_FRAGMENT_PARS = /* glsl */`
uniform vec3 uHairColor;
uniform vec3 uHairWhite;
uniform float uCovAlpha;
uniform float uCovGain;
uniform float uCovGainFar;
uniform float uVariation;
uniform float uLockVariation;
uniform float uRedVariation;
uniform float uRootDark;
uniform float uTipLight;
uniform float uSpecShift;
uniform float uSpecPower;
uniform float uSpecStrength;
uniform float uTransmission;
uniform float uSkinOcclude;
uniform float uSpecMax;
uniform float uGreyBlend;
uniform float uOpacityScale;
uniform float uSpecWobble;
uniform float uSpecLockShift;
uniform float uTipFade;
varying vec3 vHairT;
varying vec4 vHairData;
varying vec4 vHairData2;
varying float vHairCov;
varying float vHairFoot;
vec3 hairBase;
float hairOcclusion;
// 0 when single hairs resolve on screen (<= ~0.4 mm per pixel), 1 at
// broadcast distance (>= ~1.3 mm per pixel, face ~150 px tall).
float hairFar() { return smoothstep( 0.4, 1.3, vHairFoot ); }
`;

const HAIR_DIRECT = /* glsl */`
#include <lights_physical_pars_fragment>
void RE_Direct_Hair( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial material, inout ReflectedLight reflectedLight ) {
    vec3 T = normalize( vHairT );
    vec3 L = directLight.direction;
    vec3 V = geometryViewDir;
    vec3 N = geometryNormal;
    vec3 H = normalize( L + V );
    float rnd = vHairData.z;
    float far = hairFar();
    float NL = dot( N, L );
    // Strands lying on the skin (facial hair, short cuts) are shadowed by it:
    // lights from behind the skin plane (rim lights) do not reach them.
    float skinLit = mix( 1.0, smoothstep( -0.02, 0.45, NL ), uSkinOcclude );
    // Diffuse: Kajiya-Kay with a soft wrap through the hair volume.
    float TL = dot( T, L );
    float sinTL = sqrt( max( 0.0, 1.0 - TL * TL ) );
    float wrap = saturate( NL * 0.55 + 0.45 );
    vec3 diffuse = material.diffuseColor * mix( 0.45, 1.0, sinTL ) * wrap * 0.9 * skinLit;
    // R lobe shifted towards the root (white), TRT towards the tip (tinted),
    // with per-strand shift noise (cuticle tilt / strand twist).
    // At broadcast distance several strands share a pixel: per-strand shift
    // noise and a narrow lobe alias into stripes, so the lobe widens (and
    // dims) into one soft band and the jitter fades.
    float jitter = ( fract( rnd * 37.1 ) - 0.5 ) * ( 1.0 - 0.75 * far );
    // Real combed hair never shows one clean highlight band: strands twist
    // and cross slightly (tangent wobble along the strand), their cuticles
    // differ (roughness spread) and each lock sits at its own angle (lock
    // shift), so the sheen breaks into soft, irregular patches.
    float wob = 0.0;
    if ( uSpecWobble > 0.0 ) {
        float t = vHairData.y;
        wob = sin( t * ( 7.0 + 11.0 * fract( rnd * 7.31 ) ) + rnd * 43.0 ) * 0.6 + ( fract( rnd * 91.7 ) - 0.5 );
        vec3 Bn = cross( T, N );
        float bl = length( Bn );
        if ( bl > 1e-3 ) T = normalize( T + Bn / bl * wob * uSpecWobble * ( 1.0 - 0.5 * far ) );
    }
    float lockShift = ( vHairData2.w - 0.5 ) * uSpecLockShift;
    float rough = mix( 1.0, 0.45 + 1.1 * fract( rnd * 23.9 ), min( 1.0, uSpecWobble * 4.0 ) );
    float specPow = uSpecPower * rough * mix( 1.0, 0.3, far );
    vec3 T1 = normalize( T + N * ( uSpecShift + jitter * 0.1 + lockShift + wob * uSpecWobble * 0.3 ) );
    vec3 T2 = normalize( T - N * ( uSpecShift * 1.7 + jitter * 0.14 - lockShift * 0.6 ) );
    float th1 = dot( T1, H );
    float th2 = dot( T2, H );
    float spec1 = pow( sqrt( max( 0.0, 1.0 - th1 * th1 ) ), specPow );
    float spec2 = pow( sqrt( max( 0.0, 1.0 - th2 * th2 ) ), specPow * 0.3 );
    float facing = smoothstep( -0.15, 0.35, NL ) * skinLit;
    // Highlights are clamped: a sub-pixel strand must never flash brighter
    // than a soft sheen (avoids glitter on thin, dark hair).
    vec3 spec = min( ( vec3( spec1 ) * 0.75 + hairBase * 1.6 * spec2 ) * uSpecStrength * mix( 1.0, 0.55, far ), vec3( uSpecMax ) );
    // Transmission (TT): back light through the fibres. Energy bounded by the
    // albedo; only outer, unoccluded strands away from the skin glow.
    float back = pow( saturate( dot( -L, V ) ), 6.0 );
    vec3 tt = material.diffuseColor * back * uTransmission * ( 0.3 + 0.7 * vHairData.y ) * hairOcclusion * ( 1.0 - uSkinOcclude );
    // Coloured (cool rim) light is partly neutralised: grey and white hair
    // otherwise turns cyan; it should read neutral-to-warm silver.
    // Highlights take a fully neutral, slightly warm light colour (a cool rim
    // otherwise makes grey hair read blue in its sheen).
    float lLum = dot( directLight.color, vec3( 0.2126, 0.7152, 0.0722 ) );
    // (Skin-lying grooms keep more of the light's warmth: brows and beards
    // close to the skin tone otherwise read as a grey cast over warm skin.)
    vec3 lc = mix( directLight.color, vec3( lLum ), 0.75 - 0.45 * smoothstep( 0.7, 1.0, uSkinOcclude ) );
    vec3 lcSpec = lLum * vec3( 1.04, 1.0, 0.92 );
    reflectedLight.directDiffuse += lc * ( diffuse + tt ) * hairOcclusion;
    reflectedLight.directSpecular += lcSpec * spec * facing * hairOcclusion * hairOcclusion;
}
#undef RE_Direct
#define RE_Direct RE_Direct_Hair
`;

const HAIR_ALBEDO = /* glsl */`
{
    float rnd = vHairData.z;
    float t = vHairData.y;
    // Per-strand / per-lock contrast is a close-up detail; at broadcast size
    // it aliases into stripes, so it is pulled towards the mean colour.
    float far = hairFar();
    // Melanin variation per strand: lightness spread in stops plus a
    // pheomelanin (red/yellow) shift; unpigmented (grey/white) strands are a
    // per-strand attribute, so greying reads as salt and pepper.
    float lv = exp2( ( fract( rnd * 13.37 ) - 0.5 ) * uVariation * ( 1.0 - 0.5 * far ) + ( vHairData2.w - 0.5 ) * uLockVariation * ( 1.0 - 0.45 * far ) );
    vec3 pig = uHairColor * lv;
    pig *= mix( vec3( 1.0 ), vec3( 1.1, 0.97, 0.86 ), fract( rnd * 5.71 ) * uRedVariation );
    vec3 white = uHairWhite * ( 0.84 + 0.28 * fract( rnd * 3.17 ) );
    // Greying hair: pigmented strands thin out in colour too and white ones
    // pick up some yellowing, so salt and pepper blends instead of wiry lines.
    vec3 midGrey = mix( pig, white, 0.5 );
    pig = mix( pig, midGrey, uGreyBlend );
    white = mix( white, midGrey, uGreyBlend * 0.55 );
    vec3 c = mix( pig, white, vHairData2.y );
    c *= mix( uRootDark, 1.0, smoothstep( 0.0, 0.45, t ) );
    c *= 1.0 + uTipLight * t * t;
    hairBase = c;
    hairOcclusion = vHairData2.x;
    hairOcclusion = mix( hairOcclusion, 0.72 + ( hairOcclusion - 0.72 ) * 0.6, far );
    diffuseColor.rgb = c;
    float across = abs( vHairData.x );
    float edge = 1.0 - smoothstep( 0.55, 1.0, across ) * step( 0.99, vHairCov );
    float tip = 1.0 - smoothstep( uTipFade, 1.0, t );
    float op = vHairData2.z;
    // Coverage model. The ribbon is never thinner than uMinPixel pixels;
    // vHairCov = true width / ribbon width. Alpha = vHairCov is exactly
    // width-proportional coverage (single hairs: lashes, brows, fine hairs).
    // uCovAlpha < 1 boosts it for ribbons that stand for several hairs of a
    // dense mass (scalp, beard), where true coverage would read see-through.
    float covAlpha = uCovAlpha;
    float cov = vHairCov;
#ifdef HAIR_TRUE_COVERAGE
    // Width-proportional at every distance; uCovGain (>= 1) only stands for
    // hairs a ribbon represents (density), it adds no minimum-width floor.
    // uCovGainFar: extra density at broadcast size for skin-lying grooms,
    // where a pixel also holds the hairs' contact shadow on the skin.
    covAlpha = 1.0;
    cov = min( 1.0, vHairCov * uCovGain * ( 1.0 + uCovGainFar * far ) );
#endif
#ifdef HAIR_SCALP
    // Scalp: the opacity attribute also encodes how dense the surroundings
    // are (1 = inside the mass); hairline, mass edge and flyaway hairs get
    // true coverage, blending smoothly into the boosted mass.
    // (uCovGain: each scalp ribbon stands for ~2 real hairs.)
    cov = min( 1.0, vHairCov * uCovGain );
    covAlpha = mix( 1.0, uCovAlpha, smoothstep( 0.3, 1.0, op ) );
#endif
#ifdef HAIR_LASH
    // Lashes: the lower row is a close-up detail (at broadcast size it would
    // outline the eye); class in the lock channel (0 upper, 1 lower).
    // Lid-margin shadow: where single lashes no longer resolve, the dense
    // root zone of the upper row (lashes crossing, their shadow on the lid
    // margin) reads as a soft darkening, not as a fan of separate lashes.
    float lower = step( 0.5, vHairData2.w );
    op *= 1.0 - lower * smoothstep( 0.45, 1.0, vHairFoot ) * 0.92;
    op *= 1.0 + ( 1.0 - lower ) * 2.2 * hairFar() * ( 1.0 - smoothstep( 0.05, 0.5, t ) );
#endif
    diffuseColor.a = edge * tip * mix( 1.0, cov, covAlpha ) * op * uOpacityScale;
}
`;

const HAIR_AO = /* glsl */`
{
    // The environment (blue seating, dark backdrop) tints indirect light cyan;
    // keep its intensity but mostly neutralise its colour on hair.
    vec3 lumW = vec3( 0.2126, 0.7152, 0.0722 );
    vec3 warmW = vec3( 1.05, 1.0, 0.92 );
    reflectedLight.indirectDiffuse = mix( reflectedLight.indirectDiffuse, dot( reflectedLight.indirectDiffuse, lumW ) * warmW, 0.85 );
    reflectedLight.indirectSpecular = dot( reflectedLight.indirectSpecular, lumW ) * warmW;
}
reflectedLight.indirectDiffuse *= hairOcclusion * 0.85;
reflectedLight.indirectSpecular *= hairOcclusion * hairOcclusion * 0.3 * ( 1.0 - 0.8 * uSkinOcclude );
`;

/**
 * opts.blend: single hairs over skin or in front of the mass (brows, lashes,
 * hairline and flyaway hairs) blend with true, width-proportional coverage
 * (no depth write, drawn after the opaque mass and the eye overlays) instead
 * of alpha-to-coverage, which quantises low coverage to a few MSAA samples.
 * opts.defines: extra shader defines (HAIR_SCALP, HAIR_LASH).
 */
function createStrandMaterials(deformUniforms, uniforms, cacheKey, morph, opts = {}) {
    const material = new THREE.MeshPhysicalMaterial({
        color: 0xffffff,
        roughness: 0.6,
        metalness: 0,
        envMapIntensity: 0.45,
        side: THREE.DoubleSide,
        alphaToCoverage: !opts.blend,
        alphaTest: opts.blend ? 0.002 : 0.04,
        transparent: !!opts.blend,
        depthWrite: !opts.blend,
        forceSinglePass: true     // camera-facing ribbons: no back/front split pass
    });
    const defines = Object.assign(morph ? { HAIR_MORPH: '' } : {}, opts.blend ? { HAIR_TRUE_COVERAGE: '' } : {}, opts.defines || {});
    patchHeadMaterial(material, deformUniforms, {
        cacheKey,
        defines,
        uniforms,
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
    });
    const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
    patchHeadMaterial(depth, deformUniforms, {
        cacheKey: 'depth:' + cacheKey,
        defines,
        uniforms,
        vertexPars: HAIR_VERTEX_PARS,
        vertexBegin: HAIR_VERTEX_BEGIN,
        // Vellus hairs, flyaways and tips do not cast (keeps shadows soft).
        fragmentPars: 'varying vec4 vHairData;\nvarying vec4 vHairData2;\n',
        fragmentReplace: [['#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\nif ( vHairData2.z < 0.8 || vHairData.y > 0.8 || vHairData2.x > 0.94 ) discard;']]
    });
    return { material, depth, uniforms };
}

// Hair cap: dark undercoat on the scalp under the strands.
const CAP_VERTEX_PARS = /* glsl */`
attribute float aCover;
varying float vCover;
varying vec3 vCapPos;
` + MORPH_PARS;

const CAP_VERTEX_BEGIN = /* glsl */`
vec3 transformed = vec3( position );
#ifdef HAIR_MORPH
transformed += hairMorph();
#endif
vCover = aCover;
vCapPos = position;
`;

const CAP_FRAGMENT_PARS = /* glsl */`
uniform vec3 uCapColor;
uniform float uCapStrength;
varying float vCover;
varying vec3 vCapPos;
float capHash( vec3 p ) {
    p = fract( p * vec3( 0.1031, 0.1030, 0.0973 ) );
    p += dot( p, p.yxz + 33.33 );
    return fract( ( p.x + p.y ) * p.z );
}
float capNoise( vec3 p ) {
    vec3 i = floor( p );
    vec3 f = fract( p );
    f = f * f * ( 3.0 - 2.0 * f );
    return mix( mix( mix( capHash( i ), capHash( i + vec3( 1, 0, 0 ) ), f.x ),
                     mix( capHash( i + vec3( 0, 1, 0 ) ), capHash( i + vec3( 1, 1, 0 ) ), f.x ), f.y ),
                mix( mix( capHash( i + vec3( 0, 0, 1 ) ), capHash( i + vec3( 1, 0, 1 ) ), f.x ),
                     mix( capHash( i + vec3( 0, 1, 1 ) ), capHash( i + vec3( 1, 1, 1 ) ), f.x ), f.y ), f.z );
}
`;

const CAP_ALBEDO = /* glsl */`
{
    float n = capNoise( vCapPos * 450.0 ) * 0.6 + capNoise( vCapPos * 1400.0 ) * 0.4;
    diffuseColor.rgb = uCapColor * ( 0.8 + 0.4 * n );
    diffuseColor.a = clamp( vCover * uCapStrength * ( 0.75 + 0.5 * n ), 0.0, 1.0 );
}
`;

function createCapMaterial(deformUniforms, uniforms) {
    const material = new THREE.MeshStandardMaterial({
        color: 0xffffff,
        roughness: 0.85,
        metalness: 0,
        envMapIntensity: 0.4,
        transparent: true,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -4
    });
    return patchHeadMaterial(material, deformUniforms, {
        cacheKey: 'hair-cap',
        defines: { HAIR_MORPH: '' },
        uniforms,
        vertexPars: CAP_VERTEX_PARS,
        vertexBegin: CAP_VERTEX_BEGIN,
        fragmentPars: CAP_FRAGMENT_PARS,
        fragmentReplace: [['#include <map_fragment>', CAP_ALBEDO]]
    });
}

// ============================================================ morph anchors

/**
 * Facial grooms reference skin vertices ("slots"); every frame the current
 * expression delta of each slot is computed on the CPU and uploaded as a
 * small float texture that the strand vertex shader samples.
 */
class GroomMorph {
    constructor(sourceCount) {
        this.slotOf = new Int32Array(sourceCount).fill(-1);
        this.sources = [];
        this.texture = null;
        this._frame = -1;
    }

    slot(v) {
        let s = this.slotOf[v];
        if (s < 0) {
            s = this.sources.length;
            this.slotOf[v] = s;
            this.sources.push(v);
        }
        return s;
    }

    finalize(asset) {
        const n = Math.max(1, this.sources.length);
        const exprs = asset.meta.expressions;
        this.deltas = [];
        this.active = [];
        for (let e = 0; e < exprs.length; e++) {
            const ex = exprs[e];
            const verts = new Uint32Array(asset.buffer, ex.vertices, ex.count);
            const d = new Int16Array(asset.buffer, ex.deltas, ex.count * 3);
            let arr = null;
            for (let k = 0; k < ex.count; k++) {
                const s = this.slotOf[verts[k]];
                if (s < 0) continue;
                if (!arr) arr = new Float32Array(n * 3);
                arr[s * 3] = d[k * 3] * ex.scale;
                arr[s * 3 + 1] = d[k * 3 + 1] * ex.scale;
                arr[s * 3 + 2] = d[k * 3 + 2] * ex.scale;
            }
            this.deltas.push(arr);
            if (arr) this.active.push(e);
        }
        const width = 256;
        const height = Math.ceil(n / width);
        this.data = new Float32Array(width * height * 4);
        this.texture = new THREE.DataTexture(this.data, width, height, THREE.RGBAFormat, THREE.FloatType);
        this.texture.minFilter = this.texture.magFilter = THREE.NearestFilter;
        this.texture.generateMipmaps = false;
        this.texture.needsUpdate = true;
        this.count = n;
    }

    update(influences, frame) {
        if (frame === this._frame || !this.texture) return;
        this._frame = frame;
        const out = this.data;
        const n = this.count;
        out.fill(0);
        for (const e of this.active) {
            const w = influences[e];
            if (!w) continue;
            const d = this.deltas[e];
            for (let s = 0; s < n; s++) {
                out[s * 4] += d[s * 3] * w;
                out[s * 4 + 1] += d[s * 3 + 1] * w;
                out[s * 4 + 2] += d[s * 3 + 2] * w;
            }
        }
        this.texture.needsUpdate = true;
    }

    dispose() {
        if (this.texture) this.texture.dispose();
    }
}

// ============================================================ head context

const _contextCache = new WeakMap();

/** Speaker-independent data derived from the asset (cached). */
function assetStatics(asset) {
    let s = _contextCache.get(asset);
    if (s) return s;
    const skinEnd = asset.meta.ranges.head_neck[1];
    const t = asset.sourceTriangles;
    const tris = [];
    for (let i = 0; i < t.length; i += 3) {
        if (t[i] < skinEnd && t[i + 1] < skinEnd && t[i + 2] < skinEnd) tris.push(t[i], t[i + 1], t[i + 2]);
    }
    const g = asset.sourcePositions;
    const genericCm = new Float32Array(skinEnd * 3);
    for (let i = 0; i < skinEnd * 3; i++) genericCm[i] = g[i] / CM;
    // Lid margins: lash card vertices coincide with skin vertices at the root.
    const lids = [];
    for (const key of ['eyelashes_left', 'eyelashes_right']) {
        const [a, b] = asset.meta.ranges[key];
        const roots = [];
        const tips = [];
        for (let v = a; v < b; v++) {
            const x = g[v * 3], y = g[v * 3 + 1], z = g[v * 3 + 2];
            let best = -1, bestD = 2.5e-9;
            for (let s = 0; s < 9409; s++) {
                const dx = g[s * 3] - x, dy = g[s * 3 + 1] - y, dz = g[s * 3 + 2] - z;
                const d = dx * dx + dy * dy + dz * dz;
                if (d < bestD) { bestD = d; best = s; }
            }
            if (best >= 0) roots.push(best); else tips.push(v);
        }
        lids.push({ roots: [...new Set(roots)], tips });
    }
    s = { skinEnd, triangles: new Uint32Array(tris), genericCm, lids };
    _contextCache.set(asset, s);
    return s;
}

class SkinGrid {
    constructor(baked, count, cell) {
        let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (let i = 0; i < count; i++) {
            const x = baked[i * 3], y = baked[i * 3 + 1], z = baked[i * 3 + 2];
            if (x < minX) minX = x; if (x > maxX) maxX = x;
            if (y < minY) minY = y; if (y > maxY) maxY = y;
            if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
        }
        this.cell = cell;
        this.ox = minX - cell; this.oy = minY - cell; this.oz = minZ - cell;
        this.nx = Math.ceil((maxX - minX) / cell) + 3;
        this.ny = Math.ceil((maxY - minY) / cell) + 3;
        this.nz = Math.ceil((maxZ - minZ) / cell) + 3;
        const ncell = this.nx * this.ny * this.nz;
        const start = new Int32Array(ncell + 1);
        const cellOf = new Int32Array(count);
        for (let i = 0; i < count; i++) {
            const c = this.cellIndex(baked[i * 3], baked[i * 3 + 1], baked[i * 3 + 2]);
            cellOf[i] = c;
            start[c + 1]++;
        }
        for (let c = 0; c < ncell; c++) start[c + 1] += start[c];
        const fill = start.slice(0, ncell);
        const items = new Int32Array(count);
        for (let i = 0; i < count; i++) items[fill[cellOf[i]]++] = i;
        this.start = start;
        this.items = items;
        this.pos = baked;
        // Lazy voxel cache (3 mm) of nearest-vertex answers: strands query
        // the same neighbourhoods over and over.
        this.vc = 0.003;
        this.vnx = Math.ceil(this.nx * cell / this.vc);
        this.vny = Math.ceil(this.ny * cell / this.vc);
        this.vnz = Math.ceil(this.nz * cell / this.vc);
        this.cache = new Int32Array(this.vnx * this.vny * this.vnz).fill(-2);
    }

    nearestCached(x, y, z) {
        const i = Math.floor((x - this.ox) / this.vc), j = Math.floor((y - this.oy) / this.vc), k = Math.floor((z - this.oz) / this.vc);
        if (i < 0 || j < 0 || k < 0 || i >= this.vnx || j >= this.vny || k >= this.vnz) return -1;
        const c = (k * this.vny + j) * this.vnx + i;
        let v = this.cache[c];
        if (v === -2) {
            v = this.nearest(this.ox + (i + 0.5) * this.vc, this.oy + (j + 0.5) * this.vc, this.oz + (k + 0.5) * this.vc);
            this.cache[c] = v;
        }
        return v;
    }

    cellIndex(x, y, z) {
        const i = Math.min(this.nx - 1, Math.max(0, Math.floor((x - this.ox) / this.cell)));
        const j = Math.min(this.ny - 1, Math.max(0, Math.floor((y - this.oy) / this.cell)));
        const k = Math.min(this.nz - 1, Math.max(0, Math.floor((z - this.oz) / this.cell)));
        return (k * this.ny + j) * this.nx + i;
    }

    nearest(x, y, z) {
        const ci = Math.floor((x - this.ox) / this.cell);
        const cj = Math.floor((y - this.oy) / this.cell);
        const ck = Math.floor((z - this.oz) / this.cell);
        let best = -1, bestD = Infinity;
        const p = this.pos;
        for (let k = ck - 1; k <= ck + 1; k++) {
            if (k < 0 || k >= this.nz) continue;
            for (let j = cj - 1; j <= cj + 1; j++) {
                if (j < 0 || j >= this.ny) continue;
                const row = (k * this.ny + j) * this.nx;
                for (let i = ci - 1; i <= ci + 1; i++) {
                    if (i < 0 || i >= this.nx) continue;
                    const c = row + i;
                    for (let q = this.start[c], e = this.start[c + 1]; q < e; q++) {
                        const v = this.items[q];
                        const dx = p[v * 3] - x, dy = p[v * 3 + 1] - y, dz = p[v * 3 + 2] - z;
                        const d = dx * dx + dy * dy + dz * dz;
                        if (d < bestD) { bestD = d; best = v; }
                    }
                }
            }
        }
        return best;
    }
}

/**
 * Collects what groom generation needs from the baked head: baked positions /
 * normals (metres), generic positions (cm) for field evaluation, skin
 * triangles with areas, a nearest-vertex grid for surface collision, a
 * fitted skull ellipsoid and the eyeball centres.
 */
export function buildHeadContext(asset, baked, bakedNormals) {
    const st = assetStatics(asset);
    const { skinEnd, triangles, genericCm } = st;
    const triCount = triangles.length / 3;
    const triArea = new Float32Array(triCount);
    for (let i = 0; i < triCount; i++) {
        const a = triangles[i * 3] * 3, b = triangles[i * 3 + 1] * 3, c = triangles[i * 3 + 2] * 3;
        const e1x = baked[b] - baked[a], e1y = baked[b + 1] - baked[a + 1], e1z = baked[b + 2] - baked[a + 2];
        const e2x = baked[c] - baked[a], e2y = baked[c + 1] - baked[a + 1], e2z = baked[c + 2] - baked[a + 2];
        const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
        triArea[i] = 0.5 * Math.sqrt(nx * nx + ny * ny + nz * nz);
    }
    // Skull ellipsoid from scalp vertices.
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let v = 0; v < skinEnd; v++) {
        const gx = genericCm[v * 3], gy = genericCm[v * 3 + 1], gz = genericCm[v * 3 + 2];
        if (scalpField(gx, gy, gz) < 0.35 || gy < 2) continue;
        const x = baked[v * 3], y = baked[v * 3 + 1], z = baked[v * 3 + 2];
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minY = Math.min(minY, y); maxY = Math.max(maxY, y);
        minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
    }
    const centre = new THREE.Vector3((minX + maxX) / 2, minY + (maxY - minY) * 0.12, (minZ + maxZ) / 2);
    const radii = new THREE.Vector3((maxX - minX) / 2, maxY - centre.y, (maxZ - minZ) / 2);
    const r = asset.meta.ranges;
    const eyeCentre = key => {
        const [a, b] = r[key];
        const c = new THREE.Vector3();
        for (let i = a; i < b; i++) c.x += baked[i * 3], c.y += baked[i * 3 + 1], c.z += baked[i * 3 + 2];
        return c.multiplyScalar(1 / (b - a));
    };
    return {
        asset, baked, bakedNormals, genericCm, skinEnd, triangles, triArea, statics: st,
        grid: new SkinGrid(baked, skinEnd, 0.009),
        skull: { centre, radii },
        eyes: [eyeCentre('eyeball_left'), eyeCentre('eyeball_right')]
    };
}

/** Projects point (arr, o) to the band [minH, maxH] above the skin. Returns height. */
function skinCollide(ctx, arr, o, minH, maxH) {
    const v = ctx.grid.nearestCached(arr[o], arr[o + 1], arr[o + 2]);
    if (v < 0) return Infinity;
    const b = ctx.baked, n = ctx.bakedNormals, k = v * 3;
    const h = (arr[o] - b[k]) * n[k] + (arr[o + 1] - b[k + 1]) * n[k + 1] + (arr[o + 2] - b[k + 2]) * n[k + 2];
    let d = 0;
    if (h < minH) d = minH - h;
    else if (h > maxH) d = maxH - h;
    if (d !== 0) {
        arr[o] += n[k] * d;
        arr[o + 1] += n[k + 1] * d;
        arr[o + 2] += n[k + 2] * d;
    }
    return h;
}

function createFaceGuard(headInfo) {
    const eyeY = (headInfo.eyeCentres[0].y + headInfo.eyeCentres[1].y) / 2;
    const half = headInfo.templeHalfWidth + 0.004;
    const top = eyeY + 0.022;
    const chin = eyeY - 0.125;
    // Ear: side hair either tucks behind it or falls just in front of it
    // (guard.tuck, set per lock), instead of hanging over the cheek and ear
    // as a flat panel in three-quarter views.
    const lobes = headInfo.earlobes;
    const earZ = lobes ? (lobes[0].z + lobes[1].z) / 2 : 0.012;
    const lobeY = lobes ? (lobes[0].y + lobes[1].y) / 2 : eyeY - 0.055;
    const earTop = headInfo.earTopY ?? eyeY + 0.004;
    const guard = (arr, o) => {
        const x = arr[o], y = arr[o + 1];
        let z = arr[o + 2];
        if (y < earTop + 0.035 && y > lobeY - 0.07 && Math.abs(x) > half - 0.02) {
            const band = smoothstep(earTop + 0.035, earTop + 0.005, y) * smoothstep(lobeY - 0.07, lobeY - 0.015, y)
                * smoothstep(half - 0.02, half + 0.002, Math.abs(x));
            const zLim = earZ + (guard.tuck ? -0.03 : 0.016);
            if (z > zLim) arr[o + 2] = z = z + (zLim - z) * band;
        }
        if (y > top + 0.004 || y < chin - 0.01 || z < 0.03) return;
        const k = smoothstep(eyeY - 0.045, chin, y);
        // Ramps in below the brow line so fringes stay and strands bend
        // smoothly round the face instead of jumping.
        const ramp = smoothstep(top + 0.004, top - 0.03, y);
        const w = half * (1 - 0.32 * k) * ramp;
        if (Math.abs(x) < w) arr[o] = (x < 0 ? -1 : 1) * w;
        // Beside the face the curtain stays behind the cheek plane so it never
        // hides the profile in three-quarter views.
        const zMax = 0.075 - 0.035 * ramp;
        if (Math.abs(arr[o]) < half + 0.03 && z > zMax) arr[o + 2] = z + (zMax - z) * ramp;
    };
    guard.tuck = false;
    return guard;
}

// ================================================================ sampling

/**
 * Scatters roots over skin triangles. `vertexDensity(gx, gy, gz)` is the
 * coarse bound (evaluated per vertex, max per triangle); `exact(gx, gy, gz)`
 * (optional) refines each sample by rejection. Returns typed arrays.
 */
function scatterRoots(ctx, rng, vertexDensity, exact, targetCount) {
    const { triangles, triArea, genericCm, skinEnd } = ctx;
    const vd = new Float32Array(skinEnd);
    for (let v = 0; v < skinEnd; v++) vd[v] = Math.max(0, vertexDensity(genericCm[v * 3], genericCm[v * 3 + 1], genericCm[v * 3 + 2]));
    const triCount = triangles.length / 3;
    const cdf = new Float32Array(triCount);
    const triMax = new Float32Array(triCount);
    let acc = 0;
    for (let i = 0; i < triCount; i++) {
        const m = Math.max(vd[triangles[i * 3]], vd[triangles[i * 3 + 1]], vd[triangles[i * 3 + 2]]);
        triMax[i] = m;
        acc += triArea[i] * m;
        cdf[i] = acc;
    }
    const tri = new Int32Array(targetCount);
    const bary = new Float32Array(targetCount * 3);
    const dens = new Float32Array(targetCount);
    if (acc <= 0) return { count: 0, tri, bary, dens, vd };
    let count = 0;
    let attempts = 0;
    const maxAttempts = targetCount * 6;
    while (count < targetCount && attempts < maxAttempts) {
        attempts++;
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
        let d = vd[i0] * w + vd[i1] * u + vd[i2] * v;
        if (exact) {
            const gx = genericCm[i0 * 3] * w + genericCm[i1 * 3] * u + genericCm[i2 * 3] * v;
            const gy = genericCm[i0 * 3 + 1] * w + genericCm[i1 * 3 + 1] * u + genericCm[i2 * 3 + 1] * v;
            const gz = genericCm[i0 * 3 + 2] * w + genericCm[i1 * 3 + 2] * u + genericCm[i2 * 3 + 2] * v;
            d = exact(gx, gy, gz);
        }
        if (rng() * triMax[lo] > d) continue;
        tri[count] = lo;
        bary[count * 3] = w; bary[count * 3 + 1] = u; bary[count * 3 + 2] = v;
        dens[count] = triMax[lo] > 0 ? Math.min(1, d) : 0;
        count++;
    }
    return { count, tri, bary, dens, vd };
}

/** Root anchor: position / normal (baked, m) and generic position (cm). */
function anchorAt(ctx, roots, k, out) {
    const t = roots.tri[k] * 3;
    const tr = ctx.triangles;
    const i0 = tr[t], i1 = tr[t + 1], i2 = tr[t + 2];
    const w0 = roots.bary[k * 3], w1 = roots.bary[k * 3 + 1], w2 = roots.bary[k * 3 + 2];
    const b = ctx.baked, n = ctx.bakedNormals, g = ctx.genericCm;
    for (let c = 0; c < 3; c++) {
        out.p[c] = b[i0 * 3 + c] * w0 + b[i1 * 3 + c] * w1 + b[i2 * 3 + c] * w2;
        out.n[c] = n[i0 * 3 + c] * w0 + n[i1 * 3 + c] * w1 + n[i2 * 3 + c] * w2;
        out.g[c] = g[i0 * 3 + c] * w0 + g[i1 * 3 + c] * w1 + g[i2 * 3 + c] * w2;
    }
    const l = len3(out.n[0], out.n[1], out.n[2]) || 1;
    out.n[0] /= l; out.n[1] /= l; out.n[2] /= l;
    out.i0 = i0; out.i1 = i1; out.i2 = i2; out.w0 = w0; out.w1 = w1; out.w2 = w2;
    return out;
}

function makeAnchor() {
    return { p: new Float64Array(3), n: new Float64Array(3), g: new Float64Array(3), i0: 0, i1: 0, i2: 0, w0: 0, w1: 0, w2: 0 };
}

// ============================================================ level of detail

/**
 * Hair quality tiers. Strands are drawn as a uniform random prefix (see
 * StrandBuffer.shuffleForLod), so switching tier is a draw-range and uniform
 * change, no rebuild. Fewer strands are compensated with wider ribbons, less
 * sub-pixel fading and a denser scalp cap so the hair stays full and opaque.
 */
export const HAIR_TIERS = ['high', 'medium', 'low'];
const LOD_FRACTIONS = {
    // (shadow: the strand prefix drawn into the shadow map, at every tier.)
    scalp: { high: 1, medium: 0.58, low: 0.33, shadow: 0.2 },
    facial: { high: 1, medium: 0.62, low: 0.4, shadow: 0.25 }
};
const LOD_COMPENSATION = {
    high: { width: 1, cov: 1, opacity: 1, cap: 1 },
    medium: { width: 1.28, cov: 0.75, opacity: 1.05, cap: 1.04 },
    low: { width: 1.7, cov: 0.55, opacity: 1.1, cap: 1.1 },
    shadow: { width: 2.2 }
};
// Strand subset that casts the key light's (wide, soft) shadow.
const SHADOW_TIER = 'shadow';

// ============================================================ strand buffer

// Typed-array pools per groom kind, reused across speaker rebuilds, so a cut
// does not allocate and garbage-collect tens of megabytes. Geometries view
// these arrays without copying: a built groom must be uploaded to the GPU
// (the renderer's offscreen warm-up) before the next build of the same kind
// starts, and must not be re-uploaded from CPU data afterwards.
const _pools = new Map();
function pooled(kind, name, Type, length) {
    let pool = _pools.get(kind);
    if (!pool) _pools.set(kind, pool = {});
    let arr = pool[name];
    if (!arr || arr.length < length) pool[name] = arr = new Type(Math.ceil(length * 1.15));
    return arr;
}

class StrandBuffer {
    constructor(maxPoints, morph = null, kind = null) {
        const nv = maxPoints * 2;
        const alloc = (name, Type, length) => kind ? pooled(kind, name, Type, length) : new Type(length);
        this.pos = alloc('pos', Float32Array, nv * 3);
        this.tan = alloc('tan', Int8Array, nv * 4);
        this.nrm = alloc('nrm', Int8Array, nv * 4);
        this.hair = alloc('hair', Float32Array, nv * 4);
        this.hair2 = alloc('hair2', Uint8Array, nv * 4);
        this.index = alloc('index', Uint32Array, maxPoints * 6);
        this.strandIndex = alloc('strandIndex', Uint32Array, (maxPoints >> 1) + 1);   // first index of each strand
        this.ns = 0;
        this.alloc = alloc;
        this.morph = morph;
        if (morph) {
            this.anchor = alloc('anchor', Uint16Array, nv * 4);
            this.anchorW = alloc('anchorW', Float32Array, nv * 4);
        }
        this.nv = 0;
        this.ni = 0;
        this.maxPoints = maxPoints;
    }

    /**
     * pts: Float32Array of xyz, count points. n: root normal (array-like).
     * anchors: optional {s:[4 slots], w:[4 weights], tipSlot, tipReach}.
     */
    add(pts, count, n, rnd, width, white, opacity, anchors, lock = 0.5, occ = 1) {
        if (count < 2 || this.nv / 2 + count > this.maxPoints) return;
        this.strandIndex[this.ns++] = this.ni;
        const base = this.nv;
        const P = this.pos, T = this.tan, N = this.nrm, A = this.hair, B = this.hair2, ix = this.index;
        const n0 = n[0] * 127, n1 = n[1] * 127, n2 = n[2] * 127;
        const wq = white * 255, oq = opacity * 255, lq = lock * 255, cq = occ * 255;
        // t runs along the arc length (strands may be refined unevenly).
        let total = 0;
        for (let i = 1; i < count; i++) total += len3(pts[i * 3] - pts[i * 3 - 3], pts[i * 3 + 1] - pts[i * 3 - 2], pts[i * 3 + 2] - pts[i * 3 - 1]);
        const inv = total > 1e-9 ? 1 / total : 0;
        let arc = 0;
        for (let i = 0; i < count; i++) {
            const a = (i > 0 ? i - 1 : 0) * 3, b = (i < count - 1 ? i + 1 : count - 1) * 3;
            let tx = pts[b] - pts[a], ty = pts[b + 1] - pts[a + 1], tz = pts[b + 2] - pts[a + 2];
            const tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
            if (tl < 1e-9) { tx = n[0]; ty = n[1]; tz = n[2]; } else { const k = 127 / tl; tx *= k; ty *= k; tz *= k; }
            if (i > 0) arc += len3(pts[i * 3] - pts[i * 3 - 3], pts[i * 3 + 1] - pts[i * 3 - 2], pts[i * 3 + 2] - pts[i * 3 - 1]);
            const t = inv ? arc * inv : i / (count - 1);
            const v = this.nv;
            this.nv += 2;
            const px = pts[i * 3], py = pts[i * 3 + 1], pz = pts[i * 3 + 2];
            P[v * 3] = px; P[v * 3 + 1] = py; P[v * 3 + 2] = pz;
            P[v * 3 + 3] = px; P[v * 3 + 4] = py; P[v * 3 + 5] = pz;
            const q = v * 4;
            T[q] = tx; T[q + 1] = ty; T[q + 2] = tz; T[q + 4] = tx; T[q + 5] = ty; T[q + 6] = tz;
            N[q] = n0; N[q + 1] = n1; N[q + 2] = n2; N[q + 4] = n0; N[q + 5] = n1; N[q + 6] = n2;
            A[q] = -1; A[q + 1] = t; A[q + 2] = rnd; A[q + 3] = width;
            A[q + 4] = 1; A[q + 5] = t; A[q + 6] = rnd; A[q + 7] = width;
            B[q] = cq; B[q + 1] = wq; B[q + 2] = oq; B[q + 3] = lq;
            B[q + 4] = cq; B[q + 5] = wq; B[q + 6] = oq; B[q + 7] = lq;
            if (anchors) {
                for (let side = 0; side < 2; side++) {
                    const r = q + side * 4;
                    for (let c = 0; c < 4; c++) this.anchor[r + c] = anchors.s[c];
                    if (anchors.tipReach) {
                        const sr = Math.min(2.5, t / anchors.tipReach);
                        for (let c = 0; c < 3; c++) this.anchorW[r + c] = anchors.w[c] * (1 - sr);
                        this.anchorW[r + 3] = sr;
                    } else {
                        for (let c = 0; c < 4; c++) this.anchorW[r + c] = anchors.w[c];
                    }
                }
            }
            if (i > 0) {
                const k = base + (i - 1) * 2;
                const j = this.ni;
                ix[j] = k; ix[j + 1] = k + 1; ix[j + 2] = k + 2;
                ix[j + 3] = k + 1; ix[j + 4] = k + 3; ix[j + 5] = k + 2;
                this.ni += 6;
            }
        }
    }

    /**
     * Level of detail without a rebuild: rewrites the index buffer in a
     * seeded random strand order, so any prefix is a uniform subset of the
     * groom, and returns the index counts that end each tier's prefix (used
     * as draw ranges). Strand vertices stay where they are.
     */
    shuffleForLod(seed, fractions) {
        const ns = this.ns, ni = this.ni;
        const counts = {};
        if (!ns) return counts;
        const order = this.alloc('lodOrder', Uint32Array, this.strandIndex.length);
        for (let i = 0; i < ns; i++) order[i] = i;
        const rng = mulberry32(seed);
        for (let i = ns - 1; i > 0; i--) {
            const j = Math.floor(rng() * (i + 1));
            const t = order[i]; order[i] = order[j]; order[j] = t;
        }
        const src = this.index;
        const dst = this.alloc('lodIndex', Uint32Array, src.length);
        const marks = Object.entries(fractions).map(([tier, f]) => [tier, Math.max(1, Math.round(ns * f))]);
        let w = 0;
        for (let r = 0; r < ns; r++) {
            const sIdx = order[r];
            const a = this.strandIndex[sIdx], b = sIdx + 1 < ns ? this.strandIndex[sIdx + 1] : ni;
            dst.set(src.subarray(a, b), w);
            w += b - a;
            for (const [tier, n] of marks) if (n === r + 1) counts[tier] = w;
        }
        // Swap buffers: the shuffled order becomes the geometry's index.
        this.lodIndex = dst;
        return counts;
    }

    toGeometry() {
        if (!this.nv) return null;
        const nv = this.nv;
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(this.pos.subarray(0, nv * 3), 3));
        g.setAttribute('normal', new THREE.BufferAttribute(this.nrm.subarray(0, nv * 4), 4, true));
        g.setAttribute('aTangent', new THREE.BufferAttribute(this.tan.subarray(0, nv * 4), 4, true));
        g.setAttribute('aHair', new THREE.BufferAttribute(this.hair.subarray(0, nv * 4), 4));
        g.setAttribute('aHair2', new THREE.BufferAttribute(this.hair2.subarray(0, nv * 4), 4, true));
        if (this.morph) {
            g.setAttribute('aAnchor', new THREE.BufferAttribute(this.anchor.subarray(0, nv * 4), 4));
            g.setAttribute('aAnchorW', new THREE.BufferAttribute(this.anchorW.subarray(0, nv * 4), 4));
        }
        g.setIndex(new THREE.BufferAttribute((this.lodIndex || this.index).subarray(0, this.ni), 1));
        // Fixed bound around the head and shoulders (avoids a pass over the data).
        g.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, -0.05, 0), 0.45);
        return g;
    }

    /**
     * Self-shadowing: density voxel grid of the groom, then for each point the
     * accumulated density towards the outside (radial from `centre`, biased
     * upwards towards the key light) gives an occlusion factor.
     */
    bakeOcclusion(centre, strength, floor = 0.3) {
        const it = this.bakeOcclusionStages(centre, strength, floor, Infinity);
        while (!it.next().done);
    }

    /**
     * bakeOcclusion as a generator yielding every ~sliceMs of work. `others`:
     * further buffers of the same groom (split by material) that share the
     * density grid and are baked with it.
     */
    *bakeOcclusionStages(centre, strength, floor = 0.3, sliceMs = Infinity, others = [], start = 1) {
        const bufs = [this, ...others].filter(b => b.nv);
        if (!bufs.length) return;
        let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (const b of bufs) {
            const P = b.pos;
            for (let v = 0; v < b.nv; v += 2) {
                const x = P[v * 3], y = P[v * 3 + 1], z = P[v * 3 + 2];
                if (x < minX) minX = x; if (x > maxX) maxX = x;
                if (y < minY) minY = y; if (y > maxY) maxY = y;
                if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
            }
        }
        const ext = Math.max(maxX - minX, maxY - minY, maxZ - minZ, 1e-3);
        const cell = Math.max(0.0025, ext / 56);
        const nx = Math.ceil((maxX - minX) / cell) + 2, ny = Math.ceil((maxY - minY) / cell) + 2, nz = Math.ceil((maxZ - minZ) / cell) + 2;
        const grid = new Float32Array(nx * ny * nz);
        const ic = 1 / cell;
        for (const b of bufs) {
            const P = b.pos, H = b.hair;
            for (let v = 0; v < b.nv; v += 2) {
                const i = ((P[v * 3] - minX) * ic) | 0, j = ((P[v * 3 + 1] - minY) * ic) | 0, k = ((P[v * 3 + 2] - minZ) * ic) | 0;
                grid[(k * ny + j) * nx + i] += H[v * 4 + 3];
            }
        }
        let sum = 0, occupied = 0;
        for (let c = 0; c < grid.length; c++) if (grid[c] > 0) { sum += grid[c]; occupied++; }
        const mean = occupied ? sum / occupied : 1;
        const k0 = strength / mean;
        const steps = 6;
        const cx = centre.x, cy = centre.y - 0.03, cz = centre.z;
        let sliceStart = performance.now();
        for (const b of bufs) {
            const P = b.pos, B = b.hair2;
            for (let v = 0; v < b.nv; v += 2) {
                if ((v & 4095) === 4094 && performance.now() - sliceStart > sliceMs) {
                    yield;
                    sliceStart = performance.now();
                }
                const x = P[v * 3] - minX, y = P[v * 3 + 1] - minY, z = P[v * 3 + 2] - minZ;
                let dx = P[v * 3] - cx, dy = P[v * 3 + 1] - cy, dz = P[v * 3 + 2] - cz;
                const l = cell * 0.95 / (Math.sqrt(dx * dx + dy * dy + dz * dz) || 1);
                dx *= l; dy *= l; dz *= l;
                let acc = 0;
                // (start > 1: a strand's own thin layer does not shadow it;
                // short crops lie within a cell of the scalp, where counting
                // the layer itself turns dense short sides into a flat dark
                // patch.)
                for (let s = 1; s <= steps; s++) {
                    const sd = s + start - 1;
                    const fx = (x + dx * sd) * ic, fy = (y + dy * sd) * ic, fz = (z + dz * sd) * ic;
                    if (fx < 0 || fy < 0 || fz < 0 || fx >= nx || fy >= ny || fz >= nz) break;
                    acc += grid[((fz | 0) * ny + (fy | 0)) * nx + (fx | 0)];
                }
                // (Multiplies the strand's own starting occlusion, see add().)
                const occ = (floor + (1 - floor) * Math.exp(-acc * k0)) * B[v * 4] / 255;
                const q = Math.round(occ * 255);
                B[v * 4] = q;
                B[v * 4 + 4] = q;
            }
        }
    }
}

// ============================================================ scalp styles

// Lengths in cm per region: front (top front), top, side, back, nape.
// end: long styles give the hanging end height (generic cm) instead.
const STYLE_RECIPES = {
    buzz: { front: 0.75, top: 0.7, side: 0.5, back: 0.5, nape: 0.32, vol: 0.12, lift: 0.3, stiff: 0.6, clump: 0.05, count: 80000 },
    crew: { front: 2.4, top: 2.0, side: 0.85, back: 0.75, nape: 0.4, vol: 0.4, lift: 0.3, stiff: 0.5, clump: 0.18, count: 48000 },
    short_side: { front: 4.4, top: 3.6, side: 1.1, back: 1.05, nape: 0.55, vol: 0.75, lift: 0.32, stiff: 0.45, clump: 0.28, count: 46000 },
    side_part: { front: 5.6, top: 4.8, side: 1.5, back: 1.4, nape: 0.7, vol: 0.9, lift: 0.3, stiff: 0.42, clump: 0.32, count: 46000 },
    swept: { front: 6.0, top: 5.0, side: 1.8, back: 1.6, nape: 0.8, vol: 0.95, lift: 0.34, stiff: 0.42, clump: 0.34, count: 46000 },
    medium: { front: 7.0, top: 6.5, side: 3.2, back: 3.8, nape: 2.6, vol: 1.1, lift: 0.3, stiff: 0.38, clump: 0.36, count: 46000 },
    receding: { front: 3.6, top: 3.2, side: 1.1, back: 1.05, nape: 0.55, vol: 0.6, lift: 0.3, stiff: 0.45, clump: 0.26, count: 42000 },
    bald_fringe: { front: 0.9, top: 0.9, side: 0.9, back: 0.9, nape: 0.55, vol: 0.2, lift: 0.14, stiff: 0.5, clump: 0.1, count: 26000 },
    pixie: { front: 6.0, top: 5.5, side: 3.0, back: 3.0, nape: 2.0, vol: 1.1, lift: 0.3, stiff: 0.38, clump: 0.38, count: 46000 },
    bob: { end: -6.5, vol: 0.45, lift: 0.15, stiff: 0.32, clump: 0.28, count: 58000, curlUnder: 1 },
    shoulder: { end: -17, vol: 0.36, lift: 0.12, stiff: 0.32, clump: 0.36, count: 49000, curlUnder: 0.4 },
    long: { end: -25, vol: 0.34, lift: 0.11, stiff: 0.32, clump: 0.36, count: 54000, curlUnder: 0.2 },
    updo: { gather: [0, 9.6, -9.4], vol: 0.55, lift: 0.15, stiff: 0.5, clump: 0.55, count: 38000 },
    ponytail: { gather: [0, 7.4, -9.6], vol: 0.5, lift: 0.14, stiff: 0.5, clump: 0.55, count: 38000 }
};

const LONG_STYLES = new Set(['bob', 'shoulder', 'long']);
const GATHER_STYLES = new Set(['updo', 'ponytail']);

/** Root scatter weight over the top for gathered styles (see makeScalpDensity). */
function gatherRootK(y, z) {
    return 1 - 0.3 * smoothstep(9.5, 12.5, y) * smoothstep(-6.0, 2.0, z);
}

/** Exact scalp root density (generic cm) for a persona. */
function makeScalpDensity(persona) {
    const hair = persona.hair;
    const style = hair.style;
    const hl = hair.hairline || {};
    const rec = Math.max(hair.recession || 0, style === 'receding' ? 0.5 : 0);
    const frontRec = (hl.front || 0) * rec;
    const templeRec = (hl.temple || 0) * Math.max(rec, 0.35);
    const crown = (hl.crown || 0) * rec;
    const diffuse = (hl.diffuse || 0) * rec + (hair.topThin || 0);
    const peak = hl.peak || 0;
    const irregular = hl.irregular ?? 0.7;
    const seed = (persona.seed % 1000) * 0.37;
    const ps = hair.partSide || 1;
    const partX = (hair.pattern === 'part' ? hair.partOffset * ps : ps * (hair.partOffset || 3));
    const partGap = hair.partGap || 0;
    const hasPart = ['side', 'part'].includes(hair.pattern) && !GATHER_STYLES.has(style);
    const whorl = hair.whorl || [1, 0];
    const earCut = !LONG_STYLES.has(style);
    // (Gathered hair shows its whole hairline: a denser band of baby hairs.)
    const gathered = GATHER_STYLES.has(style);
    // (A real hairline is a soft gradient of short, fine hairs in front of
    // the dense mass, not a line where the mass starts.)
    const babyBand = gathered ? 0.2 : LONG_STYLES.has(style) || style === 'pixie' ? 0.16 : 0.11;
    const longFall = LONG_STYLES.has(style);
    const field = earCut ? scalpFieldEar : scalpField;
    return (x, y, z) => {
        const f0 = field(x, y, z);
        if (f0 <= 0.15) return 0;
        const at = Math.abs(Math.atan2(x, z - 2.0));
        // Hairline displacement (cm up/back): frontal + temple recession,
        // widow's peak, irregular edge.
        let shift = frontRec * 3.2 * smoothstep(1.05, 0.15, at);
        shift += templeRec * 2.6 * Math.exp(-Math.pow((at - 0.55) / 0.2, 2));
        // (A soft, broad widow's peak: a narrow one reads as a painted notch.)
        shift -= peak * 0.45 * (1 - Math.min(1, frontRec * 1.5)) * Math.exp(-Math.pow(at / 0.2, 2));
        shift += irregular * (noise3(x * 0.8 + seed, y * 0.8, z * 0.8) * 0.45 + noise3(x * 2.6, y * 2.6 + seed, z * 2.6) * 0.32
            + noise3(x * 6.3 + seed, y * 6.3, z * 6.3) * 0.22);
        // (Around the ears: a finer, stronger wobble, so the edge of a short
        // cut is an irregular soft hairline, not a clipped curve.)
        if (earCut) {
            const at2 = smoothstep(1.15, 1.5, at) * smoothstep(2.6, 2.2, at);
            if (at2 > 0) shift += at2 * (0.35 * noise3(x * 3.7 + seed, y * 3.7, z * 3.7 + 1.3) + 0.2 * noise3(x * 9.1, y * 9.1 + seed, z * 9.1));
        }
        const f = f0 - shift / 3.0;
        // Soft hairline ramp (~1.7 cm wide) plus a sparse band of baby hairs
        // in front of it (low density: grown as fine, short vellus hairs).
        let d = smoothstep(0.35, 1.0, f) + babyBand * smoothstep(0.2, 0.36, f) * (1 - smoothstep(0.42, 0.62, f));
        if (d <= 0) return 0;
        // Fine-scale patchiness so edges break up instead of forming a line.
        d *= 1 - (1 - d) * 0.6 * (0.5 + 0.5 * noise3(x * 4.1 + seed, y * 4.1, z * 4.1));
        // Temples: thinner, slightly see-through growth. (Hanging styles fall
        // over the temples: thinning there opened bare patches beside the
        // fringe or the face-framing locks.)
        d *= 1 - (longFall ? 0.15 : 0.4) * Math.exp(-Math.pow((at - 0.92) / 0.3, 2)) * smoothstep(10.5, 6.0, y) * (1 - 0.35 * d);
        // Crown (vertex) thinning around the whorl.
        if (crown > 0) {
            const cr = len3(x - ps * whorl[0], (y - 12.4) * 0.85, z + 3.4 - whorl[1]);
            d *= 1 - Math.min(0.97, crown * 1.05) * Math.exp(-Math.pow(cr / (2.6 + crown * 2.2), 2));
        }
        // Diffuse thinning over the top.
        if (diffuse > 0) d *= 1 - Math.min(0.85, diffuse) * smoothstep(8.0, 11.5, y) * (0.75 + 0.25 * noise3(x * 1.3, y * 1.3, z * 1.3 + seed));
        if (style === 'bald_fringe') {
            // Horseshoe: sides and back below the parietal ridge.
            d *= smoothstep(9.6 + whorl[1] * 0.3 + noise3(x * 0.9, z * 0.9, seed) * 0.6, 6.4, y) * smoothstep(0.8, 1.4, at);
        }
        if (style === 'bald') return 0;
        // Gathered hair: every strand from the front crosses the top on its
        // way to the knot, so fewer roots are needed there; the roots go to
        // the temples and sides, where pulled-back hair otherwise thins out
        // over the undercoat.
        if (gathered) d *= gatherRootK(y, z);
        // Parting: a narrow sparse line from the front hairline to the crown.
        if (hasPart && partGap > 0) {
            const along = smoothstep(-3.5, 0.0, z) * smoothstep(8.0, 10.0, y);
            d *= 1 - partGap * 0.85 * along * Math.exp(-Math.pow((x - partX) / 0.28, 2));
        }
        return d;
    };
}

/** Desired comb direction for a root (writes normalised tangent into out). */
function combDirection(rec, persona, g, n, out) {
    const hair = persona.hair;
    const ps = hair.partSide || 1;
    const pattern = rec.gather ? 'gather' : hair.pattern || 'side';
    const topW = smoothstep(6.5, 10.0, g[1]);
    const frontW = smoothstep(3.0, 8.0, g[2]);
    const sx = Math.sign(g[0]) || 1;
    let dx = 0, dy = -1, dz = -0.3;
    const sideX = sx * 0.12, sideY = -1, sideZ = -0.45;
    switch (pattern) {
        case 'side': {
            const partX = ps * (hair.partOffset || 3);
            const big = (g[0] - partX) * ps < 0;
            let tx, ty, tz;
            if (big) { tx = -ps * (0.65 + 0.4 * frontW); ty = 0.1 + 0.3 * frontW; tz = -0.75 + 0.45 * frontW; }
            else { tx = ps * 0.55; ty = -0.45; tz = -0.55; }
            dx = tx * topW + sideX * (1 - topW); dy = ty * topW + sideY * (1 - topW); dz = tz * topW + sideZ * (1 - topW);
            break;
        }
        case 'back': {
            dx = sx * 0.08 * topW + sideX * 0.6 * (1 - topW);
            dy = 0.2 * topW - 0.75 * (1 - topW);
            dz = -1;
            break;
        }
        case 'crew': {
            const w = hair.whorl || [1, 0];
            const rx = g[0] - ps * w[0], rz = g[2] + 3.5 - w[1];
            dx = rx * 0.15 * topW + sideX * (1 - topW);
            dy = (0.15 + 0.5 * frontW) * topW + sideY * (1 - topW);
            dz = (rz > 0 ? 0.55 : -0.5) * topW * (1 - frontW * 0.7) + sideZ * (1 - topW);
            break;
        }
        case 'whorl': {
            const w = hair.whorl || [1, 0];
            const rx = g[0] - ps * w[0], ry = g[1] - 12.6, rz = g[2] + 3.6 - w[1];
            dx = rx * topW + sideX * (1 - topW) * 4; dy = ry * 0.3 * topW + sideY * (1 - topW) * 4; dz = rz * topW + sideZ * (1 - topW) * 4;
            break;
        }
        case 'part': {
            const partX = hair.partOffset * ps;
            const away = Math.sign(g[0] - partX) || -ps;
            dx = away * 0.8 * topW + sideX * (1 - topW);
            dy = -0.35 * topW - (1 - topW);
            dz = (-0.45 + 0.1 * frontW) * topW - 0.45 * (1 - topW);
            // Temples / in front of the ear: swept back behind the ear.
            const temple = smoothstep(1.5, 5.0, g[2]) * smoothstep(9.0, 6.0, g[1]) * smoothstep(3.5, 5.5, Math.abs(g[0]));
            // (Hanging styles keep more hair forward at the temples, framing the
            // face like a real fall of hair, instead of sweeping it all back.)
            // (With a fringe the temple hair falls straight down over the
            // temples; swept back it left bare patches beside the fringe.)
            const sweep = rec.end !== undefined ? (hair.fringe ? 0.15 : 0.7) : 1.6;
            dz -= temple * sweep;
            dy += temple * 0.5 * sweep / 1.6;
            if (hair.fringe && frontW > 0.4 && g[1] > 8.0) {
                const fw = smoothstep(0.4, 0.9, frontW);
                dx = dx * (1 - fw) + away * 0.25 * fw;
                dy = dy * (1 - fw) - 0.3 * fw;
                dz = dz * (1 - fw) + 1.0 * fw;
            }
            break;
        }
        case 'gather': {
            dx = rec.gather[0] - g[0]; dy = rec.gather[1] - g[1]; dz = rec.gather[2] - g[2];
            break;
        }
        default:
            break;
    }
    // Low-frequency flow noise: rotate within the tangent plane.
    const nd = dx * n[0] + dy * n[1] + dz * n[2];
    dx -= n[0] * nd; dy -= n[1] * nd; dz -= n[2] * nd;
    let l = len3(dx, dy, dz);
    if (l < 1e-6) { dx = 0; dy = -1; dz = 0; l = 1; }
    dx /= l; dy /= l; dz /= l;
    const seedN = persona.seed % 97;
    // (Gathered hair: enough flow noise that it reads as combed locks, not
    // as a slicked shell.)
    const flow = (pattern === 'gather' ? 0.22 : 0.3) * noise3(g[0] * 0.33 + 7.1, g[1] * 0.33, g[2] * 0.33 + seedN)
        + (pattern === 'gather' ? 0.1 : 0.14) * noise3(g[0] * 1.1 + 2.3, g[1] * 1.1 + seedN, g[2] * 1.1);
    const cx = n[1] * dz - n[2] * dy, cy = n[2] * dx - n[0] * dz, cz = n[0] * dy - n[1] * dx;
    const c = Math.cos(flow), s = Math.sin(flow);
    out[0] = dx * c + cx * s; out[1] = dy * c + cy * s; out[2] = dz * c + cz * s;
    return out;
}

/** Strand length (m) for a root. */
function styleLength(rec, persona, g, p) {
    const lengthScale = persona.hair.lengthScale || 1;
    if (rec.end !== undefined) {
        // Hanging styles: from the root over the skull down to the end height.
        const topW = smoothstep(6.0, 11.0, g[1]);
        let L = (g[1] - rec.end) * 1.04 + 3.8 * topW + 1.2;
        // A-line: slightly longer at the front sides.
        L += smoothstep(-2, 6, g[2]) * 1.2;
        // Fringe: front roots end just above the brows.
        // (Cut in soft, uneven pieces rather than a straight line.)
        if (persona.hair.fringe && g[2] > 5.5 && g[1] > 8.0 && Math.abs(g[0]) < 4.5) {
            const piece = noise3(g[0] * 1.6 + 3.1, g[1] * 0.5, (persona.seed % 53) + 0.5);
            L = Math.min(L, ((g[1] - 7.2) * 1.2 + 2.0) * (0.9 + 0.22 * piece));
        }
        return Math.max(2.5, L) * CM * lengthScale;
    }
    if (rec.gather) {
        const gx = rec.gather[0] * CM, gy = rec.gather[1] * CM, gz = rec.gather[2] * CM;
        return len3(p[0] - gx, p[1] - gy, p[2] - gz) * 1.15;
    }
    // (Wide top-to-side grading: no hard line between the top and the sides.)
    const topW = smoothstep(6.0, 10.6, g[1]);
    const frontW = smoothstep(3.5, 8.5, g[2]) * topW;
    const sideW = smoothstep(3.6, 6.4, Math.abs(g[0])) * (1 - topW);
    const backW = smoothstep(1.0, -5.0, g[2]) * (1 - topW);
    const napeW = smoothstep(3.0, -2.5, g[1]);
    let L = rec.top;
    L += (rec.front - L) * frontW;
    L += (rec.side - L) * sideW;
    L += (rec.back - L) * backW * (1 - sideW * 0.5);
    L += (rec.nape - L) * napeW;
    // Tapered sides: shorter near the ears.
    const ear = Math.exp(-Math.pow((g[1] - 2.5) / 2.5, 2)) * smoothstep(5.0, 6.8, Math.abs(g[0]));
    L *= 1 - 0.35 * ear;
    // Graded fade: around the ears, the sideburns and down the nape the
    // hair shortens towards the hairline (a clipper taper), so the sides
    // thin into skin instead of ending in a uniform band. Pixie cuts taper
    // less (soft, wispy edge).
    const at = Math.abs(Math.atan2(g[0], g[2] - 2.0));
    const fadeZone = smoothstep(1.0, 1.35, at) * (1 - topW);
    if (fadeZone > 0) {
        const up = aboveEarHairline(g[0], g[1], g[2]);
        const keep = persona.hair.style === 'pixie' ? 0.55 : 0.32;
        L *= 1 - fadeZone * (1 - keep) * (1 - smoothstep(0.0, 3.2, up));
    }
    return L * CM * lengthScale;
}

// Scratch arrays for growth (no allocation in the loops).
const _pts = new Float32Array(64 * 3);
const _pts2 = new Float32Array(64 * 3);
const _pts3 = new Float32Array(64 * 3);
const _comb = new Float64Array(3);
const _v3 = new THREE.Vector3();

/** Rotates unit vector v (in place) about unit axis n by angle (tangent-plane turn). */
function rotateInPlane(v, n, angle) {
    const cx = n[1] * v[2] - n[2] * v[1], cy = n[2] * v[0] - n[0] * v[2], cz = n[0] * v[1] - n[1] * v[0];
    const c = Math.cos(angle), s = Math.sin(angle);
    v[0] = v[0] * c + cx * s; v[1] = v[1] * c + cy * s; v[2] = v[2] * c + cz * s;
    return v;
}

/**
 * Smooths a grown strand and subdivides it where it bends sharply.
 * Collision pushes (face, ear, torso) act on the coarse growth points and
 * leave visible polyline kinks; one relaxation pass removes the zigzag,
 * then Catmull-Rom midpoints are inserted only on segments next to a
 * corner sharper than ~17 degrees (at most 6 per strand; straight hanging
 * lengths stay cheap).
 * Works in place on `p` (scratch-sized); returns the new point count.
 */
function refineStrand(p, count, maxCount = 40) {
    if (count < 4) return count;
    // (Budget: at most four inserted points per strand.)
    maxCount = Math.min(maxCount, count + 4);
    // Relaxation (root and first point fixed: they follow the scalp).
    for (let it = 0; it < 2; it++) {
        for (let i = 2; i < count - 1; i++) {
            const o = i * 3;
            for (let c = 0; c < 3; c++) p[o + c] += 0.3 * ((p[o - 3 + c] + p[o + 3 + c]) * 0.5 - p[o + c]);
        }
    }
    const bendAt = (q, n, i) => {
        if (i <= 0 || i >= n - 1) return 0;
        const o = i * 3;
        const ax = q[o] - q[o - 3], ay = q[o + 1] - q[o - 2], az = q[o + 2] - q[o - 1];
        const bx = q[o + 3] - q[o], by = q[o + 4] - q[o + 1], bz = q[o + 5] - q[o + 2];
        const d = (ax * bx + ay * by + az * bz) / ((len3(ax, ay, az) * len3(bx, by, bz)) || 1);
        return 1 - d;     // 1 - cos(angle)
    };
    let n = count;
    for (let pass = 0; pass < 1; pass++) {
        let m = 0, inserted = 0;
        for (let i = 0; i < n - 1; i++) {
            const o = i * 3;
            _pts2[m * 3] = p[o]; _pts2[m * 3 + 1] = p[o + 1]; _pts2[m * 3 + 2] = p[o + 2]; m++;
            const sharp = Math.max(bendAt(p, n, i), bendAt(p, n, i + 1)) > 0.055;
            if (sharp && n + inserted < maxCount) {
                const i0 = Math.max(0, i - 1) * 3, i3 = Math.min(n - 1, i + 2) * 3;
                for (let c = 0; c < 3; c++) {
                    _pts2[m * 3 + c] = 0.5625 * (p[o + c] + p[o + 3 + c]) - 0.0625 * (p[i0 + c] + p[i3 + c]);
                }
                m++; inserted++;
            }
        }
        _pts2[m * 3] = p[(n - 1) * 3]; _pts2[m * 3 + 1] = p[(n - 1) * 3 + 1]; _pts2[m * 3 + 2] = p[(n - 1) * 3 + 2]; m++;
        if (!inserted) break;
        p.set(_pts2.subarray(0, m * 3));
        n = m;
    }
    return n;
}

/**
 * Integrates one strand from a root. Returns the number of points written
 * into `out`. opts: { segs, length, lift, stiff, gravity, wave, wavePhase,
 * minH, vol, layer, maxBand, torso, faceGuard, curlUnder, earY }
 */
function integrateStrand(ctx, a, comb, opts, out) {
    const segs = opts.segs;
    const seg = opts.length / segs;
    const n = a.n;
    let x = a.p[0] + n[0] * 0.0002, y = a.p[1] + n[1] * 0.0002, z = a.p[2] + n[2] * 0.0002;
    out[0] = x; out[1] = y; out[2] = z;
    let dx = n[0] * opts.lift + comb[0] * (1 - opts.lift);
    let dy = n[1] * opts.lift + comb[1] * (1 - opts.lift);
    let dz = n[2] * opts.lift + comb[2] * (1 - opts.lift);
    let l = len3(dx, dy, dz);
    dx /= l; dy /= l; dz /= l;
    // Wave axis: perpendicular to comb in the tangent plane.
    const bx = n[1] * comb[2] - n[2] * comb[1], by = n[2] * comb[0] - n[0] * comb[2], bz = n[0] * comb[1] - n[1] * comb[0];
    const gather = opts.gather;
    for (let i = 1; i <= segs; i++) {
        const t = i / segs;
        const grav = opts.gravity(t);
        let tx = comb[0] * (1 - grav), ty = comb[1] * (1 - grav) - grav, tz = comb[2] * (1 - grav);
        if (gather) {
            tx = gather[0] - x; ty = gather[1] - y; tz = gather[2] - z;
            // At the gather point the ends wrap round the knot (bun mass)
            // instead of overshooting it as spikes.
            const gd = len3(tx, ty, tz);
            if (gd < 0.016) {
                const wr = 1 - gd / 0.016;
                tx = tx * (1 - wr) - (y - gather[1]) * 60 * wr;
                ty = ty * (1 - wr) + (x - gather[0]) * 60 * wr;
                tz = tz * (1 - wr) - 0.4 * wr;
            }
        }
        else if (opts.inward && y < opts.earY + 0.03) {
            // Hanging hair falls close along the head and neck instead of
            // tenting out from the widest part of the skull.
            // Only strands wider than the head are pulled in; then they fall straight.
            const over = Math.abs(x) - 0.07;
            if (over > 0) tx -= Math.sign(x) * opts.inward * smoothstep(0.0, 0.018, over) * smoothstep(opts.earY + 0.03, opts.earY - 0.03, y);
        }
        if (opts.backBias && y < opts.earY) tz -= opts.backBias * smoothstep(opts.earY, opts.earY - 0.06, y);
        if (opts.curlUnder && t > opts.curlStart) {
            // Bob ends turn in towards the neck (a bob from further up, so
            // the ends curve under instead of hanging as a straight cut).
            const k = (t - opts.curlStart) / (1 - opts.curlStart) * opts.curlUnder * opts.curlGain;
            const cx = ctx.skull.centre.x - x, cz = ctx.skull.centre.z + 0.01 - z;
            const cl = len2(cx, cz) || 1;
            tx += cx / cl * k * 0.8; tz += cz / cl * k * 0.8;
        }
        l = len3(tx, ty, tz) || 1;
        tx /= l; ty /= l; tz /= l;
        const st = opts.stiff;
        dx += (tx - dx) * st; dy += (ty - dy) * st; dz += (tz - dz) * st;
        l = len3(dx, dy, dz) || 1;
        dx /= l; dy /= l; dz /= l;
        x += dx * seg; y += dy * seg; z += dz * seg;
        if (opts.wave > 0) {
            // Gentle, irregular wave: a second harmonic and an amplitude that
            // grows towards the ends (no regular sine ribbon).
            const w = (Math.sin(opts.wavePhase + t * opts.waveFreq) + 0.35 * Math.sin(opts.wavePhase * 1.7 + t * opts.waveFreq * 2.3))
                * opts.wave * Math.min(1, t * 3) * (0.55 + 0.6 * t);
            x += bx * w; y += by * w; z += bz * w;
        }
        const o = i * 3;
        out[o] = x; out[o + 1] = y; out[o + 2] = z;
        const band = opts.minH + opts.vol * opts.layer * smoothstep(0.0, 0.3, t);
        const maxH = hangBand(opts, y, band);
        skinCollide(ctx, out, o, band, maxH);
        if (opts.faceGuard) opts.faceGuard(out, o);
        if (opts.torso) drapeTorso(opts.torso, out, o);
        x = out[o]; y = out[o + 1]; z = out[o + 2];
    }
    return segs + 1;
}

/**
 * Maximum distance from the skin for a strand point: the styled band above the
 * ears; for hanging hair a close fall past the cheeks and jaw (so the outline at
 * jaw level stays only a little wider than the face), free below the chin.
 */
function hangBand(opts, y, band) {
    if (opts.maxBand === Infinity) return Infinity;
    if (y >= opts.earY) return band + opts.maxBand;
    if (opts.lowBand && y > opts.chinY) return band + opts.lowBand * (1 + 0.6 * smoothstep(opts.earY - 0.03, opts.chinY, y));
    return Infinity;
}

/**
 * Torso collision for hanging hair: an outward (sideways) push off the
 * shoulders is mostly turned into a backward drape, so long hair falls behind
 * the shoulders instead of flaring out into a wide curtain.
 */
function drapeTorso(torso, arr, o) {
    const x0 = arr[o], z0 = arr[o + 2];
    _v3.set(x0, arr[o + 1], z0);
    torso(_v3);
    const dx = _v3.x - x0;
    if (dx * x0 > 1e-9) {
        _v3.x = x0 + dx * 0.35;
        _v3.z -= Math.abs(dx) * 0.9;
        torso(_v3);
    }
    arr[o] = _v3.x; arr[o + 1] = _v3.y; arr[o + 2] = _v3.z;
}

/**
 * Torso collision for hair. Below the collar, points in front of the chest
 * are first turned around the neck axis towards the shoulders, so long hair
 * falls over the shoulder line instead of draping forward over the lapels.
 */
function torsoCollider(T) {
    if (!T.section || !T.neck) return p => T.collide(p);
    const y0 = T.yTop - 0.02;
    return p => {
        if (p.y < y0) {
            const s = T.section(p.y);
            const dx = p.x - T.neck.cx, dz = p.z - s.cz;
            const phi = Math.atan2(dx, dz);
            const lim = 0.85 * smoothstep(y0, y0 - 0.05, p.y);
            const aphi = Math.abs(phi);
            if (aphi < lim) {
                const np = (Math.sign(dx) || 1) * (aphi + (lim - aphi) * 0.85);
                const r = Math.hypot(dx, dz);
                p.x = T.neck.cx + Math.sin(np) * r;
                p.z = s.cz + Math.cos(np) * r;
            }
        }
        T.collide(p);
    };
}

/** Fraction of unpigmented strands at a root (temples grey first in men). */
function greyAt(persona, g) {
    const grey = persona.hair.grey || 0;
    if (grey <= 0) return 0;
    const temple = smoothstep(4.0, 6.5, Math.abs(g[0])) * smoothstep(9.5, 5.0, g[1]);
    const top = smoothstep(9.0, 12.0, g[1]);
    const local = grey * (0.85 + (persona.female ? 0.1 : 0.3) * temple - 0.1 * top);
    return Math.min(1, Math.max(0, local));
}

function strandWhite(rng, p) {
    const r = rng();
    if (r < p * 0.8) return 1;
    if (r < p * 1.05) return 0.45;    // partially pigmented
    return 0;
}

class GuideIndex {
    constructor(cell) {
        this.cell = cell;
        this.items = [];
    }

    insert(x, y, z, item) {
        this.items.push(item);
    }

    /** Dense cell lists over the guide roots (call once after inserting). */
    build() {
        const it = this.items;
        if (!it.length) return;
        let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (const g of it) {
            if (g.x < minX) minX = g.x; if (g.x > maxX) maxX = g.x;
            if (g.y < minY) minY = g.y; if (g.y > maxY) maxY = g.y;
            if (g.z < minZ) minZ = g.z; if (g.z > maxZ) maxZ = g.z;
        }
        const c = this.cell;
        this.ox = minX - c; this.oy = minY - c; this.oz = minZ - c;
        this.nx = Math.ceil((maxX - minX) / c) + 3;
        this.ny = Math.ceil((maxY - minY) / c) + 3;
        this.nz = Math.ceil((maxZ - minZ) / c) + 3;
        const ncell = this.nx * this.ny * this.nz;
        const start = new Int32Array(ncell + 1);
        const cellOf = new Int32Array(it.length);
        for (let i = 0; i < it.length; i++) {
            const ci = Math.floor((it[i].x - this.ox) / c), cj = Math.floor((it[i].y - this.oy) / c), ck = Math.floor((it[i].z - this.oz) / c);
            cellOf[i] = (ck * this.ny + cj) * this.nx + ci;
            start[cellOf[i] + 1]++;
        }
        for (let k = 0; k < ncell; k++) start[k + 1] += start[k];
        const fill = start.slice(0, ncell);
        const order = new Int32Array(it.length);
        for (let i = 0; i < it.length; i++) order[fill[cellOf[i]]++] = i;
        this.start = start;
        this.order = order;
    }

    nearest(x, y, z) {
        if (!this.start) return null;
        const c = this.cell;
        const ci = Math.floor((x - this.ox) / c), cj = Math.floor((y - this.oy) / c), ck = Math.floor((z - this.oz) / c);
        let best = null, bestD = Infinity;
        const it = this.items;
        for (let k = Math.max(0, ck - 1); k <= Math.min(this.nz - 1, ck + 1); k++) {
            for (let j = Math.max(0, cj - 1); j <= Math.min(this.ny - 1, cj + 1); j++) {
                const row = (k * this.ny + j) * this.nx;
                for (let i = Math.max(0, ci - 1); i <= Math.min(this.nx - 1, ci + 1); i++) {
                    const cell = row + i;
                    for (let q = this.start[cell], e = this.start[cell + 1]; q < e; q++) {
                        const g = it[this.order[q]];
                        const dx = g.x - x, dy = g.y - y, dz = g.z - z;
                        const d = dx * dx + dy * dy + dz * dz;
                        if (d < bestD) { bestD = d; best = g; }
                    }
                }
            }
        }
        return best;
    }
}

/**
 * Scalp groom geometry (quality 0.4 .. 1 scales strand counts), as a
 * generator: yields after root scattering, after the
 * guides, whenever ~sliceMs of child strands have been grown, and before the
 * occlusion bake; returns the geometry. State lives in the generator, scratch
 * arrays are only used within one strand, so pausing between yields is safe
 * (one scalp build at a time: the 'scalp' buffer pool is shared).
 */
function* scalpHairStages(ctx, persona, quality, torso, faceGuard, sliceMs) {
    const hair = persona.hair;
    const style = hair.style;
    const rec = STYLE_RECIPES[style];
    if (!rec || style === 'bald') return null;
    const rng = mulberry32(persona.seed ^ 0x9e3779b9);
    const density = makeScalpDensity(persona);
    const isLong = LONG_STYLES.has(style);
    const isGather = GATHER_STYLES.has(style);
    const isPixie = style === 'pixie';
    const isFringeRoot = g => !!hair.fringe && g[2] > 5.5 && g[1] > 8.0 && Math.abs(g[0]) < 4.5;
    // (Ear-showing cuts now grow down to the ear-hugging hairline, ~8 % more
    // scalp area; the same root count is spread over it, which keeps the
    // build time and triangle budget.)
    const target = Math.round(rec.count * quality * (0.85 + 0.25 * (hair.density || 0.9)));
    const roots = scatterRoots(ctx, rng, density, density, target);
    if (!roots.count) return null;
    yield;
    const maxLenCm = isLong ? 60 : isGather ? 30 : 10;
    // (Clipper-short hairs, under ~6 mm, are nearly straight: two segments.)
    const segsFor = L => (!isLong && L < 0.6 * CM) ? 2 : Math.max(3, Math.min(isLong ? 12 : 10, Math.round(L / CM / (isLong ? 3.0 : 0.8)) + 2));
    const extra = isGather ? (style === 'updo' ? 5200 : 7000) * quality : 0;
    const buffer = new StrandBuffer(Math.round((roots.count + extra + 2000) * (isLong ? 20 : isGather ? 18 : 12)), null, 'scalp');
    // Hairline, mass-edge and flyaway hairs (blended, true coverage).
    const fine = new StrandBuffer(Math.round((roots.count * 0.3 + 1000) * (isLong ? 9 : 8)), null, 'scalpFine');
    const volume = (rec.vol * CM) * (0.6 + 0.6 * (hair.volume || 0.8));
    const gatherM = rec.gather ? [rec.gather[0] * CM, rec.gather[1] * CM, rec.gather[2] * CM] : null;
    const eyeY = (ctx.eyes[0].y + ctx.eyes[1].y) / 2;
    const width = (hair.thickness || 1) * (isLong ? 1.1 : 1.0);
    const frizz = (hair.frizz || 0.3) * (isLong ? 1 : 0.5);
    const wave = (hair.wave || 0) * (isLong ? 1.2 : 0.5) + (hair.curl || 0) * 0.35 + (isLong ? 0.55 : isGather ? 0.6 : 0);
    const flyFrac = (isLong ? 0.004 : isGather ? 0.009 : 0.003) * (0.5 + (hair.flyaway || 0.5));
    // Stray (frizz) hairs per root, raised along the part line and crown.
    const strayK = (isLong ? 0.014 : isGather ? 0.018 : isPixie ? 0.012 : 0.005) * (0.6 + 0.8 * (hair.flyaway || 0.5));
    const hasPartLine = ['side', 'part'].includes(hair.pattern) && !isGather;
    const partLineX = (hair.partSide || 1) * (hair.pattern === 'part' ? hair.partOffset || 0 : hair.partOffset || 3);
    const whorlXZ = hair.whorl || [1, 0];

    const partSide = hair.partSide || 1;
    const opts = {
        backBias: 0, segs: 6, length: 0.03, lift: rec.lift, stiff: rec.stiff, gravity: null, wave: 0, waveFreq: 6, wavePhase: 0,
        minH: 0.0005, vol: volume, layer: 0.5, maxBand: isLong ? 0.003 : 0.003 + volume * 0.25, torso, faceGuard: isLong ? faceGuard : null,
        curlUnder: rec.curlUnder || 0, curlStart: style === 'bob' ? 0.58 : 0.75, curlGain: style === 'bob' ? 1.5 : 1, earY: isLong ? eyeY + 0.012 : -Infinity, gather: gatherM, inward: isLong ? 0.8 : 0,
        lowBand: isLong ? 0.009 : 0, chinY: eyeY - 0.12
    };
    const gravityShort = t => 0.04 * t;
    const gravityMed = t => 0.06 + 0.18 * t * t;
    const gravityMedLong = t => 0.08 + 0.42 * t * t;   // 4 cm+ falls over the sides
    // Long hair turns down soon after leaving the part (no shell over the ears).
    const gravityLong = t => 0.3 + 0.68 * smoothstep(0.0, 0.25, t);
    const gravityGather = () => 0;

    const a = makeAnchor();
    const configure = (k, layer) => {
        anchorAt(ctx, roots, k, a);
        combDirection(rec, persona, a.g, a.n, _comb);
        let L = styleLength(rec, persona, a.g, a.p);
        // (Gathered: the density without the scatter weight over the top,
        // which only moves roots and must not thin the strands.)
        const d = isGather ? Math.min(1, roots.dens[k] / gatherRootK(a.g[1], a.g[2])) : roots.dens[k];
        // Hairline / thinning zones grow finer, shorter vellus hairs.
        const vellus = 1 - smoothstep(0.08, 0.55, d);
        if (isLong) {
            // Layered cut: graduated lengths (tapered ends, no blunt curtain)
            // and shorter face-framing layers at the front.
            const r = rng();
            L *= 1.05 - 0.34 * Math.pow(r, 1.6);
            L *= 1 - 0.22 * smoothstep(2.0, 7.0, a.g[2]) * smoothstep(9.0, 4.0, a.g[1]);
            // Slight asymmetry: the parting side is tucked back a little and
            // a touch shorter; the heavy side falls forward more.
            const tuck = a.g[0] * partSide > 0;
            L *= tuck ? 0.96 : 1.02;
            opts.backBias = tuck ? 0.26 : 0.08;
        } else {
            L *= 0.88 + rng() * 0.24;
            // Graduation zone between top and sides: mixed lengths break up
            // the edge of the top layer.
            const grad = smoothstep(6.0, 8.2, a.g[1]) * smoothstep(10.6, 8.2, a.g[1]) * smoothstep(3.0, 5.0, Math.abs(a.g[0]));
            L *= 1 + (rng() - 0.55) * 0.7 * grad;
        }
        L *= 1 - 0.6 * vellus;
        // Baby hairs at the hairline: short and fine.
        if (vellus > 0.5) L = Math.min(L, (0.5 + 1.6 * (1 - vellus)) * CM);
        if (L > maxLenCm * CM) L = maxLenCm * CM;
        opts.length = L;
        opts.segs = segsFor(L);
        const lCm = L / CM;
        opts.gravity = isGather ? gravityGather : isLong ? gravityLong : lCm < 2.5 ? gravityShort : lCm < 4.0 ? gravityMed : gravityMedLong;
        const frontTop = smoothstep(4.0, 8.0, a.g[2]) * smoothstep(7.0, 10.0, a.g[1]);
        // Longer non-hanging hair lies down instead of standing off the scalp.
        const lieDown = isLong || isGather ? 1 : 1 - 0.45 * smoothstep(2.5, 6.0, lCm) * (1 - frontTop * 0.5);
        opts.lift = Math.min(0.85, rec.lift * (0.75 + 0.5 * rng()) * lieDown + frontTop * 0.14 + vellus * 0.15);
        opts.layer = layer;
        opts.wave = wave * (lCm > 8 ? 0.0055 : 0.0012) * (0.6 + 0.8 * rng());
        opts.waveFreq = (lCm > 8 ? 2.2 : 1.2) * Math.PI * (1 + (hair.curl || 0)) * (lCm / 10 + 0.6);
        opts.wavePhase = rng() * Math.PI * 2;
        // Opacity attribute: thin vellus hairs and the outer edge of the
        // mass (low root density) are more transparent and, in the shader,
        // get true width coverage instead of the dense-mass boost.
        // (Short cuts: only at the front hairline; the thin, low-density
        // sides and back of a crop must still read as dense short hair,
        // not as shaved skin.)
        const edgeW = isLong || isGather ? 1 : 0.3 + 0.7 * smoothstep(1.5, 5.5, a.g[2]);
        edgeOpacity = (1 - 0.5 * vellus * edgeW) * (1 - 0.25 * edgeW * (1 - smoothstep(0.3, 0.85, d)));
        // Short crops: the fade around the ears and down the nape is carried
        // by coverage too (sparser and finer towards the hairline), so it
        // grades into skin instead of ending in a solid edge.
        if (!isLong && !isGather) edgeOpacity *= 1 - 0.5 * (1 - smoothstep(0.12, 0.8, d)) * (1 - edgeW * 0.5);
        return vellus;
    };
    let edgeOpacity = 1;

    // ---- guides
    const isShort = rec.top !== undefined && rec.top < 1.2;
    // Long hair: fewer, larger locks (strand groups that separate a little).
    const guideStride = isShort ? 1 : isLong ? 45 : 30;
    const guides = new GuideIndex(isLong ? 0.024 : 0.015);
    const guideCount = Math.floor(roots.count / guideStride);
    const makeGuide = k => {
        {
            configure(k, 0.35 + 0.65 * rng());
            // Per lock: tucked behind the ear or falling just in front of it
            // (the parting side tucks more), an own length (uneven ends, no
            // hard lower edge) and a depth in the mass (locks overlap).
            const tuck = faceGuard && rng() < (a.g[0] * partSide > 0 ? 0.7 : 0.35);
            if (faceGuard) faceGuard.tuck = tuck;
            // Pixie tufts and fringe pieces: each lock gets its own direction,
            // length and (fringe) stand-off from the forehead, so the cut
            // reads as separate layered pieces instead of one combed sheet.
            const fringeG = isFringeRoot(a.g);
            let gLift = 0;
            if (isPixie || fringeG) {
                rotateInPlane(_comb, a.n, (rng() - 0.5) * (fringeG ? 0.55 : 1.0));
                if (fringeG) {
                    gLift = 0.0035 * Math.pow(rng(), 1.5);
                    opts.length *= 0.8 + 0.32 * rng();
                    // (Fringe pieces curve over the brow: enough points that
                    // their tips are not cut at a coarse guide segment.)
                    opts.segs = Math.max(8, segsFor(opts.length));
                } else {
                    opts.lift = Math.min(0.85, opts.lift * (0.55 + 1.0 * rng()) + 0.05);
                    opts.length *= 0.72 + 0.42 * rng();
                    opts.segs = segsFor(opts.length);
                }
            }
            const count = integrateStrand(ctx, a, _comb, opts, _pts);
            const pts = _pts.slice(0, count * 3);
            guides.insert(a.p[0], a.p[1], a.p[2], {
                x: a.p[0], y: a.p[1], z: a.p[2], pts, count, len: opts.length, lock: rng(), clump: 0.6 + 0.8 * rng(),
                // (Bob: wider spread of lock lengths, so the ends are layered
                // rather than one straight cut line.)
                tuck, lenK: style === 'bob' ? 0.72 + 0.4 * rng() : 0.8 + 0.32 * rng(), depth: rng(), lift: gLift, sway: rng() * 2 - 1,
                fringe: fringeG
            });
        }
    };
    if (!isShort) {
        for (let gi = 0; gi < guideCount; gi++) makeGuide(Math.floor(rng() * roots.count));
        // Fringe: many small wisps (a guide per ~10 roots) instead of a few
        // thick pieces, so it reads as fine overlapping hair over the brow.
        if (hair.fringe) {
            for (let k = 0; k < roots.count; k++) {
                anchorAt(ctx, roots, k, a);
                if (isFringeRoot(a.g) && rng() < 0.1) makeGuide(k);
            }
        }
    }

    guides.build();
    yield;

    // ---- children
    const clump = rec.clump;
    let sliceStart = performance.now();
    for (let k = 0; k < roots.count; k++) {
        if ((k & 255) === 255 && performance.now() - sliceStart > sliceMs) {
            yield;
            sliceStart = performance.now();
        }
        const layer = rng();
        const vellus = configure(k, layer);
        const rnd = rng();
        const white = strandWhite(rng, greyAt(persona, a.g));
        let w = width * (0.75 + 0.5 * rng()) * (1 - 0.5 * vellus);
        let opacity = edgeOpacity;
        const fly = rng() < flyFrac;
        const guide = isShort ? null : guides.nearest(a.p[0], a.p[1], a.p[2]);
        if (faceGuard) faceGuard.tuck = guide ? guide.tuck : rng() < 0.5;
        if (guide && isLong) opts.length *= guide.lenK;
        // Fringe: each hair a little shorter or longer, so the pieces thin
        // out towards their tips.
        const fringeRoot = isFringeRoot(a.g);
        if (fringeRoot) {
            opts.length *= 0.74 + 0.36 * rng();
            // Fine hairs, about a third of them blended (soft wisps over the
            // forehead instead of opaque cords).
            w *= 0.88;
            if (rng() < 0.3) opacity = Math.min(opacity, 0.88 + 0.08 * rng());
        }
        // Hairline vellus hairs grow at their own angles (no parallel
        // combed stripes along the hairline).
        if (vellus > 0.3 && !isGather) rotateInPlane(_comb, a.n, (rng() - 0.5) * 1.6 * vellus);
        // Pieces: hairs further from their lock's centre end shorter, so
        // fringe pieces, pixie tufts and bob ends taper to points (gaps
        // between them) instead of a blunt edge.
        if (guide && (fringeRoot || isPixie || style === 'bob')) {
            const rr = len3(a.p[0] - guide.x, a.p[1] - guide.y, a.p[2] - guide.z) / (fringeRoot ? 0.006 : isLong ? 0.012 : 0.008);
            opts.length *= 1 - (fringeRoot ? 0.22 : 0.2) * smoothstep(0.25, 1.0, rr);
        }
        // Updo / ponytail: a few loose tendrils at the temples and nape.
        let loose = false;
        if (isGather) {
            const temple = smoothstep(4.4, 5.6, Math.abs(a.g[0])) * smoothstep(7.5, 5.0, a.g[1]) * smoothstep(-1.5, 1.0, a.g[2]);
            const nape = smoothstep(3.0, 1.0, a.g[1]) * smoothstep(-2.0, -5.0, a.g[2]);
            loose = rng() < 0.05 * temple + 0.02 * nape;
        }
        let count;
        // Gathered hair: hairline baby hairs are not pulled back; they lie
        // short, fine and slightly curled along the hairline.
        const baby = isGather && !loose && vellus > 0.4;
        if (baby) {
            const keep = opts.gather;
            opts.gather = null;
            rotateInPlane(_comb, a.n, (rng() - 0.5) * 2.2);
            opts.length = (0.35 + 1.0 * rng()) * CM;
            opts.segs = 4;
            opts.gravity = gravityShort;
            opts.lift = 0.25 + 0.2 * rng();
            opts.wave = 0.0012 * (0.5 + rng());
            opts.waveFreq = 3.0 * Math.PI;
            count = integrateStrand(ctx, a, _comb, opts, _pts);
            opts.gather = keep;
            w *= 0.75;
            opacity = Math.min(opacity, 0.8);
        } else if (loose) {
            const keep = opts.gather;
            opts.gather = null;
            opts.length = (4.5 + 7 * rng()) * CM;
            opts.segs = 9;
            opts.gravity = gravityMedLong;
            opts.wave = 0.003 * (0.5 + rng());
            opts.waveFreq = 2.4 * Math.PI;
            count = integrateStrand(ctx, a, _comb, opts, _pts);
            opts.gather = keep;
            w *= 0.85;
            opacity = Math.min(opacity, 0.9);
        } else if (!guide || vellus > 0.6) {
            count = integrateStrand(ctx, a, _comb, opts, _pts);
        } else {
            // Follow the guide shape, clumped towards it near the tips.
            const ox = a.p[0] - guide.x, oy = a.p[1] - guide.y, oz = a.p[2] - guide.z;
            const lenRatio = Math.min(1.25, opts.length / guide.len);
            const gc = guide.count;
            // The end is placed between guide points (fractional length), so
            // lengths are continuous: no quantised, blunt ends where all the
            // hairs of a lock stop at the same guide point.
            const exact = Math.max(1, Math.min(gc - 1, (gc - 1) * lenRatio));
            count = Math.floor(exact) + 1;
            let frac = exact - Math.floor(exact);
            if (frac > 0.04 && count < gc) count++; else frac = 0;
            // (Short hair: soft locks, no spikes; pixie: tufts; gathered hair
            // pulls into combed bands, the tension lines towards the knot.)
            const clK = isLong ? (style === 'bob' ? 1 : 1.12) : isGather ? 1.15 : isPixie ? 0.9 : 0.55;
            let cl = Math.min(0.92, clump * guide.clump * (0.75 + 0.5 * rng())) * smoothstep(0.8, 3.0, opts.length / CM) * clK;
            // Fringe: loose wisps that gather only towards their tips (fine
            // overlapping hair, the forehead showing through between them),
            // not a few tight cords.
            if (fringeRoot) cl = 0.3 + 0.35 * rng();
            const clPow = fringeRoot ? 1.3 : isGather ? 0.45 : isLong ? (style === 'bob' ? 0.7 : 0.6) : 0.8;
            // Frizz: smooth random deviation growing along the strand; the
            // outer layer frizzes more, so the silhouette breaks up.
            const outer = isLong || isGather ? smoothstep(0.55, 1.0, layer) : 0;
            const fAmp = frizz * 0.0016 * (isLong ? 1.1 : 1) * rng() * (1 + 1.6 * outer) + (fringeRoot ? 0.0012 * rng() : 0);
            const f1 = rng() * 6.28, f2 = rng() * 6.28;
            const fx = rng() - 0.5, fy = rng() - 0.5, fz = rng() - 0.5;
            // Fringe wisps drift sideways a little towards their tips and cross.
            const drift = fringeRoot ? (rng() - 0.5) * 0.007 : 0;
            const band0 = opts.minH;
            const gLift = guide.lift || 0;
            // Gathered hair: a little volume at the crown before it is pulled
            // down to the knot.
            const puff = isGather ? 0.0045 * smoothstep(9.0, 12.5, a.g[1]) * smoothstep(-7.5, -2.0, a.g[2]) : 0;
            // Face / torso pushes carry down the strand (no snapping back).
            let carryX = 0, carryZ = 0;
            // Lock depth: outer locks stand a few mm off the inner ones.
            // (Long and shoulder-length hair: deeper layering, so the locks
            // separate in the profile silhouette instead of a smooth sheet.)
            const depthOff = isLong ? Math.pow(guide.depth, 0.8) * (style === 'bob' ? 0.005 : 0.009) : 0;
            const sway = isLong && style !== 'bob' ? guide.sway * 0.008 : 0;
            const cxs = ctx.skull.centre.x, czs = ctx.skull.centre.z;
            for (let i = 0; i < count; i++) {
                const t = i / (gc - 1);
                const kc = 1 - cl * Math.pow(t, clPow);
                const o = i * 3;
                const fr = fAmp * t * Math.sin(f1 + t * 5.0);
                const fr2 = fAmp * t * Math.cos(f2 + t * 3.3);
                _pts[o] = guide.pts[o] + ox * kc + fx * fr + fy * fr2;
                _pts[o + 1] = guide.pts[o + 1] + oy * kc + fy * fr + fz * fr2;
                _pts[o + 2] = guide.pts[o + 2] + oz * kc + fz * fr + fx * fr2;
                if (drift) _pts[o] += drift * Math.pow(t, 1.5);
                if (depthOff) {
                    const rx = _pts[o] - cxs, rz = _pts[o + 2] - czs, rl = len2(rx, rz) || 1;
                    // (Plus a per-lock sway in and out of the mass along the
                    // fall: neighbouring locks cross at different depths, which
                    // breaks the profile outline into separate locks.)
                    const dk = depthOff * smoothstep(0.1, 0.45, t) + sway * Math.sin(Math.PI * Math.min(1, t * 1.1)) * smoothstep(0.15, 0.5, t);
                    _pts[o] += rx / rl * dk; _pts[o + 2] += rz / rl * dk;
                }
                if (i > 0) {
                    _pts[o] += carryX;
                    _pts[o + 2] += carryZ;
                    const band = band0 + volume * layer * smoothstep(0.0, 0.3, t) + puff * Math.sin(Math.PI * Math.min(1, t * 1.25))
                        + gLift * smoothstep(0.1, 0.5, t) * (1 - 0.4 * smoothstep(0.7, 1.0, t));
                    const maxH = hangBand(opts, _pts[o + 1], band);
                    skinCollide(ctx, _pts, o, band, maxH);
                    const bx = _pts[o], bz = _pts[o + 2];   // pushes below carry down the strand
                    if (opts.faceGuard) opts.faceGuard(_pts, o);
                    if (torso && _pts[o + 1] < eyeY) drapeTorso(torso, _pts, o);
                    carryX += _pts[o] - bx;
                    carryZ += _pts[o + 2] - bz;
                }
            }
            if (frac) {
                const o = (count - 1) * 3;
                for (let c = 0; c < 3; c++) _pts[o + c] = _pts[o - 3 + c] + (_pts[o + c] - _pts[o - 3 + c]) * frac;
            }
            _pts[0] = a.p[0] + a.n[0] * 0.0002;
            _pts[1] = a.p[1] + a.n[1] * 0.0002;
            _pts[2] = a.p[2] + a.n[2] * 0.0002;
        }
        if (fly && count > 2) {
            // Flyaway: lifts off the volume and wanders.
            // (Scaled with length on very short crops, where a fixed lift
            // reads as stray wires standing off the head.)
            const amp = (isLong ? 0.012 : 0.005 * Math.min(1, opts.length / (2 * CM))) * (0.4 + rng());
            const ph = rng() * 6.28, ax = rng() - 0.5, ay = rng() * 0.6, az = rng() - 0.5;
            for (let i = 1; i < count; i++) {
                const t = i / (count - 1);
                const e = amp * t * t;
                _pts[i * 3] += (ax + a.n[0] * 0.8) * e + Math.sin(ph + t * 4) * e * 0.5;
                _pts[i * 3 + 1] += (ay + a.n[1] * 0.8) * e;
                _pts[i * 3 + 2] += (az + a.n[2] * 0.8) * e;
            }
            w *= 0.7;
            opacity *= 0.55;
        }
        // Depth between locks: strands at a lock's edge and in the under
        // layer are seen deeper in the mass, so they start out darker.
        let occ = 1;
        if ((isLong || isGather || isPixie) && guide && !baby) {
            const rr = len3(a.p[0] - guide.x, a.p[1] - guide.y, a.p[2] - guide.z) / 0.0055;
            // (Kept small: a strong lock-edge term draws dark outlines round
            // every lock and fringe piece.)
            const edgeK = fringeRoot ? 0.03 : style === 'long' || style === 'shoulder' ? 0.1 : isGather ? 0.12 : 0.08;
            occ = (1 - edgeK * smoothstep(0.35, 1.0, rr)) * (1 - 0.1 * (1 - layer)) * (1 - (isLong ? 0.12 : 0.08) * (1 - guide.depth));
        }
        // Smooth curves: relax collision kinks, subdivide sharp bends.
        if (count > 3 && (isLong || isGather || opts.length > 0.05)) count = refineStrand(_pts, count);
        const target = opacity < 0.97 && fine.nv / 2 + count <= fine.maxPoints ? fine : buffer;
        target.add(_pts, count, a.n, rnd, w, white, opacity, null, guide ? guide.lock : rng(), occ);
        // Stray hairs: a copy of the strand that leaves the combed surface
        // towards its end (frizz along the part line and crown, and at the
        // silhouette), thin and blended in front of the mass.
        if (!fly && !baby && count > 3 && vellus < 0.5) {
            let sp = strayK * (0.35 + 1.3 * layer * layer);
            if (hasPartLine && Math.abs(a.g[0] - partLineX) < 1.2 && a.g[1] > 8.0 && a.g[2] > -3.0) sp *= 3.5;
            if (len3(a.g[0] - partSide * whorlXZ[0], (a.g[1] - 12.4) * 0.85, a.g[2] + 3.4 - whorlXZ[1]) < 3.2) sp *= 2.5;
            if (rng() < sp && fine.nv / 2 + count <= fine.maxPoints) {
                const n = Math.max(3, Math.round(count * (0.55 + 0.45 * rng())));
                const amp = (isLong ? 0.004 + 0.01 * rng() : isGather ? 0.003 + 0.006 * rng() : (0.0015 + 0.004 * rng()) * Math.min(1, opts.length / (3 * CM)));
                const lx = rng() - 0.5, ly = rng() - 0.5, lz = rng() - 0.5, ph = rng() * 6.28;
                const t0 = 0.15 + 0.35 * rng();
                const cxs = ctx.skull.centre.x, cys = ctx.skull.centre.y, czs = ctx.skull.centre.z;
                for (let i = 0; i < n; i++) {
                    const o = i * 3;
                    const t = i / (n - 1);
                    const e = amp * Math.pow(smoothstep(t0, 1.0, t), 1.4);
                    let rx = _pts[o] - cxs, ry = _pts[o + 1] - cys, rz = _pts[o + 2] - czs;
                    const rl = len3(rx, ry, rz) || 1;
                    rx /= rl; ry /= rl; rz /= rl;
                    const wv = Math.sin(ph + t * 7.0) * 0.35;
                    _pts3[o] = _pts[o] + (rx * 0.8 + lx + wv) * e;
                    _pts3[o + 1] = _pts[o + 1] + (ry * 0.8 + ly) * e;
                    _pts3[o + 2] = _pts[o + 2] + (rz * 0.8 + lz - wv * 0.5) * e;
                    if (i > 0) skinCollide(ctx, _pts3, o, opts.minH, Infinity);
                }
                fine.add(_pts3, n, a.n, rng(), w * 0.6, white, 0.55 + 0.3 * rng(), null, rng(), 1);
            }
        }
    }

    // ---- bun / ponytail mass
    if (isGather) {
        const gx = gatherM[0], gy = gatherM[1], gz = gatherM[2] - 0.004;
        const n = [0, 0, -1];
        const greyP = greyAt(persona, [0, 9, -8]);
        for (let i = 0; i < extra; i++) {
            const ang = rng() * Math.PI * 2;
            let count;
            if (style === 'updo') {
                const rad = Math.sqrt(rng()) * 0.02;
                const turns = 1.1 + rng() * 0.9;
                const segs = 14;
                for (let s = 0; s <= segs; s++) {
                    const t = s / segs;
                    const a2 = ang + t * turns * Math.PI * 2;
                    const r2 = rad * (1 - 0.35 * t) + 0.005;
                    _pts[s * 3] = gx + Math.cos(a2) * r2;
                    _pts[s * 3 + 1] = gy + Math.sin(a2) * r2 * 0.8;
                    _pts[s * 3 + 2] = gz - 0.012 + Math.sin(a2 * 0.5) * 0.008 - t * 0.008 - (0.02 - rad) * 0.4;
                }
                count = segs + 1;
            } else {
                const rad = Math.sqrt(rng()) * 0.011;
                const len = 0.15 + rng() * 0.09;
                const segs = 14;
                const ph = rng() * 6.28;
                for (let s = 0; s <= segs; s++) {
                    const t = s / segs;
                    const sway = Math.sin(t * 3 + ph) * 0.006 * t;
                    _pts[s * 3] = gx + Math.cos(ang) * rad * (1 + t * 1.6) + sway;
                    _pts[s * 3 + 1] = gy - t * len;
                    _pts[s * 3 + 2] = gz - 0.012 - Math.sin(t * 1.6) * 0.035 + Math.sin(ang) * rad * (1 + t);
                    if (torso) {
                        _v3.set(_pts[s * 3], _pts[s * 3 + 1], _pts[s * 3 + 2]);
                        torso(_v3);
                        _pts[s * 3] = _v3.x; _pts[s * 3 + 1] = _v3.y; _pts[s * 3 + 2] = _v3.z;
                    }
                }
                count = segs + 1;
            }
            buffer.add(_pts, count, n, rng(), width * (0.8 + 0.4 * rng()), strandWhite(rng, greyP), 1, null);
        }
    }
    yield;
    // Long hair: softer self-shadowing so locks do not read as dark-edged cords.
    // Short crops: the ray starts outside the strand's own layer (sides and
    // nape stay lit like the top; the top's depth still shadows its base).
    const isCrop = !isLong && !isGather;
    yield* buffer.bakeOcclusionStages(ctx.skull.centre, isLong ? 0.45 : isCrop ? 0.62 : 0.75, isLong ? 0.48 : isCrop ? 0.42 : 0.38, sliceMs, [fine], isCrop ? 1.8 : 1);
    yield;
    const lodCounts = buffer.shuffleForLod(persona.seed ^ 0x10d5eed, LOD_FRACTIONS.scalp);
    const fineCounts = fine.shuffleForLod(persona.seed ^ 0xf1e5, LOD_FRACTIONS.scalp);
    const geo = buffer.toGeometry();
    if (geo) {
        geo.userData.lodCounts = lodCounts;
        const fineGeo = fine.toGeometry();
        if (fineGeo) fineGeo.userData.lodCounts = fineCounts;
        geo.userData.fine = fineGeo;
    }
    return geo;
}

// ================================================================ hair cap

function buildHairCap(ctx, persona, morph) {
    const style = persona.hair.style;
    const density = makeScalpDensity(Object.assign({}, persona, {
        hair: Object.assign({}, persona.hair, { style: style === 'bald' ? 'bald_fringe' : style, partGap: 0 })
    }));
    const { skinEnd, genericCm, baked, bakedNormals, triangles } = ctx;
    const capScale = style === 'bald' ? 0.45 : 1.0;
    const shortCrop = !LONG_STYLES.has(style) && !GATHER_STYLES.has(style);
    const gathered = GATHER_STYLES.has(style);
    const coverAt = (x, y, z) => {
        const d = gathered ? Math.min(1, density(x, y, z) / gatherRootK(y, z)) : density(x, y, z);
        // The cap fades in behind the strand hairline (no painted edge).
        // (Starts later than the strands: the fine hairline hairs in front of
        // the mass lie on skin, not on a painted undercoat.)
        const front = smoothstep(1.5, 5.5, z);
        // (Short crops: the undercoat follows the strand density closely
        // down the sides, so the fade is carried by both, not by a
        // painted patch above thin hair.)
        const expo = style === 'buzz' ? 2.0 : shortCrop ? 1.25 + 0.35 * front : 1.5;
        // (Hanging styles: the undercoat starts behind the band of fine
        // hairline hairs, so the front edge is a gradient of single hairs over
        // skin, not a dark painted band.)
        const start = shortCrop || gathered ? 0.1 + 0.08 * front : 0.1 + 0.16 * front;
        return Math.pow(smoothstep(start, 0.97, d), expo) * capScale;
    };
    const cover = new Float32Array(skinEnd);
    // near: raw scalp field (either hairline), to skip face triangles fast.
    const near = new Float32Array(skinEnd);
    for (let v = 0; v < skinEnd; v++) {
        const x = genericCm[v * 3], y = genericCm[v * 3 + 1], z = genericCm[v * 3 + 2];
        near[v] = Math.max(scalpField(x, y, z), scalpFieldEar(x, y, z));
        cover[v] = near[v] > 0.1 ? coverAt(x, y, z) : 0;
    }
    // The scalp mesh is coarse (~1 cm triangles behind the face region), so a
    // per-vertex cover gives a stepped, polygonal edge. Triangles on the
    // fade are subdivided (flat, on the skin plane) and the cover is evaluated
    // from the same density as the strands at every new vertex, so the
    // undercoat edge follows the irregular hairline. Morph anchors blend the
    // three corner slots.
    const pos = [], nrm = [], cov = [], anc = [], ancW = [], idx = [];
    // Shared vertices: corners by skin vertex, edge points by (edge, step);
    // interior points belong to one triangle.
    const cornerOf = new Int32Array(skinEnd).fill(-1);
    const edgeOf = new Map();
    let nv = 0;
    const emit = (a, b, c, wa, wb, wc, cv) => {
        let nx = bakedNormals[a * 3] * wa + bakedNormals[b * 3] * wb + bakedNormals[c * 3] * wc;
        let ny = bakedNormals[a * 3 + 1] * wa + bakedNormals[b * 3 + 1] * wb + bakedNormals[c * 3 + 1] * wc;
        let nz = bakedNormals[a * 3 + 2] * wa + bakedNormals[b * 3 + 2] * wb + bakedNormals[c * 3 + 2] * wc;
        const nl = len3(nx, ny, nz) || 1;
        nx /= nl; ny /= nl; nz /= nl;
        pos.push(baked[a * 3] * wa + baked[b * 3] * wb + baked[c * 3] * wc + nx * 0.0008,
            baked[a * 3 + 1] * wa + baked[b * 3 + 1] * wb + baked[c * 3 + 1] * wc + ny * 0.0008,
            baked[a * 3 + 2] * wa + baked[b * 3 + 2] * wb + baked[c * 3 + 2] * wc + nz * 0.0008);
        nrm.push(nx, ny, nz);
        if (cv < 0) {
            cv = coverAt(genericCm[a * 3] * wa + genericCm[b * 3] * wb + genericCm[c * 3] * wc,
                genericCm[a * 3 + 1] * wa + genericCm[b * 3 + 1] * wb + genericCm[c * 3 + 1] * wc,
                genericCm[a * 3 + 2] * wa + genericCm[b * 3 + 2] * wb + genericCm[c * 3 + 2] * wc);
        }
        cov.push(cv);
        anc.push(morph.slot(a), wb ? morph.slot(b) : 0, wc ? morph.slot(c) : 0, 0);
        ancW.push(wa, wb, wc, 0);
        return nv++;
    };
    const corner = v => {
        if (cornerOf[v] < 0) cornerOf[v] = emit(v, v, v, 1, 0, 0, cover[v]);
        return cornerOf[v];
    };
    // Point q/n of the way from p0 to p1 (canonical: from the lower id).
    const edgePoint = (p0, p1, q, n) => {
        if (p0 > p1) { const t = p0; p0 = p1; p1 = t; q = n - q; }
        const key = (p0 * skinEnd + p1) * 4 + n;
        let e = edgeOf.get(key);
        if (e === undefined) {
            e = nv;
            for (let k = 1; k < n; k++) emit(p0, p1, p1, (n - k) / n, k / n, 0, -1);
            edgeOf.set(key, e);
        }
        return e + q - 1;
    };
    const ring = new Int32Array(16);     // vertex ids of the sub-grid (n <= 3: 10 points)
    for (let i = 0; i < triangles.length; i += 3) {
        const a = triangles[i], b = triangles[i + 1], c = triangles[i + 2];
        const ca = cover[a], cb = cover[b], cc = cover[c];
        const hi = Math.max(ca, cb, cc), lo = Math.min(ca, cb, cc);
        // (Triangles just outside the edge are probed: the exact cover can
        // rise inside them.)
        if (hi < 0.002 && Math.max(near[a], near[b], near[c]) < 0.1) continue;
        let n = 1;
        if (lo < 0.97 * capScale) {
            const ab = len3(genericCm[a * 3] - genericCm[b * 3], genericCm[a * 3 + 1] - genericCm[b * 3 + 1], genericCm[a * 3 + 2] - genericCm[b * 3 + 2]);
            const bc = len3(genericCm[b * 3] - genericCm[c * 3], genericCm[b * 3 + 1] - genericCm[c * 3 + 1], genericCm[b * 3 + 2] - genericCm[c * 3 + 2]);
            const ac = len3(genericCm[a * 3] - genericCm[c * 3], genericCm[a * 3 + 1] - genericCm[c * 3 + 1], genericCm[a * 3 + 2] - genericCm[c * 3 + 2]);
            n = Math.max(1, Math.min(3, Math.ceil(Math.max(ab, bc, ac) / 0.6)));
        }
        if (n === 1 && hi < 0.002) {
            // Probe the centre before dropping an outside triangle.
            const gx = (genericCm[a * 3] + genericCm[b * 3] + genericCm[c * 3]) / 3;
            const gy = (genericCm[a * 3 + 1] + genericCm[b * 3 + 1] + genericCm[c * 3 + 1]) / 3;
            const gz = (genericCm[a * 3 + 2] + genericCm[b * 3 + 2] + genericCm[c * 3 + 2]) / 3;
            if (coverAt(gx, gy, gz) < 0.002) continue;
        }
        // Barycentric grid of n x n sub-triangles: row r (weight of c = r/n),
        // column s (weight of b = s/n); ids in ring[] at gi(r, s).
        const gi = (r, s) => r * (n + 1) - ((r * (r - 1)) >> 1) + s;
        for (let r = 0; r <= n; r++) {
            for (let s = 0; s <= n - r; s++) {
                const t = n - r - s;
                let id;
                if (r === 0 && s === 0) id = corner(a);
                else if (r === 0 && t === 0) id = corner(b);
                else if (s === 0 && t === 0) id = corner(c);
                else if (r === 0) id = edgePoint(a, b, s, n);
                else if (s === 0) id = edgePoint(a, c, r, n);
                else if (t === 0) id = edgePoint(b, c, r, n);
                else id = emit(a, b, c, t / n, s / n, r / n, -1);
                ring[gi(r, s)] = id;
            }
        }
        for (let r = 0; r < n; r++) {
            for (let s = 0; s < n - r; s++) {
                const v0 = ring[gi(r, s)], v1 = ring[gi(r, s + 1)], v2 = ring[gi(r + 1, s)];
                if (cov[v0] + cov[v1] + cov[v2] >= 0.006) idx.push(v0, v1, v2);
                if (s < n - r - 1) {
                    const v3 = ring[gi(r + 1, s + 1)];
                    if (cov[v1] + cov[v3] + cov[v2] >= 0.006) idx.push(v1, v3, v2);
                }
            }
        }
    }
    if (!idx.length) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(nrm), 3));
    g.setAttribute('aCover', new THREE.BufferAttribute(new Float32Array(cov), 1));
    g.setAttribute('aAnchor', new THREE.BufferAttribute(new Uint16Array(anc), 4));
    g.setAttribute('aAnchorW', new THREE.BufferAttribute(new Float32Array(ancW), 4));
    g.setIndex(new THREE.BufferAttribute(nv > 65535 ? new Uint32Array(idx) : new Uint16Array(idx), 1));
    g.computeBoundingSphere();
    return g;
}

// ================================================================== brows

function browPolyline(ctx, side) {
    // Multi-PIE brow landmarks (17..21 right, 22..26 left), medial first.
    const L = ctx.asset.landmarks;
    const ids = side < 0 ? [21, 20, 19, 18, 17] : [22, 23, 24, 25, 26];
    const g = ctx.genericCm;
    const pts = ids.map(i => new THREE.Vector3(g[L[i] * 3], g[L[i] * 3 + 1] + 0.12, g[L[i] * 3 + 2]));
    const med = pts[0].clone().add(pts[0].clone().sub(pts[1]).multiplyScalar(0.3));
    const lat = pts[pts.length - 1].clone().add(pts[pts.length - 1].clone().sub(pts[pts.length - 2]).multiplyScalar(0.3));
    return [med, ...pts, lat];
}

const _pl = { d: 0, t: 0, sd: 0 };
function polylineDistance(px, py, pz, line) {
    let best = Infinity, bestT = 0, bestSd = 0;
    const segs = line.length - 1;
    for (let k = 0; k < segs; k++) {
        const A = line[k], B = line[k + 1];
        const abx = B.x - A.x, aby = B.y - A.y, abz = B.z - A.z;
        const apx = px - A.x, apy = py - A.y, apz = pz - A.z;
        const t = Math.min(1, Math.max(0, (apx * abx + apy * aby + apz * abz) / (abx * abx + aby * aby + abz * abz)));
        const ex = apx - abx * t, ey = apy - aby * t, ez = apz - abz * t;
        const d = len3(ex, ey, ez);
        if (d < best) { best = d; bestT = (k + t) / segs; bestSd = ey; }
    }
    _pl.d = best; _pl.t = bestT; _pl.sd = bestSd;
    return _pl;
}

/** Brow band half-width (cm) along the brow, t = 0 medial .. 1 lateral. */
function browHalf(t, thick, male = false) {
    // (Women's brows were drawn as thin lines, men's as wide bars: both
    // moved towards the middle.)
    return (0.5 - 0.26 * t * t) * (0.75 + 0.45 * thick) * (male ? 1.1 : 1.07);
}

function buildBrows(ctx, persona, morph, quality) {
    const rng = mulberry32(persona.seed ^ 0x51ed270b);
    const brows = persona.brows;
    const thick = brows.thickness;
    const male = !persona.female;
    const lines = [browPolyline(ctx, -1), browPolyline(ctx, 1)];
    // Men's brows sit flatter and straighter than the landmark curve: scale
    // the polyline's rise above its medial-lateral chord down.
    const flatten = male ? 0.55 : 0.15;
    for (const line of lines) {
        const A = line[0], B = line[line.length - 1];
        line.forEach((p, i) => {
            if (i === 0 || i === line.length - 1) return;
            const f = (p.x - A.x) / ((B.x - A.x) || 1);
            p.y -= (p.y - (A.y + (B.y - A.y) * f)) * flatten;
        });
    }
    // Arch: lift the lateral-middle part of the polyline.
    const arch = (brows.arch - 0.5) * (male ? 0.1 : 0.2);
    for (const line of lines) line.forEach((p, i) => { p.y += arch * Math.sin(Math.PI * i / (line.length - 1)); });
    const seed = persona.seed % 101;
    const density = (x, y, z) => {
        if (y < 3.0 || y > 8.5 || z < 5.5) return 0;
        const r = polylineDistance(x, y, z, lines[x < 0 ? 0 : 1]);
        const half = browHalf(r.t, thick, male) * (1 + 0.15 * noise3(x * 3 + seed, y * 3, z * 3));
        if (r.d > half * 1.35) return 0;
        // Dense core, soft feathered edges; tail thins out.
        // Feathered edges: density falls off over most of the half-width.
        const core = 1 - smoothstep(half * 0.1, half * 1.35, r.d);
        const tail = 1 - smoothstep(0.7, 1.0, r.t) * (1 - brows.tail * 0.6);
        const medial = smoothstep(0.85, 1.5, Math.abs(x));
        // Natural gradient: densest just lateral of the head, sparse tail.
        const grad = 1 - 0.45 * smoothstep(0.3, 1.0, r.t);
        return core * tail * medial * grad;
    };
    // (Grey brows: fewer, coarser hairs, so individual hairs read.)
    // (Grey brows keep their hair count: thinning them read as a dotted line.)
    const target = Math.round((330 + 260 * thick) * (persona.female ? 2.7 : 2.6) * quality * brows.density * (1 - 0.1 * (persona.hair.grey || 0)));
    const roots = scatterRoots(ctx, rng, density, density, target);
    if (!roots.count) return null;
    const buffer = new StrandBuffer(roots.count * 6 + 600, morph, 'brow');
    const a = makeAnchor();
    const anchors = { s: [0, 0, 0, 0], w: [0, 0, 0, 0] };
    const unrulyFrac = (brows.unruly || 0) * 0.04;
    const greyP = (persona.hair.grey || 0) * 0.5;
    for (let k = 0; k < roots.count; k++) {
        anchorAt(ctx, roots, k, a);
        const side = a.g[0] < 0 ? -1 : 1;
        const r = polylineDistance(a.g[0], a.g[1], a.g[2], lines[side < 0 ? 0 : 1]);
        const t = r.t;
        const below = r.sd < 0;                       // below the brow centre line
        const half = browHalf(t, thick, male);
        const off = Math.min(1, r.d / half);
        // Flow: medial head points up (slightly out); the body sweeps
        // laterally with hairs converging on the centre line (lower ones
        // angled up, upper ones down); the tail points out and down.
        const head = 1 - smoothstep(0.08, 0.32, t);
        let dx = side * (0.25 + 0.75 * (1 - head));
        // (Men: weaker convergence, so the brow stays full rather than
        // combing into a thin line.)
        // (Weak convergence: strong convergence combs the brow into a line.)
        const conv = male ? 0.4 : 0.38;
        let dy = head * 1.0 + (1 - head) * (below ? (0.35 * off + 0.08) * conv : (-0.3 * off - 0.05) * conv);
        if (t > 0.65) dy -= (t - 0.65) * 1.1;
        let dz = 0.1;
        // Project to tangent plane + per-hair angle jitter.
        const jit = (rng() - 0.5) * (male ? 0.36 : 0.45);
        const n = a.n;
        let nd = dx * n[0] + dy * n[1] + dz * n[2];
        dx -= n[0] * nd; dy -= n[1] * nd; dz -= n[2] * nd;
        let l = len3(dx, dy, dz) || 1;
        dx /= l; dy /= l; dz /= l;
        const cx = n[1] * dz - n[2] * dy, cy = n[2] * dx - n[0] * dz, cz = n[0] * dy - n[1] * dx;
        const c = Math.cos(jit), s = Math.sin(jit);
        const ux = dx * c + cx * s, uy = dy * c + cy * s, uz = dz * c + cz * s;
        const unruly = rng() < unrulyFrac;
        let len = (0.45 + 0.35 * rng()) * (1 - 0.4 * head) * (1 - 0.3 * t) * (brows.length || 1) * (1 - 0.35 * off) * CM;
        if (unruly) len *= 1.8 + rng();
        const segs = 4;
        const seg = len / segs;
        let x = a.p[0] + n[0] * 0.0001, y = a.p[1] + n[1] * 0.0001, z = a.p[2] + n[2] * 0.0001;
        _pts[0] = x; _pts[1] = y; _pts[2] = z;
        // Layered hairs: each lifts off the skin by its own amount.
        const lift0 = 0.12 + (brows.bushy || 0) * 0.15 + 0.14 * rng() + (unruly ? 0.3 : 0);
        // Hairs curve along the brow towards the lateral end.
        const bend = (rng() - 0.3) * 0.5;
        for (let i = 1; i <= segs; i++) {
            const ti = i / segs;
            const lift = lift0 * (1 - ti) - 0.05;
            const bc = Math.cos(bend * ti), bs = Math.sin(bend * ti);
            const vx = ux * bc + cx * bs * side, vy = uy * bc + cy * bs * side, vz = uz * bc + cz * bs * side;
            x += (vx + n[0] * lift) * seg; y += (vy + n[1] * lift) * seg; z += (vz + n[2] * lift) * seg;
            const o = i * 3;
            _pts[o] = x; _pts[o + 1] = y; _pts[o + 2] = z;
            skinCollide(ctx, _pts, o, 0.00015, unruly ? 0.004 : 0.0007 + (brows.bushy || 0) * 0.0008);
            x = _pts[o]; y = _pts[o + 1]; z = _pts[o + 2];
        }
        anchors.s[0] = morph.slot(a.i0); anchors.s[1] = morph.slot(a.i1); anchors.s[2] = morph.slot(a.i2); anchors.s[3] = 0;
        anchors.w[0] = a.w0; anchors.w[1] = a.w1; anchors.w[2] = a.w2; anchors.w[3] = 0;
        const white = rng() < greyP ? 1 : 0;
        // Edge hairs only a little finer and fainter: the brow keeps its full
        // height as a soft band instead of collapsing into a drawn line.
        buffer.add(_pts, segs + 1, n, rng(), (0.8 + 0.4 * rng()) * (unruly ? 1.2 : 1) * (1 - 0.2 * off), white, 1 - 0.45 * off * off, anchors);
    }
    buffer.bakeOcclusion(ctx.skull.centre, 0.25, 0.65);
    return buffer.toGeometry();
}

// ================================================================= lashes

function buildLashes(ctx, persona, morph, quality) {
    const rng = mulberry32(persona.seed ^ 0x1a5e5);
    const lp = persona.lashes || { length: 1, density: 1 };
    const { genericCm, baked } = ctx;
    const g = ctx.asset.sourcePositions;
    const buffer = new StrandBuffer(Math.round(360 * lp.density * quality + 40) * 8, morph, 'lash');
    const anchors = { s: [0, 0, 0, 0], w: [0, 0, 0, 0], tipReach: 0 };
    const lids = ctx.statics.lids;
    for (let e = 0; e < 2; e++) {
        const lid = lids[e];
        const rootVerts = lid.roots;
        if (rootVerts.length < 4) continue;
        // Eye centre (baked) matched by side.
        const sideX = genericCm[rootVerts[0] * 3] > 0 ? 1 : -1;
        const eye = ctx.eyes[0].x * sideX > 0 ? ctx.eyes[0] : ctx.eyes[1];
        const yMid = rootVerts.reduce((s, v) => s + genericCm[v * 3 + 1], 0) / rootVerts.length;
        for (const upper of [true, false]) {
            // Lid margin polyline (generic x sorted from medial to lateral).
            const vs = rootVerts.filter(v => (genericCm[v * 3 + 1] > yMid) === upper)
                .sort((p, q) => Math.abs(genericCm[p * 3]) - Math.abs(genericCm[q * 3]));
            if (vs.length < 3) continue;
            const count = Math.round((upper ? 120 : 55) * lp.density * quality);
            const tips = lid.tips;
            // Irregular spacing: lashes grow in uneven rows with small gaps
            // and pairs, and their tips gather into little clumps of 2-4.
            const us = new Float32Array(count);
            for (let k = 0; k < count; k++) us[k] = (k + 0.5 + (rng() - 0.5) * 1.6) / count;
            us.sort();
            let clumpLeft = 0, clumpU = 0, clumpK = 0;
            for (let k = 0; k < count; k++) {
                const u = Math.min(0.995, Math.max(0.005, us[k]));
                if (clumpLeft <= 0) {
                    clumpLeft = 2 + Math.floor(rng() * 3);
                    clumpU = Math.min(0.99, u + (clumpLeft - 1) * 0.5 / count);
                    clumpK = (upper ? 0.35 : 0.2) + 0.35 * rng();
                }
                clumpLeft--;
                const fi = Math.min(vs.length - 1.001, Math.max(0, u * (vs.length - 1)));
                const i0 = Math.floor(fi), f = fi - i0;
                const va = vs[i0], vb = vs[i0 + 1];
                const px = baked[va * 3] * (1 - f) + baked[vb * 3] * f;
                const py = baked[va * 3 + 1] * (1 - f) + baked[vb * 3 + 1] * f;
                const pz = baked[va * 3 + 2] * (1 - f) + baked[vb * 3 + 2] * f;
                // Direction: away from the eyeball, forward, then curling up (or down).
                let rx = px - eye.x, ry = py - eye.y, rz = pz - eye.z;
                const rl = len3(rx, ry, rz) || 1;
                rx /= rl; ry /= rl; rz /= rl;
                const lateral = u;
                const profile = Math.sin(Math.PI * Math.min(1, 0.12 + u * 0.95));
                // Irregular lengths: mixed generations of lashes, some short.
                let len = (upper ? (0.55 + 0.45 * profile) * 0.86 : (0.35 + 0.35 * profile) * 0.5) * (0.6 + 0.6 * rng()) * lp.length * CM;
                if (rng() < (upper ? 0.22 : 0.3)) len *= 0.4 + 0.25 * rng();
                const segs = upper ? 6 : 4;
                const seg = len / segs;
                let dx = rx * 0.55 + sideX * lateral * 0.3 + (rng() - 0.5) * 0.3, dy = (upper ? 0.05 + ry * 0.5 : -0.25 + ry * 0.5) + (rng() - 0.5) * 0.16, dz = 0.9 + rz * 0.3;
                let l = len3(dx, dy, dz);
                dx /= l; dy /= l; dz /= l;
                // Clump target: the direction of the clump's centre lash.
                const cdx = (clumpU - u) * 5.0 * sideX;
                // Upper lashes sweep up in a real curl (not straight spikes).
                const curl = (upper ? 0.27 : -0.1) * (0.7 + 0.6 * rng());
                let x = px, y = py, z = pz;
                _pts[0] = x; _pts[1] = y; _pts[2] = z;
                for (let i = 1; i <= segs; i++) {
                    const ti = i / segs;
                    dy += curl * (ti + 0.3);
                    dx += cdx * clumpK * ti * 0.5;
                    l = len3(dx, dy, dz);
                    dx /= l; dy /= l; dz /= l;
                    x += dx * seg; y += dy * seg; z += dz * seg;
                    _pts[i * 3] = x; _pts[i * 3 + 1] = y; _pts[i * 3 + 2] = z;
                }
                // Tip anchor: nearest lash-card vertex to 60% along the lash.
                const mi = Math.round(segs * 0.6) * 3;
                const qx = _pts[mi], qy = _pts[mi + 1], qz = _pts[mi + 2];
                let best = tips[0], bestD = Infinity;
                for (const tv of tips) {
                    const ddx = g[tv * 3] - qx, ddy = g[tv * 3 + 1] - qy, ddz = g[tv * 3 + 2] - qz;
                    const d = ddx * ddx + ddy * ddy + ddz * ddz;
                    if (d < bestD) { bestD = d; best = tv; }
                }
                anchors.s[0] = morph.slot(va); anchors.s[1] = morph.slot(vb); anchors.s[2] = morph.slot(va); anchors.s[3] = morph.slot(best);
                anchors.w[0] = 1 - f; anchors.w[1] = f; anchors.w[2] = 0;
                anchors.tipReach = 0.6;
                const n = [rx, ry, rz];
                // Lock channel = row (0 upper, 1 lower): the shader fades the
                // lower row out at broadcast size.
                buffer.add(_pts, segs + 1, n, rng(), upper ? 0.85 + 0.35 * rng() : 0.6 + 0.2 * rng(), 0, upper ? 1 : 0.7, anchors, upper ? 0 : 1);
            }
        }
    }
    return buffer.toGeometry();
}

// ============================================================ facial hair

function makeBeardDensity(persona) {
    const fh = persona.facialHair;
    const style = fh.style;
    const cheek = fh.cheekLine || 0;
    const seed = persona.seed % 89;
    const gw = fh.goateeWidth || 2.4;
    const sideburns = style === 'short_beard' || style === 'full_beard' || style === 'stubble';
    return (x, y, z) => {
        const ax = Math.abs(x);
        // Cheek line shifted per persona; ragged edge.
        const edgeN = 0.45 * noise3(x * 1.6 + seed, y * 1.6, z * 1.6) + 0.2 * noise3(x * 4.3, y * 4.3 + seed, z * 4.3);
        let v = beardField(x, y + cheek * smoothstep(1.5, 4.5, ax) - edgeN, z);
        if (sideburns) {
            // Sideburn in front of the ear up to the scalp hairline (which
            // comes down to ~2.5 cm there for ear-showing cuts), so beard and
            // hair connect instead of leaving a bare patch at the temple.
            const sb = smoothstep(6.5, 7.0, ax) * smoothstep(5.6, 4.4, z) * smoothstep(1.6, 2.4, z)
                * smoothstep(3.9, 2.5, y + edgeN * 0.5) * smoothstep(-2.5, -0.5, y);
            if (sb > v) v = sb;
        }
        if (v <= 0) return 0;
        // Organic density: patchy growth, thinner towards the cheeks and neck.
        v *= 0.8 + 0.2 * noise3(x * 2.7 + 5.3, y * 2.7, z * 2.7 + seed);
        // Soft-edged moustache: thins towards the nose and the lip corners.
        // Natural centre parting at the philtrum, sparse under the nostrils and
        // towards the corners (individual hairs show at the edges).
        const mustache = smoothstep(-3.3, -2.5, y) * smoothstep(-0.75, -1.7, y) * smoothstep(3.5, 1.4, ax) * smoothstep(9.0, 10.0, z)
            * (1 - 0.6 * Math.exp(-Math.pow(x / 0.24, 2)))
            * (0.7 + 0.3 * noise3(x * 2.2 + seed, y * 2.2, 1.7));
        // Goatee: soul patch under the lip plus a rounded chin cover that
        // follows the chin (no rectangle), ragged at the edge.
        const er = Math.sqrt(Math.pow(ax / (gw + 0.4), 2) + Math.pow((y + 7.4) / 3.1, 2)) + 0.12 * noise3(x * 2.4 + seed, y * 2.4, 3.3);
        const patch = smoothstep(1.05, 0.55, Math.sqrt(Math.pow(ax / 0.85, 2) + Math.pow((y + 5.0) / 0.95, 2)));
        const chin = Math.max(smoothstep(1.12, 0.78, er), patch) * smoothstep(6.0, 7.8, z);
        const corners = smoothstep(3.1, 2.4, ax) * smoothstep(-2.4, -3.0, y) * smoothstep(9.0, 9.8, z);
        // Lips stay bare (moustache hairs may hang over the upper lip).
        v *= 1 - smoothstep(9.3, 10.0, z) * smoothstep(3.0, 2.3, ax) * smoothstep(-2.3, -2.7, y) * smoothstep(-4.9, -4.5, y);
        if (style === 'mustache') v *= mustache;
        else if (style === 'goatee') v *= Math.max(mustache * (fh.connected ? 1 : 0.95), chin, fh.connected ? corners : 0);
        else if (style === 'short_beard' || style === 'full_beard') {
            // Natural neckline: thins out gradually down the throat (ragged, no
            // shaved line) and towards the sides of the neck.
            const neckN = 0.5 * noise3(x * 1.9 + seed, y * 1.9, z * 1.9 + 2.1) + 0.25 * noise3(x * 5.1, y * 5.1 + seed, z * 5.1);
            v *= smoothstep(-13.0, -10.2, y + neckN) * Math.min(1, 0.35 + 0.65 * smoothstep(1.5, 5.0, z + 0.4 * (y + 9.0)) + smoothstep(-9.5, -8.0, y));
        }
        return v;
    };
}

function beardDirection(g, n, out, hangs = false) {
    const ax = Math.abs(g[0]);
    const sx = Math.sign(g[0]) || 1;
    let dx, dy, dz;
    if (g[1] > -3.0 && g[1] < -0.8 && ax < 3.2 && g[2] > 9) {
        // Moustache: down and outwards from the philtrum.
        dx = sx * (0.22 + 0.6 * ax / 3.2); dy = -1; dz = 0.18;
    } else if (n[1] < -0.45) {
        // Under the jaw: towards the neck; a full beard hangs down instead,
        // which rounds its outline below the chin.
        if (hangs) { dx = sx * 0.12; dy = -1; dz = -0.35; } else { dx = sx * 0.1; dy = -0.4; dz = -1; }
    } else if (ax > 5.2 && g[1] > 0.5) {
        dx = 0; dy = -1; dz = 0.05;           // sideburns
    } else {
        dx = sx * 0.06 * smoothstep(1, 5, ax); dy = -1; dz = 0.25 * smoothstep(3, 0, ax) - 0.1;
    }
    const nd = dx * n[0] + dy * n[1] + dz * n[2];
    dx -= n[0] * nd; dy -= n[1] * nd; dz -= n[2] * nd;
    const l = len3(dx, dy, dz) || 1;
    out[0] = dx / l; out[1] = dy / l; out[2] = dz / l;
    return out;
}

function buildFacialHair(ctx, persona, morph, quality, stubbleOnly) {
    const fh = persona.facialHair;
    const style = stubbleOnly ? 'stubble' : fh.style;
    if (style === 'none') return null;
    const rng = mulberry32(persona.seed ^ (stubbleOnly ? 0x5b0b1e : 0x2545f491));
    const density = makeBeardDensity(Object.assign({}, persona, { facialHair: Object.assign({}, fh, { style }) }));
    const thresholded = (x, y, z) => {
        const v = density(x, y, z);
        return v > 0.05 ? smoothstep(0.05, 0.8, v) : 0;
    };
    const stubble = style === 'stubble';
    // (A lone moustache needs real density: a few hundred hairs read as
    // translucent needles floating over the lip.)
    const base = stubble ? 17000 : style === 'mustache' ? 1700 : style === 'goatee' ? 9000 : style === 'full_beard' ? 22000 : 15000;
    const roots = scatterRoots(ctx, rng, thresholded, thresholded, Math.round(base * quality * (0.6 + 0.5 * fh.density)));
    if (!roots.count) return null;
    const trim = (stubbleOnly ? 0.12 + 0.08 * fh.density : fh.trimLength || 0.8) * CM;
    const segs = stubble ? 2 : trim > 0.012 ? 6 : 4;
    const buffer = new StrandBuffer(roots.count * (segs + 1) + 100, morph, stubbleOnly ? 'stubble' : 'beard');
    const a = makeAnchor();
    const anchors = { s: [0, 0, 0, 0], w: [0, 0, 0, 0] };
    const greyP = Math.min(1, (persona.hair.grey || 0) * 1.15 + (persona.ageT > 0.5 ? 0.08 : 0));
    const dir = _comb;
    for (let k = 0; k < roots.count; k++) {
        anchorAt(ctx, roots, k, a);
        const g = a.g, n = a.n;
        beardDirection(g, n, dir, style === 'full_beard');
        const edge = 1 - smoothstep(0.1, 0.6, roots.dens[k]);
        const isMoustache = g[1] > -3.0 && g[1] < -0.8 && Math.abs(g[0]) < 3.2 && g[2] > 9;
        // Edge hairs shorter, so the beard grades into stubble at its border.
        let len = trim * (0.65 + 0.6 * rng()) * (1 - 0.65 * edge);
        const moHair = isMoustache && !stubble;
        if (moHair) {
            // Moustache hairs grow down and out from the philtrum and end just
            // over the lip line: length from the root height, shorter and
            // sparser towards the corners, ragged (no cut edge).
            const ax = Math.abs(g[0]);
            const reach = (g[1] + 3.45 + 0.8 * (rng() - 0.45)) * CM * (1 + 0.35 * ax / 3.2);
            len = Math.min(trim * (style === 'mustache' ? 1.25 : 1.0), Math.max(0.25 * CM, reach)) * (0.75 + 0.4 * rng()) * (1 - 0.35 * smoothstep(1.8, 3.2, ax));
        }
        if (!stubble && g[1] < -6.5 && style === 'full_beard') len *= 1 + 0.4 * smoothstep(-6.5, -9.5, g[1]);
        if (!stubble && (style === 'full_beard' || style === 'short_beard') && g[1] < -5.5) {
            // Rounded outline: longest at the chin, shorter towards the jaw angle.
            const ax = Math.abs(g[0]);
            len *= (1 + 0.3 * Math.exp(-Math.pow(ax / 2.8, 2))) * (1 - 0.3 * smoothstep(3.5, 6.5, ax));
        }
        const seg = len / segs;
        // Beard hair is wiry: random bend in the tangent plane and a low lift.
        // Flow varies in coherent patches (locks) rather than per hair.
        const flowN = noise3(g[0] * 0.9 + 3.1, g[1] * 0.9, g[2] * 0.9);
        // Longer beards: curl is coherent over small patches (soft locks), with
        // little per-hair scatter, so it reads soft instead of wiry.
        const curlN = noise3(g[0] * 2.1 + 1.7, g[1] * 2.1, g[2] * 2.1 + 4.4);
        const jit = stubble ? (rng() - 0.5) * 1.0 : moHair ? flowN * 0.2 + (rng() - 0.5) * 0.3
            : flowN * 0.7 + (rng() - 0.5) * (style === 'full_beard' ? 0.12 : 0.22);
        const cx = n[1] * dir[2] - n[2] * dir[1], cy = n[2] * dir[0] - n[0] * dir[2], cz = n[0] * dir[1] - n[1] * dir[0];
        const c = Math.cos(jit), s = Math.sin(jit);
        let ux = dir[0] * c + cx * s, uy = dir[1] * c + cy * s, uz = dir[2] * c + cz * s;
        // Every hair is curved: moustache hairs bend outwards over the lip
        // (away from the philtrum), beard hairs follow coherent curl patches.
        const sx = Math.sign(g[0]) || 1;
        const curl = stubble ? (rng() - 0.5) * 0.7 : moHair ? sx * (0.25 + 0.35 * rng()) + (rng() - 0.5) * 0.25
            : style === 'full_beard' ? (rng() - 0.5) * 0.3 + curlN * 0.7 + flowN * 0.15 : (rng() - 0.5) * 0.5 + flowN * 0.35 + curlN * 0.3;
        // Low lift: hairs leave the skin at a shallow angle and lie down along it.
        const lift0 = stubble ? 0.35 + 0.25 * rng() : moHair ? 0.05 + 0.08 * rng() : 0.12 + 0.12 * rng();
        let x = a.p[0] + n[0] * 0.0001, y = a.p[1] + n[1] * 0.0001, z = a.p[2] + n[2] * 0.0001;
        _pts[0] = x; _pts[1] = y; _pts[2] = z;
        // (Close to the skin: the hairs lie in a thin layer instead of standing
        // off it as straight needles.)
        const maxH = stubble ? 0.0008 : Math.max(0.0008, len * (style === 'full_beard' ? 0.3 : 0.18));
        const hanging = !stubble && n[1] < -0.3;
        for (let i = 1; i <= segs; i++) {
            const ti = i / segs;
            const bc = Math.cos(curl * ti), bs = Math.sin(curl * ti);
            const vx = ux * bc + cx * bs, vy = uy * bc + cy * bs, vz = uz * bc + cz * bs;
            const lift = lift0 * Math.pow(1 - ti, 1.5) - (stubble ? 0 : 0.06 * ti);
            x += (vx * (1 - lift) + n[0] * lift) * seg;
            y += (vy * (1 - lift) + n[1] * lift) * seg - (hanging ? seg * 0.3 * ti : 0);
            z += (vz * (1 - lift) + n[2] * lift) * seg;
            const o = i * 3;
            _pts[o] = x; _pts[o + 1] = y; _pts[o + 2] = z;
            skinCollide(ctx, _pts, o, 0.0002 + (stubble ? 0 : 0.0004 * ti), hanging ? Math.max(maxH, len * 0.45) : maxH);
            x = _pts[o]; y = _pts[o + 1]; z = _pts[o + 2];
        }
        anchors.s[0] = morph.slot(a.i0); anchors.s[1] = morph.slot(a.i1); anchors.s[2] = morph.slot(a.i2); anchors.s[3] = 0;
        anchors.w[0] = a.w0; anchors.w[1] = a.w1; anchors.w[2] = a.w2; anchors.w[3] = 0;
        const lock = 0.5 + 0.5 * noise3(g[0] * 1.3 + 9.7, g[1] * 1.3, g[2] * 1.3);
        // Moustache: finer, partly translucent hairs so it shows structure
        // instead of reading as a solid slab; full beards slightly finer too.
        const mo = moHair ? 0.8 : style === 'full_beard' ? 0.85 : 1;
        buffer.add(_pts, segs + 1, n, rng(), (0.8 + 0.4 * rng()) * (1 - 0.3 * edge) * mo, strandWhite(rng, greyP), (1 - 0.45 * edge) * (moHair ? 0.8 + 0.2 * rng() : 1), anchors, moHair ? rng() : lock);
    }
    // (A lone moustache is a thin layer: little self-shadowing, so it does not
    // read as a dark pad.)
    if (!stubble) buffer.bakeOcclusion(new THREE.Vector3(0, ctx.skull.centre.y - 0.07, ctx.skull.centre.z - 0.01), style === 'mustache' ? 0.45 : 0.9, style === 'mustache' ? 0.55 : 0.3);
    const lodCounts = buffer.shuffleForLod(persona.seed ^ (stubbleOnly ? 0x5ab1e : 0xbea2d), LOD_FRACTIONS.facial);
    const geo = buffer.toGeometry();
    if (geo) geo.userData.lodCounts = lodCounts;
    return geo;
}

// ============================================================ hair system

function linearLuma(c) {
    return c.r * 0.2126 + c.g * 0.7152 + c.b * 0.0722;
}

/**
 * Owns the groom materials (created once) and the per-speaker groom meshes.
 * `influences` is the renderer's expression influence array (asset order),
 * read every frame to move the facial grooms.
 */
export class HairSystem {
    constructor(deformUniforms, influences) {
        this.deformUniforms = deformUniforms;
        this.influences = influences;
        this.scalp = createStrandMaterials(deformUniforms, createStrandUniforms(), 'hair', false, { defines: { HAIR_SCALP: '' } });
        // Hairline, mass-edge and flyaway hairs: same look (shared uniforms),
        // blended with true coverage in front of the mass.
        this.scalpFine = createStrandMaterials(deformUniforms, this.scalp.uniforms, 'hair-fine', false, { blend: true, defines: { HAIR_SCALP: '' } });
        this.brow = createStrandMaterials(deformUniforms, createStrandUniforms(), 'brow', true, { blend: true });
        this.beard = createStrandMaterials(deformUniforms, createStrandUniforms(), 'beard', true);
        this.stubble = createStrandMaterials(deformUniforms, createStrandUniforms(), 'stubble', true);
        // Stubble blends (sorted with the skin, no depth write) instead of
        // alpha-to-coverage: low coverage then reads as a soft shadow, not as
        // dithered dots.
        Object.assign(this.stubble.material, { alphaToCoverage: false, transparent: true, depthWrite: false, alphaTest: 0.005 });
        this.lash = createStrandMaterials(deformUniforms, createStrandUniforms(), 'lash', true, { blend: true, defines: { HAIR_LASH: '' } });
        this.capUniforms = {
            uCapColor: { value: new THREE.Color(0.03, 0.025, 0.02) },
            uCapStrength: { value: 0.85 },
            uMorphTex: { value: null }
        };
        this.capMaterial = createCapMaterial(deformUniforms, this.capUniforms);
        this.morph = null;
        // Current quality tier, held in an object so per-speaker state capture
        // and restore (which copies plain fields) never reverts a tier change.
        this.lod = { tier: 'high' };
    }

    /** Quality tier ('high' | 'medium' | 'low'); takes effect next frame, no rebuild. */
    setTier(tier) {
        if (!HAIR_TIERS.includes(tier)) return false;
        this.lod.tier = tier;
        return true;
    }

    get tier() {
        return this.lod.tier;
    }

    _configure(persona, skinUniforms) {
        const hair = persona.hair;
        const pig = new THREE.Color(hair.color[0], hair.color[1], hair.color[2]);
        const grey = new THREE.Color(hair.greyColor[0], hair.greyColor[1], hair.greyColor[2]);
        // Unpigmented hair is a warm off-white; per-strand variation in the shader.
        const white = grey.clone().lerp(new THREE.Color(0.5, 0.47, 0.41), 0.55).multiplyScalar(0.6);
        const lum = linearLuma(pig);
        // Light hair: ashier and compressed so blond does not read as painted
        // yellow; saturated auburn pulled towards brown.
        const sat = Math.max(pig.r, pig.g, pig.b) > 0 ? 1 - Math.min(pig.r, pig.g, pig.b) / Math.max(pig.r, pig.g, pig.b) : 0;
        const pigS = pig.clone().lerp(new THREE.Color(lum, lum, lum), smoothstep(0.05, 0.3, lum) * 0.15 + smoothstep(0.7, 0.95, sat) * 0.35);
        if (lum > 0.06) pigS.multiplyScalar((0.06 + (lum - 0.06) * 0.5) / lum);
        const sc = this.scalp.uniforms;
        sc.uHairColor.value.copy(pigS);
        sc.uHairWhite.value.copy(white);
        // Long styles: each ribbon stands for a few hairs so the mass reads full
        // (no see-through curtain); short crops slightly thicker for even cover.
        const longStyle = ['bob', 'shoulder', 'long', 'pixie', 'medium'].includes(hair.style);
        const gatheredStyle = GATHER_STYLES.has(hair.style);
        const shortCutStyle = ['bald', 'bald_fringe', 'buzz', 'crew', 'short_side', 'side_part', 'swept', 'receding'].includes(hair.style);
        // (Slightly finer and less boosted than before: at the app framing each
        // ribbon was a near-opaque 0.55 px band, which merged the mass into a
        // smooth shell.)
        sc.uHairWidth.value = (longStyle ? 0.000118 : hair.style === 'buzz' ? 0.00014 : 0.00011) * (hair.thickness || 1);
        sc.uSpecStrength.value = 0.22 * (1 - 0.4 * hair.grey) * (1 - smoothstep(0.1, 0.35, lum) * 0.35);
        sc.uSpecShift.value = 0.06 + (hair.curl || 0) * 0.05;
        sc.uSpecPower.value = longStyle ? 45 : 70;
        // (Grey hair: little root darkening, which reads as a dark band
        // along the hairline.)
        // (Short cuts: most of a short strand is "root", so strong root
        // darkening makes the sides read as a dark painted band.)
        sc.uRootDark.value = (shortCutStyle ? 0.78 : 0.62) + (shortCutStyle ? 0.15 : 0.25) * smoothstep(0.3, 0.9, hair.grey);
        sc.uTipLight.value = 0.1 + (hair.lighten || 0) * 0.6;
        sc.uVariation.value = 0.45 + (hair.lighten || 0);
        sc.uLockVariation.value = longStyle ? 0.34 : 0.45;     // (strong per-lock tone reads as stripes at broadcast size)
        sc.uTransmission.value = 0.6 + smoothstep(0.05, 0.3, lum) * 0.6;
        // Short cuts lie close to the scalp: shadowed by it, little sheen.
        const shortCut = ['bald', 'bald_fringe', 'buzz', 'crew', 'short_side', 'side_part', 'swept', 'receding'].includes(hair.style);
        sc.uSkinOcclude.value = shortCut ? 0.6 : 0.25;
        sc.uSpecMax.value = shortCut ? 0.06 : 0.07;
        sc.uCovAlpha.value = longStyle ? 0.38 : 0.45;
        sc.uCovGain.value = 2;
        sc.uGreyBlend.value = Math.min(longStyle ? 0.85 : 0.7, hair.grey * (longStyle ? 1.3 : 0.9));
        sc.uTaper.value = longStyle ? 0.22 : 0.25;     // fine tapered ends (density carries the mass)
        // Break the sheen into irregular patches (no stripy highlight band on a
        // smooth shell); ends of hanging hair fade out over a longer stretch.
        sc.uSpecWobble.value = longStyle || gatheredStyle ? 0.16 : 0.1;
        sc.uSpecLockShift.value = longStyle || gatheredStyle ? 0.22 : 0.12;
        sc.uTipFade.value = longStyle ? 0.62 : 0.75;

        // Beard: same melanin, a touch redder, greys earlier; matte.
        const fh = persona.facialHair;
        const beardPig = pigS.clone().multiply(new THREE.Color(1.0 + 0.12 * (fh.redTint || 0), 0.95, 0.88)).multiplyScalar(0.9);
        // Facial hair matches the scalp colour (a little darker and less
        // saturated in mass); per-strand variation comes from the shader.
        const bpl = linearLuma(beardPig);
        beardPig.lerp(new THREE.Color(bpl, bpl, bpl), 0.2);
        const bpMax = Math.max(0.012, Math.min(lum * (fh.style === 'mustache' ? 1.0 : 0.85), 0.05 + lum * 0.3) + 0.004);
        if (linearLuma(beardPig) > bpMax) beardPig.multiplyScalar(bpMax / linearLuma(beardPig));
        // Facial hair lies on the skin: shadowed by it (no rim-light glitter),
        // highlights clamped low, coverage-true alpha (no pixel-width boost).
        for (const u of [this.beard.uniforms, this.stubble.uniforms]) {
            u.uHairColor.value.copy(beardPig);
            u.uHairWhite.value.copy(white).multiplyScalar(0.52);
            u.uSpecStrength.value = 0.04;
            u.uSpecPower.value = 24;
            u.uSpecShift.value = 0.1;
            u.uRootDark.value = 0.45;
            u.uTipLight.value = 0.05;
            u.uTransmission.value = 0.15;
            u.uVariation.value = 0.5;
            u.uSkinOcclude.value = 1;
            u.uSpecMax.value = 0.025;
            u.uGreyBlend.value = Math.min(0.8, 0.15 + hair.grey * 1.1);
            u.uLockVariation.value = 0.45;
        }
        this.beard.uniforms.uHairWidth.value = 0.00012;
        // Full beards: sub-pixel hairs fade more, so the mass reads soft.
        // (Lower = more boost for sub-pixel hairs: a full beard reads opaque.)
        this.beard.uniforms.uCovAlpha.value = fh.style === 'full_beard' ? 0.5 : fh.style === 'mustache' ? 0.55 : 0.62;
        // A lone moustache: light roots and a soft sheen, so single hairs and
        // the skin between them read instead of a dark mass.
        if (fh.style === 'mustache') {
            this.beard.uniforms.uRootDark.value = 0.8;
            this.beard.uniforms.uSpecStrength.value = 0.07;
            this.beard.uniforms.uSpecMax.value = 0.035;
        }
        this.beard.uniforms.uSkinOcclude.value = 0.8;
        this.stubble.uniforms.uHairWidth.value = 0.00006;
        this.stubble.uniforms.uTaper.value = 0.5;
        this.stubble.uniforms.uCovAlpha.value = 1;
        // Stubble is mostly a dark sub-pixel fade (with the skin's beard
        // shadow underneath) rather than discrete dashes.
        this.stubble.uniforms.uOpacityScale.value = 0.45;
        this.stubble.uniforms.uSpecMax.value = 0.01;
        this.stubble.uniforms.uHairWhite.value.multiplyScalar(0.7);
        this.stubble.uniforms.uGreyBlend.value = Math.min(0.9, hair.grey * 1.2);

        // Brows: darker and less saturated than scalp hair.
        const bu = this.brow.uniforms;
        const browC = new THREE.Color(...persona.brows.color);
        const bl = linearLuma(browC);
        browC.lerp(new THREE.Color(bl, bl, bl), 0.3).multiplyScalar((persona.female ? 0.85 : 0.82) + 0.2 * (1 - smoothstep(0.02, 0.2, bl)));
        // Brows read a little darker than the scalp (light hair most of all),
        // but never black-drawn: dark hair keeps a soft brown floor.
        const blMax = Math.max(0.014, linearLuma(pigS) * (persona.female ? 0.85 : 0.8));
        const blMin = persona.female ? 0.018 : 0.017;
        if (linearLuma(browC) < blMin) browC.lerp(new THREE.Color(blMin * 1.3, blMin * 0.95, blMin * 0.7), 0.6);
        const bl2 = linearLuma(browC);
        // Greying brows: the remaining pigmented hairs stay fairly dark, so
        // the brow reads salt and pepper rather than a pale band.
        const blCap = blMax * (1 - 0.5 * smoothstep(0.2, 0.9, hair.grey));
        if (bl2 > blCap) browC.multiplyScalar(blCap / bl2);
        // Keep brows a neutral-warm brown (ashy light hair turns olive otherwise).
        const bl3 = linearLuma(browC);
        browC.lerp(new THREE.Color(bl3 * 1.18, bl3 * 0.98, bl3 * 0.8), 0.45);
        bu.uHairColor.value.copy(browC);
        // Grey brows: warm, muted salt and pepper (individual white hairs
        // among pigmented ones), never a pale band brighter than the skin.
        bu.uHairWhite.value.copy(white).multiplyScalar(0.5).multiply(new THREE.Color(1.1, 1.0, 0.84));
        // True-coverage brows: real brow hair diameters (coarser than scalp
        // vellus); the soft fill at distance comes from coverage, not a boost.
        bu.uHairWidth.value = (persona.female ? 0.00009 : 0.000105) * (1 + 0.2 * hair.grey);
        bu.uSpecStrength.value = 0.08;
        bu.uSpecPower.value = 40;
        bu.uRootDark.value = 0.7;
        bu.uTaper.value = 0.2;
        bu.uCovGain.value = persona.female ? 2.6 : 2.3;       // each ribbon stands for a few hairs (overlap, shadow)
        bu.uCovGainFar.value = persona.female ? 0.4 : 0.45;
        bu.uTransmission.value = 0.1;
        bu.uSkinOcclude.value = 1;
        bu.uSpecMax.value = 0.03;
        // (Greying brows: pigmented hairs lighten too, so the brow stays one
        // continuous soft band instead of dark dots among invisible ones.)
        bu.uGreyBlend.value = Math.min(0.45, hair.grey * 0.5);

        // Lashes: near black-brown regardless of scalp colour.
        const lu = this.lash.uniforms;
        const lashC = pig.clone().multiplyScalar(0.35).lerp(new THREE.Color(0.012, 0.009, 0.007), 0.65);
        if (persona.lashes && persona.lashes.mascara) lashC.setRGB(0.006, 0.005, 0.005);
        lu.uHairColor.value.copy(lashC);
        lu.uHairWidth.value = persona.lashes && persona.lashes.mascara ? 0.00016 : 0.00011;
        lu.uTaper.value = 0.15;
        lu.uSpecStrength.value = 0.25;
        lu.uSpecPower.value = 80;
        lu.uRootDark.value = 1;
        lu.uCovGain.value = 1.3;
        lu.uCovGainFar.value = 0.5;
        lu.uVariation.value = 0.2;
        lu.uTransmission.value = 0.1;
        lu.uSkinOcclude.value = 0.3;
        lu.uSpecMax.value = 0.05;

        // Hair cap: dense hair seen at the base reads darker than single strands.
        // (Gathered hair: thin strands over the temples show the cap; close
        // to the strand tone so it never reads as a dark wedge.)
        const gathered = hair.style === 'updo' || hair.style === 'ponytail';
        const capC = pigS.clone().lerp(white, Math.min(1, hair.grey * 1.05)).multiplyScalar((longStyle || hair.style === 'buzz' ? 0.7 : gathered ? 0.78 : 0.55) + 0.25 * hair.grey);
        this.capUniforms.uCapColor.value.copy(capC);
        this.capUniforms.uCapStrength.value = hair.style === 'bald' ? 0.45 : longStyle ? 0.95 : hair.style === 'buzz' ? 0.82 : 0.8;

        // Skin-painted layers under the strands (owned by the skin shader).
        if (skinUniforms) {
            const s = skinUniforms;
            if (s.uHairColor) s.uHairColor.value.copy(beardPig).lerp(white, Math.min(1, hair.grey * 1.1) * 0.6);
            if (s.uScalpCoverage) s.uScalpCoverage.value = 0;     // replaced by the hair cap
            if (s.uBrowColor) s.uBrowColor.value.copy(browC);
            if (s.uBrowThreshold) s.uBrowThreshold.value = (persona.female ? 0.7 : 0.62) - persona.brows.thickness * 0.2;
            // (Painted follicle shading under the strands: filtered, so it
            // carries part of the brow tone at distance without aliasing.)
            if (s.uBrowDensity) s.uBrowDensity.value = 1.35 * ((persona.female ? 0.15 : 0.22) + persona.brows.density * (persona.female ? 0.14 : 0.18));
            if (s.uBeardDensity) {
                s.uBeardDensity.value = fh.style === 'none' ? (persona.female ? 0 : 0.2 + 0.15 * persona.ageT)
                    : fh.style === 'stubble' ? 0.7 + fh.density * 0.25 : fh.style === 'mustache' ? 0.3 : fh.style === 'goatee' ? 0.45 : 0.95;
            }
            if (s.uBeardThreshold) s.uBeardThreshold.value = 0.32;
        }
    }

    /**
     * Builds the groom meshes for a persona. Returns { meshes, dispose, ms }.
     * options: { quality, torso, headInfo, skinUniforms, lashStripMaterial }
     */
    build(asset, baked, bakedNormals, persona, options = {}) {
        const stages = this.buildStaged(asset, baked, bakedNormals, persona, options);
        let step = stages.next();
        while (!step.done) step = stages.next();
        return step.value;
    }

    /**
     * Same as build(), as a generator that yields between stages (scalp is the
     * one heavy stage, ~60-320 ms; the others are a few ms each) so a caller
     * can spread a speaker change over frames:
     *   const it = hair.buildStaged(...); ... it.next() per frame until done;
     *   the final `value` is build()'s result. Materials are only reconfigured
     *   at the first step, and the morph texture is switched at the last one,
     *   so the previous groom keeps rendering correctly until then.
     */
    *buildStaged(asset, baked, bakedNormals, persona, options = {}) {
        const t0 = performance.now();
        let paused = 0;
        const pause = function* () { const p = performance.now(); yield; paused += performance.now() - p; };
        const quality = options.quality ?? 1;
        const ctx = buildHeadContext(asset, baked, bakedNormals);
        const torso = options.torso ? torsoCollider(options.torso) : null;
        const faceGuard = options.headInfo ? createFaceGuard(options.headInfo) : null;
        const morph = new GroomMorph(asset.sourceCount);
        const timings = {};
        let t = performance.now();
        const lap = name => { const now = performance.now(); timings[name] = Math.round(now - t); t = now; };
        // Scalp: the heavy stage, grown in time slices across frames.
        const scalpIt = scalpHairStages(ctx, persona, quality, torso, faceGuard, options.sliceMs ?? 12);
        let scalpMs = 0;
        let sr = scalpIt.next();
        scalpMs += performance.now() - t;
        while (!sr.done) {
            yield* pause();
            t = performance.now();
            sr = scalpIt.next();
            scalpMs += performance.now() - t;
        }
        const scalpGeo = sr.value;
        timings.scalp = Math.round(scalpMs);
        yield* pause(); t = performance.now();
        const capGeo = buildHairCap(ctx, persona, morph); lap('cap');
        yield* pause(); t = performance.now();
        const browGeo = buildBrows(ctx, persona, morph, quality); lap('brows');
        const lashGeo = buildLashes(ctx, persona, morph, quality); lap('lashes');
        yield* pause(); t = performance.now();
        const fh = persona.facialHair.style;
        const beardGeo = fh !== 'none' && fh !== 'stubble' ? buildFacialHair(ctx, persona, morph, quality, false) : null;
        let beardMs = performance.now() - t;
        yield* pause(); t = performance.now();
        // (Also under full beards: the stubble ring is the soft edge between
        // the beard and clean skin.)
        const stubbleGeo = !persona.female && fh !== 'none' ? buildFacialHair(ctx, persona, morph, quality, true) : null;
        beardMs += performance.now() - t;
        timings.beard = Math.round(beardMs);
        yield* pause(); t = performance.now();
        morph.finalize(asset);
        lap('morph');
        // Switch over: shared materials take the new persona's look now.
        this._configure(persona, options.skinUniforms);
        if (options.lashStripMaterial) options.lashStripMaterial.visible = false;   // strand lashes replace the cards
        this.morph = morph;
        for (const m of [this.brow, this.beard, this.stubble, this.lash]) m.uniforms.uMorphTex.value = morph.texture;
        this.capUniforms.uMorphTex.value = morph.texture;

        const meshes = [];
        const influences = this.influences;
        const self = this;
        const onBefore = function (renderer, scene, camera) {
            // Pixel footprint for the minimum ribbon width (camera or shadow map).
            const u = this.userData.uniforms;
            if (u) {
                const target = renderer.getRenderTarget();
                const h = target ? target.height : renderer.domElement.height;
                const p11 = camera.projectionMatrix.elements[5];
                // Shadow map: wider ribbons so thin strands cast a smooth, filtered
                // shadow instead of a dotted one.
                if (camera.isOrthographicCamera) { u.uPixelScale.value = 0; u.uPixelOrtho.value = 8 / (p11 * h); }
                else { u.uPixelScale.value = 2 / (p11 * h); u.uPixelOrtho.value = 0; }
                this.material.uniformsNeedUpdate = true;
            }
            // Level of detail: draw the tier's strand prefix, compensate width,
            // sub-pixel fade and opacity (per groom, from its own base values).
            const tier = self.lod.tier;
            const comp = LOD_COMPENSATION[tier];
            const lodCounts = this.geometry.userData.lodCounts;
            if (lodCounts) {
                const full = this.geometry.index.count;
                this.geometry.setDrawRange(0, tier === 'high' ? full : lodCounts[tier] || full);
                const b = this.userData.lodBase;
                u.uHairWidth.value = b.width * comp.width;
                u.uCovAlpha.value = b.cov * comp.cov;
                u.uOpacityScale.value = Math.min(1, b.opacity * comp.opacity);
            } else if (this.userData.capBase !== undefined) {
                self.capUniforms.uCapStrength.value = Math.min(1, this.userData.capBase * comp.cap);
                this.material.uniformsNeedUpdate = true;
            }
            if (this.userData.morph && self.morph) self.morph.update(influences, renderer.info.render.frame);
        };
        // Shadow pass: the key light's shadow is filtered over several mm, so
        // a sparse, wider-ribboned subset of the strands (the 'shadow' prefix)
        // casts the same soft shadow at a fifth of the triangles.
        const onBeforeShadow = function () {
            const lodCounts = this.geometry.userData.lodCounts;
            const g = this.geometry;
            const u = this.userData.uniforms;
            this.userData.shadowSaved = { start: g.drawRange.start, count: g.drawRange.count, width: u.uHairWidth.value };
            const full = g.index.count;
            const n = lodCounts[SHADOW_TIER] || full;
            if (n < Math.min(full, g.drawRange.count)) {
                g.setDrawRange(0, n);
                u.uHairWidth.value = this.userData.lodBase.width * LOD_COMPENSATION[SHADOW_TIER].width;
            }
        };
        const onAfterShadow = function () {
            const s = this.userData.shadowSaved;
            if (!s) return;
            this.geometry.setDrawRange(s.start, s.count);
            this.userData.uniforms.uHairWidth.value = s.width;
        };
        const add = (geometry, mats, name, { cast = true, morphing = false, order = 0 } = {}) => {
            if (!geometry) return;
            const mesh = new THREE.Mesh(geometry, mats.material);
            mesh.name = name;
            mesh.customDepthMaterial = mats.depth;
            mesh.castShadow = cast;
            mesh.receiveShadow = true;
            mesh.frustumCulled = false;
            mesh.renderOrder = order;
            mesh.userData.uniforms = mats.uniforms;
            mesh.userData.morph = morphing;
            const u = mats.uniforms;
            mesh.userData.lodBase = { width: u.uHairWidth.value, cov: u.uCovAlpha.value, opacity: u.uOpacityScale.value };
            mesh.onBeforeRender = onBefore;
            if (cast && geometry.userData.lodCounts) {
                mesh.onBeforeShadow = onBeforeShadow;
                mesh.onAfterShadow = onAfterShadow;
            }
            meshes.push(mesh);
        };
        if (capGeo) {
            const cap = new THREE.Mesh(capGeo, this.capMaterial);
            cap.name = 'hair-cap';
            cap.receiveShadow = true;
            cap.frustumCulled = false;
            cap.renderOrder = 1;
            cap.userData.morph = true;
            cap.userData.capBase = this.capUniforms.uCapStrength.value;
            cap.onBeforeRender = onBefore;
            meshes.push(cap);
        }
        // Blended grooms draw after the hair cap (1) and the eye overlays (2),
        // before glasses lenses (4): they write no depth.
        add(scalpGeo, this.scalp, 'hair');
        add(scalpGeo && scalpGeo.userData.fine, this.scalpFine, 'hair-fine', { cast: false, order: 3 });
        add(browGeo, this.brow, 'brows', { cast: false, morphing: true, order: 3 });
        add(lashGeo, this.lash, 'lashes', { cast: false, morphing: true, order: 3 });
        add(beardGeo, this.beard, 'beard', { morphing: true });
        add(stubbleGeo, this.stubble, 'stubble', { cast: false, morphing: true });
        this.lastTimings = timings;
        return { meshes, dispose: () => morph.dispose(), ms: performance.now() - t0 - paused, timings };
    }

    dispose() {
        for (const m of [this.scalp, this.scalpFine, this.brow, this.beard, this.stubble, this.lash]) {
            m.material.dispose();
            m.depth.dispose();
        }
        this.capMaterial.dispose();
        if (this.morph) this.morph.dispose();
    }
}
