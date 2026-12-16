// Physically motivated skin for the synthetic head.
//
// MeshPhysicalMaterial + shader patches:
//  * albedo from a two-layer chromophore model: per-speaker melanin,
//    haemoglobin (oxygenated / venous) and carotene concentrations, modulated
//    by baked maps (sun-exposed planes, flushing zones, periorbital venous
//    tint, freckles/lentigines, mottling) – no flat colour tinting;
//  * pre-integrated subsurface scattering: a diffusion-profile LUT indexed by
//    N.L and baked surface curvature, evaluated per colour channel with
//    progressively more detailed normals (red scatters furthest), plus a
//    red-shifted shadow penumbra;
//  * dual-lobe GGX specular (Fresnel F0 = 0.028) with the lobes widened for
//    the size of the studio softboxes, regional roughness (oily T-zone, moist
//    lips) and tiling pore micro-normals that break up the highlights;
//  * thin-tissue transmission (ears, nostrils, eyelids) for back/rim light;
//  * texture-space ray-traced ambient occlusion with a scattering tint, used
//    for diffuse and specular occlusion (eye sockets, nostrils, lip corners).
import * as THREE from 'three';
import { neutralPhotoTexture, neutralSmearTexture, applyPhotoSkin } from './photo_skin.js';
import { patchHeadMaterial, MOUTH_FWD_VARYING, MOUTH_FWD_VERTEX, MOUTH_CAVITY_PARS, SOFT_SHADOW_PARS } from './shader_lib.js';

// --------------------------------------------------------------- LUT ----
// Sum-of-Gaussians skin diffusion profile (variance mm^2, RGB weights).
const SKIN_PROFILE = [
    [0.0064, [0.233, 0.455, 0.649]],
    [0.0484, [0.100, 0.336, 0.344]],
    [0.187, [0.118, 0.198, 0.0]],
    [0.567, [0.113, 0.007, 0.007]],
    [1.99, [0.358, 0.004, 0.0]],
    [7.41, [0.078, 0.0, 0.0]]
];
// Curvature axis of the LUT spans 0 .. CURV_MAX (1/mm); must match the bake.
const CURV_MAX = 0.5;
let skinLutCache = null;

/** Pre-integrated skin diffuse LUT: x = N.L * 0.5 + 0.5, y = curvature. */
export function createSkinLut() {
    if (skinLutCache) return skinLutCache;
    const W = 96, H = 48, S = 160;
    const data = new Uint8Array(W * H * 4);
    const prof = new Float32Array(S * 3);
    const xs = new Float32Array(S);
    for (let j = 0; j < H; j++) {
        const c = (j + 0.5) / H;
        const k = Math.max(1e-4, c * CURV_MAX);
        const r = 1 / k;                                   // mm
        const sMax = Math.min(Math.PI * r, 9);
        // Profile weight per arc sample (independent of N.L).
        const den = [0, 0, 0];
        for (let s = 0; s < S; s++) {
            const arc = ((s + 0.5) / S * 2 - 1) * sMax;
            const x = arc / r;
            const d = 2 * r * Math.sin(Math.abs(x) / 2);
            xs[s] = x;
            for (let ch = 0; ch < 3; ch++) prof[s * 3 + ch] = 0;
            for (const [v, w] of SKIN_PROFILE) {
                const g = Math.exp(-d * d / (2 * v)) / (2 * Math.PI * v);
                for (let ch = 0; ch < 3; ch++) prof[s * 3 + ch] += w[ch] * g;
            }
            for (let ch = 0; ch < 3; ch++) den[ch] += prof[s * 3 + ch];
        }
        for (let i = 0; i < W; i++) {
            const nl = ((i + 0.5) / W) * 2 - 1;
            const theta = Math.acos(Math.max(-1, Math.min(1, nl)));
            const num = [0, 0, 0];
            for (let s = 0; s < S; s++) {
                const lit = Math.max(0, Math.cos(theta + xs[s]));
                if (lit === 0) continue;
                num[0] += prof[s * 3] * lit;
                num[1] += prof[s * 3 + 1] * lit;
                num[2] += prof[s * 3 + 2] * lit;
            }
            const o = (j * W + i) * 4;
            for (let ch = 0; ch < 3; ch++) {
                const val = den[ch] > 0 ? num[ch] / den[ch] : Math.max(0, nl);
                // Stored with a 1/2.2 curve for precision near the terminator.
                data[o + ch] = Math.round(Math.pow(Math.min(1, val), 1 / 2.2) * 255);
            }
            data[o + 3] = 255;
        }
    }
    const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat, THREE.UnsignedByteType);
    tex.colorSpace = THREE.NoColorSpace;
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearFilter;
    tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    skinLutCache = tex;
    return tex;
}

export function createSkinUniforms(textures) {
    return {
        tSkinMaps: { value: textures.skinMaps },
        tSkinMaps2: { value: textures.skinMaps2 },
        tSkinMaps3: { value: textures.skinMaps3 },
        tSkinNormal: { value: textures.skinNormal },
        tSkinMicro: { value: textures.skinMicro },
        tSkinLut: { value: createSkinLut() },
        // Chromophore concentrations (relative units, see applySkinPersona).
        uMelanin: { value: 0.7 },
        uHemoglobin: { value: 0.28 },
        uCarotene: { value: 0.1 },
        uRedness: { value: 0.5 },
        uSpotAmount: { value: 0.2 },
        uSpotOffset: { value: new THREE.Vector2(0, 0) },
        uLipColor: { value: new THREE.Color(0.5, 0.2, 0.19) },
        uLipStrength: { value: 0.0 },
        uHairColor: { value: new THREE.Color(0.06, 0.045, 0.03) },
        uBrowColor: { value: new THREE.Color(0.05, 0.035, 0.025) },
        uBrowThreshold: { value: 0.55 },
        uBrowDensity: { value: 0.7 },
        uBeardDensity: { value: 0.0 },
        uBeardThreshold: { value: 0.35 },
        uScalpCoverage: { value: 0.0 },
        uScalpThreshold: { value: 0.5 },
        uAge: { value: 0.3 },
        uPeri: { value: 0.35 },
        uMottle: { value: 0.35 },
        uMakeup: { value: 0.0 },
        uMicroScale: { value: 9.0 },
        uMicroStrength: { value: 0.5 },
        uSssWidth: { value: 1.0 },
        uTranslucency: { value: 1.0 },
        uMouthOpen: { value: 0.0 },
        uSkinDebug: { value: 0 },
        // Photo-derived fine detail (photo_skin.js): two base maps, their mix,
        // overall strength, and 0 until the persona's maps have loaded.
        tPhotoA: { value: neutralPhotoTexture() },
        tPhotoB: { value: neutralPhotoTexture() },
        uPhotoMix: { value: 0.5 },
        uPhotoAmt: { value: 1.0 },
        uPhotoReady: { value: 0 },
        uPhotoYouth: { value: 0 },
        // Where the photo transfer smeared its source (0 clean .. 1 streaks).
        tPhotoSmear: { value: neutralSmearTexture() },
        // Vermilion colour strength (persona: sex, age, variation) and the
        // persona's true age (0 young .. 1 old) / sex for spots and lips.
        uLipTone: { value: 0.5 },
        uAgeT: { value: 0.3 },
        uFemale: { value: 0 },
        // Lowest point of the neck's front (set per speaker): chest skin
        // just below a high neck rim gets a soft contact shade.
        uNeckRimY: { value: -0.2 }
    };
}

const SKIN_VERTEX_PARS = /* glsl */`
varying float vPart;
varying vec3 vRest;
varying vec3 vEyeRel;
varying vec3 vRestAxX;
varying vec3 vRestAxY;
` + MOUTH_FWD_VARYING;

// vEyeRel: rest position relative to the nearer eyeball centre (lid margin
// and conjunctiva masks; rest space, so the masks follow blinks and gaze).
const SKIN_VERTEX_POST = /* glsl */`
vPart = aPart;
vRest = position;
{
    vec3 eL = position - uEyeCenter[0];
    vec3 eR = position - uEyeCenter[1];
    vEyeRel = dot( eL, eL ) < dot( eR, eR ) ? eL : eR;
    // Rest-pose x / y axes in view space: procedural relief defined in rest
    // coordinates (lip lines) is turned into a view-space normal offset.
    mat3 headR = seimasRot( uHeadEuler * seimasHeadWeight( position ) );
    vRestAxX = normalize( normalMatrix * ( headR * vec3( 1.0, 0.0, 0.0 ) ) );
    vRestAxY = normalize( normalMatrix * ( headR * vec3( 0.0, 1.0, 0.0 ) ) );
}
` + MOUTH_FWD_VERTEX;

const SKIN_FRAGMENT_PARS = /* glsl */`
uniform sampler2D tSkinMaps;
uniform sampler2D tSkinMaps2;
uniform sampler2D tSkinMaps3;
uniform sampler2D tSkinNormal;
uniform sampler2D tSkinMicro;
uniform sampler2D tSkinLut;
uniform sampler2D tPhotoA;
uniform sampler2D tPhotoB;
uniform float uPhotoMix;
uniform float uPhotoAmt;
uniform float uPhotoReady;
uniform float uPhotoYouth;
// Log-ratio detail (stored 0.5 +- 0.5 for +-0.5) from the two base maps.
vec3 skinPhotoDetail( vec2 uv ) {
    return ( mix( texture2D( tPhotoA, uv ).rgb, texture2D( tPhotoB, uv ).rgb, uPhotoMix ) - 0.5 );
}
// Same detail low-passed to ~3 mm (mip 3.5): blotches, mottling, lines.
vec3 skinPhotoMid( vec2 uv ) {
    return ( mix( textureLod( tPhotoA, uv, 3.5 ).rgb, textureLod( tPhotoB, uv, 3.5 ).rgb, uPhotoMix ) - 0.5 );
}
uniform float uMelanin;
uniform float uHemoglobin;
uniform float uCarotene;
uniform float uRedness;
uniform float uSpotAmount;
uniform vec2 uSpotOffset;
uniform vec3 uLipColor;
uniform float uLipStrength;
uniform vec3 uHairColor;
uniform vec3 uBrowColor;
uniform float uBrowThreshold;
uniform float uBrowDensity;
uniform float uBeardDensity;
uniform float uBeardThreshold;
uniform float uScalpCoverage;
uniform float uScalpThreshold;
uniform float uAge;
uniform float uPeri;
uniform float uMottle;
uniform float uMakeup;
uniform float uMicroScale;
uniform float uMicroStrength;
uniform float uSssWidth;
uniform float uTranslucency;
uniform float uMouthOpen;
uniform float uSkinDebug;
uniform float uNeckRimY;
` + MOUTH_CAVITY_PARS + /* glsl */`
vec3 skinDebugColor;
varying float vPart;
varying vec3 vRest;

vec3 skinSmoothNormal;
vec3 skinMidNormal;
float skinCavity;
float skinInterior;
// Inner-lip mucosa weight and the head's forward axis (view space): light
// reaches the mouth interior only through the opening.
float skinMouthIn;
vec3 skinMouthFwd;
// Inner lips / cheeks (mouth socket): weight, view factor of the lip opening
// and the direct-light gate derived from it (shader_lib mouthCavityView).
float skinMouthSocket = 0.0;
float skinMouthView = 1.0;
float skinMouthDirect = 1.0;
// Wet tissue at the eye: lid margins (waterline) and conjunctiva.
float skinWet = 0.0;
float skinCurv;
float skinThin;
float skinAo;
float skinMicroFade;
float skinNeckEdge;
float skinCorner;
vec3 skinAlbedo;
// Pixel-scale pore / sebum field for the specular only (see SKIN_ALBEDO):
// zero-mean variation, its strength, its tangent-space slope and the
// resulting specular normal.
float skinSpecField;
float skinSpecAmt;
float skinSpecScale;
vec2 skinSpecSlope;
vec3 skinSpecNormal;

// Two-layer chromophore reflectance. Absorption spectra reduced to RGB
// (eumelanin ~ lambda^-3.5; oxy-haemoglobin low in red, high in green;
// venous blood absorbs more red -> bluish; carotene absorbs blue).
vec3 skinChromophores(float mel, float hbO, float hbD, float car) {
    const vec3 dermis = vec3(0.88, 0.8, 0.72);
    const vec3 sMel = vec3(0.32, 0.53, 0.82);
    const vec3 sHbO = vec3(0.05, 1.0, 0.7);
    const vec3 sHbD = vec3(0.32, 0.72, 0.42);
    const vec3 sCar = vec3(0.0, 0.1, 1.0);
    // dense eumelanin (tanned / olive skin) absorbs more evenly across the
    // spectrum; without this, darker tones drift towards saturated orange.
    vec3 sMelEff = mix(sMel, vec3(0.46, 0.58, 0.72), smoothstep(0.65, 1.5, mel) * 0.7);
    return dermis * exp(-(mel * sMelEff + hbO * sHbO + hbD * sHbD + car * sCar));
}

vec3 skinLut(float nl, float curv) {
    vec3 v = texture2D(tSkinLut, vec2(nl * 0.5 + 0.5, curv)).rgb;
    return pow( v, vec3( 2.2 ) );   // undo the 1/2.2 storage curve
}

// Specular lobe with roughness widened by the light's apparent size
// (energy renormalised, Karis 2013), GGX / Smith-correlated / Schlick.
float skinGGX(float rough, float widen, float dotNL, float dotNV, float dotNH) {
    float a = rough * rough;
    float aw = min(1.0, a + widen);
    float norm = (a / aw) * (a / aw);
    float a2 = aw * aw;
    float d = dotNH * dotNH * (a2 - 1.0) + 1.0;
    float D = a2 / (PI * d * d);
    float gv = dotNL * sqrt(dotNV * dotNV * (1.0 - a2) + a2);
    float gl = dotNV * sqrt(dotNL * dotNL * (1.0 - a2) + a2);
    float V = 0.5 / max(gv + gl, 1e-5);
    return D * V * mix(1.0, norm, 0.6);
}
`;

// Head-only fragment declarations (the chest material shares the rest).
const SKIN_HEAD_PARS = /* glsl */`
varying vec3 vEyeRel;
varying vec3 vRestAxX;
varying vec3 vRestAxY;
uniform sampler2D tPhotoSmear;
uniform float uLipTone;
uniform float uAgeT;
uniform float uFemale;
// Lip lines: relief slope in rest x / y (metres per metre) and line
// strength (0..1) for the albedo and roughness.
vec2 skinLipGrad = vec2( 0.0 );
float skinLipLines = 0.0;

float skinHash1( float n ) { return fract( sin( n * 127.1 ) * 43758.5453 ); }
float skinHash3( vec3 p ) { return fract( sin( dot( p, vec3( 127.1, 311.7, 74.7 ) ) ) * 43758.5453 ); }

// Lip lines: fine furrows across the vermilion, perpendicular to its border,
// so they fan out from a point beyond the parting line (below it for the
// upper lip, above it for the lower). Not periodic: each furrow has its own
// position, width, depth and length (it fades out before the border at a
// random point of the lip mask), and a finer, shallower second family sits
// between them. fw: pixel footprint (m); furrows narrower than it are
// widened with their depth reduced to keep the same area (no aliasing).
float skinLipLineField( vec2 p, float lower, float lipMask, float fw ) {
    vec2 P = vec2( 0.0, -0.0335 + ( lower > 0.5 ? 0.022 : -0.022 ) );
    vec2 d = p - P;
    float rad = length( d );
    float phi = atan( d.x, abs( d.y ) );
    float h = 0.0;
    for ( int o = 0; o < 2; o ++ ) {
        float fo = float( o );
        float freq = o == 0 ? 62.0 : 150.0;
        float u = phi * freq + 13.7 * fo + lower * 71.3;
        float c = floor( u );
        float f = u - c;
        float spacing = rad / freq;
        for ( int k = -1; k <= 1; k ++ ) {
            float id = c + float( k ) + fo * 211.0 + lower * 503.0;
            float r1 = skinHash1( id );
            float r2 = skinHash1( id + 17.3 );
            float r3 = skinHash1( id + 41.1 );
            float r4 = skinHash1( id + 7.7 );
            // Each furrow wanders on its own (no shared ripple), and is
            // broken into segments of varying depth along its length.
            float wander = 0.18 * sin( rad * ( 900.0 + 700.0 * r2 ) + r1 * 6.28 ) + 0.1 * sin( rad * 2300.0 + r3 * 6.28 );
            float dist = ( f - float( k ) - 0.1 - 0.8 * r1 - wander ) * spacing;
            float w = ( 0.06 + 0.08 * r2 ) * spacing;
            float we = sqrt( w * w + fw * fw * 0.35 );
            float len = smoothstep( 0.1 + 0.65 * r3, 0.3 + 0.65 * r3, lipMask );
            float segT = rad * ( 520.0 + 300.0 * r4 ) + r2 * 9.0;
            float segI = floor( segT );
            float segF = segT - segI;
            float sa = skinHash1( id * 1.37 + segI );
            float sb = skinHash1( id * 1.37 + segI + 1.0 );
            float seg = mix( sa, sb, segF * segF * ( 3.0 - 2.0 * segF ) );
            float depth = r4 * r4 * ( o == 0 ? 1.0 : 0.6 ) * smoothstep( 0.2, 0.75, seg );
            h -= depth * len * ( w / we ) * exp( - dist * dist / ( we * we ) );
        }
    }
    return h;
}
`;

// Direct lighting: pre-integrated SSS diffuse + dual-lobe specular + transmission.
const SKIN_DIRECT = /* glsl */`
#include <lights_physical_pars_fragment>
void RE_Direct_Skin( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial material, inout ReflectedLight reflectedLight ) {
    vec3 L = directLight.direction;
    // Inside the lips only light from in front of the face gets in.
    vec3 lightCol = directLight.color * mix( 1.0, smoothstep( 0.0, 0.55, dot( L, skinMouthFwd ) ), skinMouthIn ) * skinMouthDirect;
    float nlB = dot( geometryNormal, L );
    float nlG = dot( skinMidNormal, L );
    float nlR = dot( skinSmoothNormal, L );
    float curv = skinCurv;
    vec3 sss = vec3( skinLut( nlR, curv ).r, skinLut( nlG, curv ).g, skinLut( nlB, curv ).b );
    // Blue sees the full-detail normal, red the smooth one: on a slope that
    // faces the light more than the macro shape, blue can outrun red and
    // fine relief (aged brows, lids) turns into teal specks. Scattered light
    // is never bluer than its red: clamp green and blue to the red response.
    sss.g = min( sss.g, sss.r * 1.04 + 0.01 );
    sss.b = min( sss.b, sss.g * 1.04 + 0.01 );

    float dotNL = saturate( nlB );
    // The highlight sees the pore-scale specular normal; diffuse does not.
    float dotNLs = saturate( dot( skinSpecNormal, L ) );
    float dotNV = saturate( dot( skinSpecNormal, geometryViewDir ) );
    vec3 H = normalize( L + geometryViewDir );
    float dotNH = saturate( dot( skinSpecNormal, H ) );
    float dotVH = saturate( dot( geometryViewDir, H ) );
    float F = 0.028 + ( 1.0 - 0.028 ) * pow( 1.0 - dotVH, 5.0 );
    float r = material.roughness;
    // Softbox-sized lights: a broad sheen lobe carries more of the energy so
    // the T-zone highlight spreads instead of forming a glossy blob.
    float spec = 0.75 * skinGGX( r * 0.85, 0.03, dotNLs, dotNV, dotNH ) + 0.25 * skinGGX( min( 1.0, r * 1.5 ), 0.03, dotNLs, dotNV, dotNH );
    float specOcc = ( 1.0 - 0.7 * skinCavity ) * mix( 1.0, skinAo, 0.6 );
    // Pore clusters and sebum: cavities trap the highlight, plateaus keep it.
    specOcc *= clamp( 1.0 - skinSpecField * 3.0 * skinSpecAmt, 0.5, 1.4 ) * skinSpecScale;
    // Back/rim lights cast no shadow maps: the head would hide them from
    // surfaces facing the camera, so they only graze silhouettes.
    float behind = saturate( -dot( L, geometryViewDir ) * 2.5 );
    float rimAtt = mix( 1.0, smoothstep( 0.5, 0.06, dotNV ), behind );
    specOcc *= rimAtt;
    reflectedLight.directSpecular += lightCol * dotNLs * F * spec * specOcc * ( 1.0 - skinInterior );
    #ifdef USE_SHEEN
        sheenSpecularDirect += dotNL * lightCol * BRDF_Sheen( L, geometryViewDir, geometryNormal, material.sheenColor, material.sheenRoughness );
    #endif

    vec3 diffuse = sss * lightCol * ( 1.0 - F * 0.5 );
    // Contact darkening where the shadow map is too coarse (nostrils, lip corners).
    diffuse *= mix( 1.0, skinAo, 0.3 ) * rimAtt;
    reflectedLight.directDiffuse += diffuse * BRDF_Lambert( material.diffuseContribution ) * ( 1.0 - skinInterior * 0.85 * ( 1.0 - skinMouthSocket ) );

    // Thin-tissue transmission (back/rim light through ears and nostrils).
    vec3 Lt = normalize( L + skinSmoothNormal * 0.35 );
    float back = pow( saturate( dot( geometryViewDir, -Lt ) ), 3.0 ) * 0.8 + saturate( -nlR ) * 0.08;
    vec3 transTint = skinAlbedo * vec3( 0.95, 0.38, 0.3 );
    reflectedLight.directDiffuse += lightCol * back * skinThin * uTranslucency * transTint * 0.3;
}
#undef RE_Direct
#define RE_Direct RE_Direct_Skin
`;

// Shadowed key light: red-shifted penumbra (light scattering under the edge).
const SKIN_SHADOW_SEARCH = 'directLight.color *= ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;';
// Soft 16-tap filter shared with the eyes and mouth (shader_lib).
const SKIN_SHADOW_PARS = SOFT_SHADOW_PARS + '#define SKIN_GET_SHADOW SEIMAS_GET_SHADOW\n';

const SKIN_SHADOW_REPLACE = /* glsl */`{
            float sh = ( directLight.visible && receiveShadow ) ? SKIN_GET_SHADOW( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;
            float pen = sh * ( 1.0 - sh ) * 4.0;
            directLight.color *= clamp( vec3( sh ) + pen * vec3( 0.16, 0.03, 0.0 ) * ( 1.0 - skinInterior ), 0.0, 1.0 );
        }`;

const SKIN_ALBEDO = /* glsl */`
vec4 maps = texture2D( tSkinMaps, vUv );
vec4 maps2 = texture2D( tSkinMaps2, vUv );
vec4 maps3 = texture2D( tSkinMaps3, vUv );
// Lower neck edge: fade to the constants the chest-skin material uses so the
// neckline meets the wardrobe chest mesh without a tone or AO step.
skinNeckEdge = smoothstep( -0.1, -0.148, vRest.y ) * ( floor( vPart + 0.5 ) == 0.0 ? 1.0 : 0.0 );
// Mouth-corner zone: the baked AO and age lines pool there into dirty marks.
{
    vec2 dc = vec2( abs( vRest.x ) - 0.026, vRest.y + 0.037 );
    skinCorner = exp( -dot( dc, dc ) / ( 2.0 * 0.0065 * 0.0065 ) ) * step( 0.07, vRest.z );
}
maps.r = mix( maps.r, 0.193, skinNeckEdge );
maps2.a = mix( maps2.a, 0.588, skinNeckEdge );
maps3.r = mix( maps3.r, 0.373, skinNeckEdge );
vec2 microUv = vUv * vec2( 2.0, 1.0 ) * uMicroScale;
vec4 micro = texture2D( tSkinMicro, microUv );
// Fade sub-pixel pores (they would only sparkle); their effect moves into roughness.
float footprint = length( fwidth( microUv ) ) * 512.0;
skinMicroFade = 1.0 / ( 1.0 + max( footprint - 0.8, 0.0 ) * 0.9 );
skinCavity = clamp( (micro.a - 0.5) * 1.6, 0.0, 1.0 );
float part = floor( vPart + 0.5 );
// Real pores are far below a pixel at broadcast framing (~11-24 pore-map
// texels per pixel), so the mip-filtered relief above leaves a perfectly
// even highlight. What survives in a camera is pore clustering and the
// uneven sebum film between pores: modelled with two magnified octaves of
// the same relief, cross-faded so the active one has features of 1-2 pixels
// (the 0.4 octave at close-up, the 0.19 octave at medium framing), and
// faded out beyond that so it never sparkles; sampled slightly blurred
// (mip bias) so it reads as pore density, not enlarged single pores.
// Specular only: intensity, roughness and slope.
{
    float oT = clamp( log2( footprint * 0.4 / 4.5 ) / 1.07, 0.0, 1.0 );
    float oFade = 1.0 / ( 1.0 + max( footprint * 0.19 - 6.0, 0.0 ) * 0.6 );
    vec4 oA = texture( tSkinMicro, mat2( 0.6, -0.8, 0.8, 0.6 ) * microUv * 0.4 + 0.53, 0.7 );
    vec4 oB = texture( tSkinMicro, mat2( -0.28, 0.96, -0.96, -0.28 ) * microUv * 0.19 + 0.21, 0.7 );
    vec4 o = mix( oA, oB, oT ) * oFade + vec4( 0.5 ) * ( 1.0 - oFade );
    skinSpecField = o.a - 0.5;
    skinSpecSlope = o.xy * 2.0 - 1.0;
}

// Interior of mouth / eye sockets: darker, wetter, redder.
float mouthSocket = part == 1.0 ? 1.0 : 0.0;
float eyeSocket = part == 2.0 ? 1.0 : 0.0;
float mouthDepth = clamp( (0.112 - vRest.z) / 0.03, 0.0, 1.0 );
// Eye: the conjunctiva lining the socket is visible between the eyeball and
// the lids and at the inner corner (caruncle); it is lit like the lids
// around it and only darkens where it runs back behind the eyeball (also
// what shows through the pupil opening). The lid margins that touch the
// eyeball (waterline) are wet, pink mucosa, not skin.
float eyeDist = length( vEyeRel );
// Socket inside the eyeball's sphere is only seen through the pupil opening.
float eyeFront = smoothstep( 0.002, 0.009, vEyeRel.z ) * smoothstep( 0.0139, 0.0147, eyeDist );
// Lower lid only: the upper lid's fold lies against the eyeball in the rest
// pose and unfolds over it in a blink, so a rest-space mask would turn the
// whole closing lid wet (its waterline is hidden by the lashes anyway).
// ~1 mm waterline: only the margin strip that touches the eyeball.
float eyeMargin = ( 1.0 - smoothstep( 0.0147, 0.0154, eyeDist ) ) * smoothstep( 0.003, 0.007, vEyeRel.z ) * smoothstep( 0.0005, -0.0025, vEyeRel.y ) * ( part == 0.0 ? 1.0 : 0.0 );
float caruncle = exp( -pow( ( abs( vEyeRel.x ) - 0.0135 ) / 0.0028, 2.0 ) ) * step( 0.0, -vEyeRel.x * sign( vRest.x ) );
skinWet = max( eyeSocket * eyeFront, eyeMargin );
skinInterior = mouthSocket * mix( 0.3, 0.6, mouthDepth ) + eyeSocket * mix( 0.85, 0.2, eyeFront ) + eyeMargin * 0.3;
skinMouthIn = mouthSocket * mix( 0.6, 1.0, mouthDepth );
// Light reaches the inner lips and cheeks only through the lip opening.
skinMouthSocket = mouthSocket;
skinMouthView = mix( 1.0, mouthCavityView( vRest, uMouthOpen ), mouthSocket );
skinMouthDirect = mix( 1.0, smoothstep( 0.02, 0.3, skinMouthView ), mouthSocket );
skinMouthFwd = normalize( vMouthFwd );
skinCurv = clamp( maps3.a * 0.8 * uSssWidth + 0.1, 0.0, 0.7 );
skinThin = maps3.b;

// --- chromophores
// Vermilion colour mask, feathered over the border so the colour fades into
// the skin instead of reading as a painted outline. On old lips the colour
// starts further inside (thinner, paler vermilion); lipsGeo is the full lip.
float lipsGeo = smoothstep( 0.05, 1.0, maps.g );
lipsGeo *= lipsGeo * ( 3.0 - 2.0 * lipsGeo );
float lips = smoothstep( 0.05 + 0.3 * uAgeT, 1.0, maps.g );
lips *= lips * ( 3.0 - 2.0 * lips );
float mott = maps2.a - 0.5;
float mott2 = texture2D( tSkinMaps2, vUv * 3.7 + 0.31 ).a - 0.5;      // finer blotchiness
float spotField = texture2D( tSkinMicro, microUv * 0.43 + uSpotOffset ).b;
float spotThr = 1.0 - uSpotAmount * ( 0.1 + maps3.g * 0.5 );
float spot = smoothstep( spotThr, spotThr + 0.25, spotField );
float mel = uMelanin * ( 1.0 + ( maps3.r - 0.5 ) * 0.9 + mott * uMottle * 0.35 );
mel += spot * ( 0.1 + uMelanin * 0.32 );
// Pigmented lips on darker skin; men's lips stay closer to the skin tone.
mel *= 1.0 + lips * ( 0.1 + 0.3 * smoothstep( 0.7, 1.6, uMelanin ) + 0.08 * ( 1.0 - uLipTone ) );
float flush = maps.r * uRedness * ( 1.0 - 0.6 * smoothstep( 0.15, 0.6, maps2.b ) ) * ( 1.0 - 0.45 * maps3.b * ( 1.0 - lips ) );
float hbO = uHemoglobin * ( 0.64 + flush * 0.42 + mott2 * 0.45 + mott * 0.3 );
// Regional colour (rest pose, metres): blood-rich nose tip and alae,
// malar flush on the cheeks, red ears and chin, a sun-warmed forehead and
// slightly dark, venous skin under the eyes. Low frequency, so faces are
// never one even tint at medium-shot distance.
float noseZ = exp( - ( pow( vRest.x / 0.011, 2.0 ) + pow( ( vRest.y - 0.003 ) / 0.015, 2.0 ) ) ) * smoothstep( 0.105, 0.128, vRest.z );
float cheekZ = exp( - ( pow( ( abs( vRest.x ) - 0.043 ) / 0.024, 2.0 ) + pow( ( vRest.y - 0.002 ) / 0.022, 2.0 ) ) ) * smoothstep( 0.055, 0.085, vRest.z );
float earZ = maps3.b * smoothstep( 0.06, 0.075, abs( vRest.x ) );
float chinZ = exp( - ( pow( vRest.x / 0.016, 2.0 ) + pow( ( vRest.y + 0.072 ) / 0.013, 2.0 ) ) ) * smoothstep( 0.075, 0.1, vRest.z );
float toneLc = texture2D( tSkinMicro, microUv * 0.031 + 0.77 ).a * 2.0 - 1.0;
float browZ = smoothstep( 0.055, 0.085, vRest.y ) * smoothstep( 0.05, 0.085, vRest.z );
float underEye = exp( - ( pow( ( abs( vRest.x ) - 0.031 ) / 0.013, 2.0 ) + pow( ( vRest.y - 0.019 ) / 0.0065, 2.0 ) ) ) * smoothstep( 0.075, 0.095, vRest.z );
hbO *= 1.0 + ( noseZ * 0.5 + cheekZ * 0.24 + earZ * 0.45 + chinZ * 0.24 ) * ( 1.0 + 0.25 * toneLc ) * ( 0.55 + 0.9 * uRedness ) * ( 1.0 - lipsGeo );
mel *= 1.0 + browZ * 0.07;
// Periorbital / temple venous tint and thin skin; vermilion partly venous
// (dusky rose rather than salmon), darker towards the parting line.
float lipParting = smoothstep( 0.0045, 0.0, abs( vRest.y + 0.0335 ) ) * lipsGeo;
float hbD = maps2.b * uPeri * 0.5 + 0.04 + underEye * ( 0.05 + 0.1 * uPeri )
    + lips * ( 0.13 + 0.06 * ( 1.0 - uLipTone ) - 0.06 * uMakeup ) + lipParting * 0.16;
// Lip lines (relief for the normal and roughness; see skinLipLineField).
// Beyond ~0.6 mm per pixel they are sub-pixel: only their mean darkening
// and roughness remain.
float lipLower = vRest.y < -0.0335 ? 1.0 : 0.0;
float lipFw = length( fwidth( vRest.xy ) );
float lipLineVis = 1.0 - smoothstep( 0.0003, 0.0009, lipFw );
if ( lipsGeo > 0.01 && lipLineVis > 0.0 ) {
    const float e = 0.00002;
    float h0 = skinLipLineField( vRest.xy, lipLower, lipsGeo, lipFw );
    float hx = skinLipLineField( vRest.xy + vec2( e, 0.0 ), lipLower, lipsGeo, lipFw );
    float hy = skinLipLineField( vRest.xy + vec2( 0.0, e ), lipLower, lipsGeo, lipFw );
    float amp = 0.00006 * ( 0.75 + 0.5 * uAgeT ) * mix( 0.65, 1.0, lipLower ) * lipLineVis;
    skinLipGrad = vec2( hx - h0, hy - h0 ) / e * amp;
    skinLipLines = clamp( - h0, 0.0, 1.0 ) * mix( 0.65, 1.0, lipLower ) * lipLineVis;
}
float lipLineMean = lipsGeo * ( 1.0 - lipLineVis ) * 0.25;
// Vermilion blood: per persona (uLipTone), so men sit closer to their skin
// tone and women vary; paler in old age; uneven, not one flat tint.
float lipBlood = uHemoglobin * ( 0.82 + 0.72 * uLipTone + uMakeup * 0.15 ) * ( 1.0 + mott2 * 0.3 + mott * 0.15 );
hbO = mix( hbO, lipBlood, lips );
hbD += ( skinLipLines + lipLineMean ) * lips * 0.08;
// Periorbital hyperpigmentation (darker, brownish lids and under-eye).
mel += maps2.b * uPeri * ( 0.12 + uMelanin * 0.3 ) + underEye * 0.04 * ( 1.0 + uMelanin );
float car = uCarotene * ( 1.0 - 0.6 * lips ) * ( 1.0 + 0.25 * browZ );
// Natural blotchiness at any age: centimetre-scale variation of blood and
// pigment (capillary flush, faint sun marks) so skin is never a flat peach.
float toneL = texture2D( tSkinMicro, microUv * 0.023 + 0.61 ).a - 0.5;
float toneM = texture2D( tSkinMicro, microUv * 0.047 + 0.13 ).a - 0.5;
hbO *= 1.0 + ( toneL * 0.7 + toneM * 0.4 ) * ( 1.0 - lips );
mel *= 1.0 + ( toneL * 0.12 - toneM * 0.1 ) * ( 1.0 - lips );
// Persona-seeded moles, small red blemishes (young skin) and age spots
// (lentigines, sun-exposed areas of older skin): sparse cells over the
// rest-pose surface, offset per persona, one cell lookup.
{
    const float cell = 0.009;
    vec3 q = vRest / cell + vec3( uSpotOffset * 53.0, uSpotOffset.x * 29.0 + uSpotOffset.y * 17.0 );
    vec3 ci = floor( q );
    float r0 = skinHash3( ci );
    float r1 = skinHash3( ci + 3.1 );
    float r2 = skinHash3( ci + 7.3 );
    float r3 = skinHash3( ci + 11.9 );
    vec3 dv = ( q - ci - 0.25 - 0.5 * vec3( r1, r2, r3 ) ) * cell;
    float dS = length( dv );
    float fwS = length( fwidth( vRest ) );
    float clean = ( 1.0 - lipsGeo ) * ( 1.0 - max( eyeSocket, mouthSocket ) ) * ( 1.0 - eyeMargin );
    float sun = clamp( 0.25 + 0.75 * smoothstep( 0.0, 0.07, vRest.y ) + 0.6 * cheekZ + 0.5 * noseZ, 0.0, 1.0 );
    float pMole = 0.014 * ( 0.6 + uSpotAmount );
    float pAge = 0.12 * smoothstep( 0.35, 1.0, uAgeT ) * ( 0.5 + uSpotAmount ) * sun;
    float pBlem = 0.03 * ( 1.0 - smoothstep( 0.1, 0.6, uAgeT ) );
    if ( r0 < pMole ) {
        float rm = 0.0003 + 0.0008 * r2 * r2;
        float m = smoothstep( rm + fwS * 0.5, rm * 0.4, dS ) * clean;
        mel += m * ( 0.8 + 0.7 * uMelanin ) * ( 0.55 + 0.45 * r3 );
        hbD += m * 0.04;
    } else if ( r0 < pMole + pAge ) {
        float ang = atan( dv.y, dv.x );
        float ra = ( 0.0014 + 0.0022 * r3 ) * ( 1.0 + 0.22 * sin( ang * 3.0 + r1 * 6.28 ) + 0.12 * sin( ang * 5.0 + r2 * 6.28 ) );
        float m = smoothstep( ra, ra * 0.3, dS ) * clean;
        mel += m * ( 0.18 + 0.3 * uMelanin ) * ( 0.5 + 0.5 * r2 );
    } else if ( r0 < pMole + pAge + pBlem ) {
        float rb = 0.0006 + 0.0008 * r3;
        float m = smoothstep( rb + fwS * 0.5, 0.0, dS ) * clean;
        hbO += m * uHemoglobin * ( 0.25 + 0.4 * r1 );
    }
}
vec3 albedo = skinChromophores( mel, hbO, hbD, car );
// Less dermal collagen scattering in the vermilion: darker overall, and
// in its furrows and at the parting line.
albedo *= ( 1.0 - 0.1 * lips ) * ( 1.0 - 0.15 * lipParting ) * ( 1.0 - ( 0.14 * skinLipLines + lipLineMean * 0.2 ) * lipsGeo );
// Vermilion border (white roll): a faint paler rim around the lips.
albedo *= 1.0 + 0.02 * lipsGeo * ( 1.0 - lipsGeo ) * 4.0;
// Fine pore cavities trap light; mm-scale tonal unevenness.
albedo *= 1.0 - skinCavity * 0.1 * skinMicroFade;
float tone = texture2D( tSkinMicro, microUv * 0.21 + 0.71 ).a - 0.5;
// Centimetre-scale unevenness (sun damage, capillaries) grows with age and
// stays visible at medium-shot distance where pores are filtered out.
float toneCm = texture2D( tSkinMicro, microUv * 0.061 + 0.29 ).a - 0.5;
float photoOn = uPhotoAmt * uPhotoReady;
// The photo carries real unevenness: the procedural stand-ins step back.
albedo *= 1.0 + ( tone * 0.1 + toneCm * ( 0.07 + 0.08 * uAge ) ) * ( 1.0 - lips ) * ( 1.0 - 0.6 * photoOn );
// Photo-derived fine structure (pores at photo scale, capillaries, mottling,
// fine lines, lip texture) multiplied on in log space, so the chromophore
// model above keeps the per-persona tone. Weaker on the scalp (the source
// skins carry stubble there) and fading out down the neck towards the chest
// material, which has no photo layer.
vec3 photoD = skinPhotoDetail( vUv );
// Band split: young skin keeps the fine pore band but loses most of the
// mid band (blotches, wrinkles of the older source skins), and its
// darkening side is compressed so the detail reads as texture, not dirt.
// The mid share is estimated from luminance (the mip-blurred detail over
// the full detail, clamped to 0..1) and removed as a scaled copy of the
// full detail, so hue is kept: no colour halos where a dark source feature
// is lifted or where the blur leaks across island borders.
vec3 lumWp = vec3( 0.3, 0.55, 0.15 );
float photoL = dot( photoD, lumWp );
float photoMidShare = clamp( dot( skinPhotoMid( vUv ), lumWp ) * photoL / max( photoL * photoL, 1e-5 ), 0.0, 1.0 );
float skinPhotoMidLum = photoL * photoMidShare;
vec3 photoMidV = photoD * photoMidShare;
vec3 photoFine = photoD - photoMidV;
photoMidV *= ( 1.0 - 0.6 * uPhotoYouth ) * ( skinPhotoMidLum < 0.0 ? 1.0 - 0.65 * uPhotoYouth : 1.0 );
photoFine = mix( photoFine, max( photoFine, photoFine * 0.7 ), uPhotoYouth ) * ( 1.0 + 0.2 * uPhotoYouth );
photoD = photoFine + photoMidV;
// Hue of the detail: skin structure varies in melanin and blood (browner or
// redder than its surroundings), never cooler. The sources' cool residue
// (hair, make-up, JPEG chroma) showed as teal specks on brows and lids.
{
    float pl = dot( photoD, lumWp );
    vec3 pc = photoD - pl;
    // Bright specks are source hair (grey brows, stubble) or specular, not
    // skin: compress the lightening side above a small threshold.
    float plC = pl > 0.06 ? 0.06 + ( pl - 0.06 ) * 0.3 : pl;
    photoD = plC + pc * ( pc.r > 0.0 ? 0.55 : 0.12 ) * ( pl > 0.06 ? 0.5 : 1.0 );
}
// Where the transfer magnified its source into streaks (lids, brows, nose
// sides, ears) the detail fades instead of smearing; pores stay procedural.
float photoSmear = texture2D( tPhotoSmear, vUv ).r;
float photoAmt = photoOn * ( 1.0 - 0.85 * smoothstep( 0.04, 0.4, maps2.r ) ) * ( 1.0 - 0.6 * lips )
    * ( 1.0 - smoothstep( -0.095, -0.14, vRest.y ) ) * ( 1.0 - 0.45 * photoSmear )
    * ( 1.0 - 0.6 * smoothstep( 0.35, 0.75, maps.b ) );                 // brows: strands and paint
albedo *= exp( photoD * photoAmt );
float skinPhotoLum = dot( photoD, vec3( 0.3, 0.55, 0.15 ) ) * photoAmt;
// Unsuppressed mid band drives oil/dryness patches in the roughness.
skinPhotoMidLum *= photoOn * ( 1.0 - 0.45 * photoSmear );
// Optional subtle lip colour (makeup) on top of the natural vermilion.
albedo = mix( albedo, uLipColor, lips * uMakeup * 0.18 );

// Brows painted under the strand geometry (fills gaps, follicle density).
float browField = maps.b;
float brow = smoothstep( uBrowThreshold + 0.14, uBrowThreshold + 0.4, browField ) * uBrowDensity;
float follicle = smoothstep( 0.35, 0.75, micro.a );
albedo = mix( albedo, uBrowColor, clamp( brow * ( 0.22 + 0.3 * follicle ), 0.0, 1.0 ) );

// Beard shadow / stubble: dense follicle dots tinted by hair colour.
float beardField = maps.a;
float beard = smoothstep( uBeardThreshold - 0.3, uBeardThreshold + 0.6, beardField ) * uBeardDensity;
float dots = smoothstep( 0.45, 0.8, texture2D( tSkinMicro, microUv * 2.7 + 0.37 ).a );
vec3 stubble = mix( uHairColor, vec3( 0.1, 0.11, 0.13 ), 0.4 );
// Shaved area: bluish-grey cast from hair under the skin, then visible dots.
albedo = mix( albedo, albedo * vec3( 0.8, 0.82, 0.88 ), beard * 0.6 );
albedo = mix( albedo, stubble, beard * dots * 0.5 );
// Clean-shaven men: the shaved zone keeps a bluish-grey cast from the dark
// hair under the skin (weak for grey or fair hair).
{
    float hairDark = 1.0 - smoothstep( 0.04, 0.3, dot( uHairColor, vec3( 0.3, 0.55, 0.15 ) ) );
    float shave = smoothstep( uBeardThreshold - 0.25, uBeardThreshold + 0.35, beardField ) * ( 1.0 - uFemale )
        * ( 1.0 - lipsGeo ) * clamp( 1.6 - uBeardDensity * 1.6, 0.0, 1.0 );
    albedo = mix( albedo, albedo * vec3( 0.84, 0.87, 0.94 ), shave * hairDark * 0.4 );
}

// Scalp hair base colour under strand hair (hides gaps between strands).
float scalpField = maps2.r;
float scalp = smoothstep( uScalpThreshold - 0.08, uScalpThreshold + 0.12, scalpField ) * uScalpCoverage;
float scalpNoise = texture2D( tSkinMicro, microUv * 0.37 ).a;
albedo = mix( albedo, uHairColor * ( 0.75 + 0.5 * scalpNoise ), clamp( scalp, 0.0, 1.0 ) * 0.92 );

// Interiors.
// Wet inner-lip mucosa: muted rose near the lips, darker inside.
// Buccal mucosa is a moist pink-red; the depth falloff is lighting.
vec3 mucosa = mix( albedo * vec3( 0.86, 0.62, 0.6 ), vec3( 0.36, 0.19, 0.18 ), mouthDepth );
albedo = mix( albedo, mucosa, mouthSocket * 0.9 );
albedo *= 1.0 - mouthSocket * mouthDepth * 0.2;
// Soft folds and vessels in the cheek lining (it has no texture of its own).
if ( mouthSocket > 0.5 ) albedo *= 1.0 + mouthDepth * ( texture2D( tSkinMicro, vRest.zy * 23.0 + vec2( 0.37, 0.11 ) ).a - 0.5 ) * 0.5;
{
    // Palpebral conjunctiva / caruncle: pink-red, blood-rich, little melanin.
    vec3 conj = mix( vec3( 0.52, 0.27, 0.25 ), vec3( 0.6, 0.3, 0.28 ), caruncle ) * mix( vec3( 1.0 ), albedo / max( dot( albedo, vec3( 0.3, 0.55, 0.15 ) ), 0.05 ) * 0.35, 0.3 );
    albedo = mix( albedo, conj, eyeSocket );
    // Waterline: moist, slightly pinker than the lid, never a saturated
    // salmon band (that reads as make-up, or as an everted lid when old).
    albedo = mix( albedo, albedo * vec3( 1.0, 0.89, 0.88 ) + vec3( 0.01, 0.0, 0.0 ), eyeMargin * ( 0.5 + 0.15 * uAgeT ) );
}

skinAlbedo = albedo;
diffuseColor.rgb = albedo;
// Debug views: 1 albedo, 2 maps, 3 AO, 4 curvature/thin, 5 specular only,
// 6 regions (oil / flush / lips), 7 pore texels per pixel / 32, 8 photo
// detail as applied (0.5 = neutral), 9 photo smear mask.
skinDebugColor = uSkinDebug > 8.5 ? vec3( photoSmear ) : uSkinDebug > 7.5 ? 0.5 + photoD * photoAmt : uSkinDebug > 6.5 ? vec3( footprint / 32.0 ) : uSkinDebug > 5.5 ? vec3( maps2.g, maps.r, lips ) : uSkinDebug < 1.5 ? albedo : uSkinDebug < 2.5 ? vec3( maps.g, maps.r, maps.b ) : uSkinDebug < 3.5 ? vec3( texture2D( tSkinNormal, vUv ).b ) : vec3( maps3.a, maps3.b, maps3.g );
float skinOil = maps2.g;
float skinLips = lips;
float skinLipsGeo = lipsGeo;
float skinBeard = beard;
float skinScalp = scalp;
float skinPeri = maps2.b;
// Pore-cluster strength: full on young skin (whose photo detail is
// suppressed), lighter on older skin that already carries texture; weak on
// lips, lids, scalp and interiors.
skinSpecAmt = ( 0.35 + 0.95 * uPhotoYouth ) * ( 1.0 - 0.8 * lips ) * ( 1.0 - 0.6 * smoothstep( 0.1, 0.5, maps2.b ) )
    * ( 1.0 - 0.7 * clamp( scalp, 0.0, 1.0 ) ) * ( 1.0 - skinInterior ) * ( 1.0 - skinNeckEdge );
// Regional specular strength (measured faces: forehead and nose reflect
// clearly more than cheeks): the sebum-rich T-zone keeps a defined sheen,
// drier cheeks and jaw only a faint one. Strongest split on young skin.
{
    float youthN = clamp( uPhotoYouth / 0.7, 0.0, 1.0 );
    float tz = smoothstep( 0.15, 0.7, maps2.g );
    skinSpecScale = mix( mix( 0.84, 0.7, youthN ), mix( 1.0, 1.08, youthN ), tz );
    skinSpecScale = mix( skinSpecScale, 0.88, lips );
    skinSpecScale = mix( skinSpecScale, 1.0, skinInterior );
    // Neck edge: the value the chest-skin material uses.
    skinSpecScale = mix( skinSpecScale, mix( 0.84, 0.7, youthN ), skinNeckEdge );
}
`;

const SKIN_ROUGHNESS = /* glsl */`
float roughnessFactor = roughness;
// Oily T-zone glossier; cheeks, jaw and temples clearly matte (a broad,
// dim lobe), so the two read differently under the key.
roughnessFactor = mix( roughnessFactor + 0.12, roughnessFactor * 0.88, skinOil );
// Lips: moist but not glassy; their furrows are rougher, so the highlight
// breaks up along the lines instead of forming one plastic band.
roughnessFactor = mix( roughnessFactor, mix( 0.42, 0.32, uMakeup ) + 0.16 * skinLipLines + 0.05 * lipLineMean, skinLips * 0.85 );
roughnessFactor = mix( roughnessFactor, 0.62, max( skinBeard * 0.5, skinScalp * 0.7 ) );
roughnessFactor = mix( roughnessFactor, 0.28, max( mouthSocket, eyeSocket ) );
// Pores: cavities rougher; mip-filtered micro relief adds roughness.
roughnessFactor += skinCavity * 0.08 * skinMicroFade + uMicroStrength * ( 0.03 + 0.1 * ( 1.0 - skinMicroFade ) );
roughnessFactor += uAge * 0.04;
// Young skin: more sebum, so more sheen, in the T-zone only (any drop on
// the cheeks made young faces read as plastic).
roughnessFactor -= uPhotoYouth * 0.13 * skinOil;
// Patchy oil / dryness breaks the highlight up at medium distance.
roughnessFactor *= 1.0 + toneCm * 0.5 - tone * 0.25;
// Photo detail breaks the sheen up: darker structure (pores, lines,
// blotches) is matte, brighter skin between them slightly glossier; the
// mid band adds centimetre-scale oil/dry patches at medium distance.
roughnessFactor *= 1.0 - clamp( skinPhotoLum, -0.25, 0.25 ) * 1.2 - clamp( skinPhotoMidLum, -0.15, 0.15 ) * 1.6;
// Pore clusters rougher, sebum film between them smoother.
roughnessFactor *= 1.0 + skinSpecField * 1.4 * skinSpecAmt;
roughnessFactor = mix( roughnessFactor, 0.2, skinWet );
roughnessFactor = clamp( roughnessFactor, mix( 0.3, 0.16, skinWet ), 0.9 );
`;

const SKIN_NORMAL = /* glsl */`
skinSmoothNormal = normal;
skinMidNormal = normal;
skinSpecNormal = normal;
{
    // Tangent frame from screen-space derivatives (no tangent attribute).
    vec3 q0 = dFdx( - vViewPosition );
    vec3 q1 = dFdy( - vViewPosition );
    vec2 st0 = dFdx( vUv );
    vec2 st1 = dFdy( vUv );
    vec3 N = normal;
    vec3 q1perp = cross( q1, N );
    vec3 q0perp = cross( N, q0 );
    vec3 T = q1perp * st0.x + q0perp * st1.x;
    vec3 B = q1perp * st0.y + q0perp * st1.y;
    float det = max( dot( T, T ), dot( B, B ) );
    float scale = ( det == 0.0 ) ? 0.0 : inversesqrt( det );
    mat3 tbn = mat3( T * scale, B * scale, N );

    vec4 macro = texture2D( tSkinNormal, vUv );
    vec2 nMacro = macro.xy * 2.0 - 1.0;
    // The baked map carries periodic vertical striae on the vermilion (a
    // regular ~4.5 mm banding in the highlight); the procedural lip lines
    // replace them.
    nMacro *= 1.0 - 0.85 * skinLipsGeo;
    // Age folds from the height channel (central differences, wide taps so
    // folds read as soft relief rather than drawn lines).
    vec2 texel = vec2( 1.5 / 2048.0, 1.5 / 1024.0 );
    float hL = texture2D( tSkinNormal, vUv - vec2( texel.x, 0.0 ) ).a;
    float hR = texture2D( tSkinNormal, vUv + vec2( texel.x, 0.0 ) ).a;
    float hD = texture2D( tSkinNormal, vUv - vec2( 0.0, texel.y ) ).a;
    float hU = texture2D( tSkinNormal, vUv + vec2( 0.0, texel.y ) ).a;
    // Neck rings from the age map read as stripes at broadcast distance:
    // keep them faint below the jaw.
    float neckZone = smoothstep( -0.085, -0.11, vRest.y );
    // Low-frequency variation breaks long, evenly spaced lines into
    // segments of varying depth (real furrows fade in and out).
    float lineVar = texture2D( tSkinMicro, vUv * vec2( 3.1, 1.3 ) + 0.47 ).a;
    lineVar = smoothstep( 0.25, 0.75, lineVar );
    vec2 wrinkleGrad = vec2( hR - hL, hU - hD ) * 5.0 * uAge * ( 1.0 - 0.75 * neckZone ) * ( 0.35 + 1.0 * lineVar ) * ( 1.0 - 0.6 * skinCorner );
    vec2 nMicro = micro.xy * 2.0 - 1.0;
    // Pore visibility by region: strong on nose/cheeks, weak on lids and lips.
    float poreMask = ( 0.45 + 0.6 * skinOil + 0.25 * maps.r ) * ( 1.0 - 0.85 * skinLips ) * ( 1.0 - 0.9 * smoothstep( 0.1, 0.5, skinPeri ) );
    float microAmt = uMicroStrength * poreMask * skinMicroFade * ( 1.0 - 0.6 * skinScalp ) * ( 1.0 - skinInterior );
    // Finer second octave, rotated, for non-repetitive relief.
    vec2 nMicro2 = texture2D( tSkinMicro, mat2( 0.8, 0.6, -0.6, 0.8 ) * microUv * 2.3 + 0.17 ).xy * 2.0 - 1.0;
    // Mid-frequency relief (1-3 mm skin texture), visible at broadcast distance.
    vec2 nMeso = texture2D( tSkinMicro, mat2( 0.6, -0.8, 0.8, 0.6 ) * microUv * 0.31 + 0.53 ).xy * 2.0 - 1.0;
    // Relief from the photo detail (darker = lower), forward differences.
    vec2 ptex = vec2( 1.5 / 2048.0, 1.5 / 1024.0 );
    vec3 lumW = vec3( 0.3, 0.55, 0.15 );
    // Raw detail at the centre too (photoD is band-adjusted above).
    float pH0 = photoL;
    vec2 photoGrad = vec2( dot( skinPhotoDetail( vUv + vec2( ptex.x, 0.0 ) ), lumW ) - pH0,
        dot( skinPhotoDetail( vUv + vec2( 0.0, ptex.y ) ), lumW ) - pH0 ) * 2.2 * photoAmt * ( 1.0 - 0.3 * uPhotoYouth );
    // Streaky (smeared) source detail makes steep, aligned micro-slopes:
    // fade them where smeared and cap the slope (see also the channel
    // clamp in RE_Direct_Skin).
    photoGrad *= 1.0 - 0.85 * photoSmear;
    photoGrad *= min( 1.0, 0.3 / max( length( photoGrad ), 1e-4 ) );
    vec2 detail = nMacro - wrinkleGrad - photoGrad + nMeso * ( 0.18 + 0.14 * uAge ) * poreMask * ( 1.0 - skinInterior );
    vec2 xy = detail + ( nMicro + nMicro2 * 0.5 ) * microAmt;
    normal = normalize( tbn * vec3( xy, 1.0 ) );
    skinSpecNormal = normalize( tbn * vec3( xy + skinSpecSlope * 0.25 * skinSpecAmt * poreMask, 1.0 ) );
    // Scattering normals: red sees only the macro shape, green half the folds.
    skinSmoothNormal = normalize( tbn * vec3( nMacro * 0.5 - wrinkleGrad * 0.2, 1.0 ) );
    skinMidNormal = normalize( tbn * vec3( detail * 0.8 + nMicro * microAmt * 0.25, 1.0 ) );
    // Lip lines (rest-space relief slope -> view-space surface gradient).
    if ( dot( skinLipGrad, skinLipGrad ) > 0.0 ) {
        vec3 gV = vRestAxX * skinLipGrad.x + vRestAxY * skinLipGrad.y;
        gV -= N * dot( gV, N );
        normal = normalize( normal - gV );
        skinSpecNormal = normalize( skinSpecNormal - gV * 1.15 );
        skinMidNormal = normalize( skinMidNormal - gV * 0.5 );
    }
    skinAo = mix( macro.b, 1.0, max( skinNeckEdge, skinCorner * 0.55 ) );
    // The socket's occlusion is the cavity model (its baked AO is zero).
    skinAo = mix( skinAo, 1.0, skinMouthSocket );
    // Eye socket: no baked AO either; visible near the lid margin, dark behind the eyeball.
    skinAo = mix( skinAo, mix( 0.06, 0.8, eyeFront ), eyeSocket );
    // The neck mesh ends facing slightly down while the chest below faces
    // up: bend the last few centimetres towards the chest orientation so
    // shading under a high key light stays continuous across the neckline.
    if ( skinNeckEdge > 0.0 ) {
        vec3 upV = normalize( ( viewMatrix * vec4( 0.0, 1.0, 0.0, 0.0 ) ).xyz );
        float tilt = skinNeckEdge * skinNeckEdge * 0.22;
        normal = normalize( normal + upV * tilt );
        skinSpecNormal = normalize( skinSpecNormal + upV * tilt );
        skinSmoothNormal = normalize( skinSmoothNormal + upV * tilt );
        skinMidNormal = normalize( skinMidNormal + upV * tilt );
    }
}
`;

const SKIN_AO = /* glsl */`
{
    float ao = skinAo;
    // Coloured occlusion: light that reaches cavities has scattered through
    // tissue, so occluded skin keeps more red.
    vec3 aoC = mix( vec3( ao ), pow( vec3( ao ), vec3( 0.55, 1.0, 1.2 ) ), 0.8 ) * ( 1.0 - skinInterior * 0.85 );
    reflectedLight.indirectDiffuse *= aoC;
    float specAo = ao * ao * ( 1.0 - 0.5 * skinCavity ) * ( 1.0 - skinInterior * 0.9 ) * ( 1.0 - skinMouthIn * 0.85 );
    // Skin does not mirror the room evenly at grazing angles: micro-shadowing
    // and vellus hair break the Fresnel rise up, so silhouettes get no even
    // glossy outline.
    float grazeS = pow( 1.0 - saturate( dot( geometryNormal, geometryViewDir ) ), 3.0 );
    specAo *= 1.0 - grazeS * clamp( 0.35 + skinSpecField * 2.5 * skinSpecAmt, 0.0, 0.8 );
    reflectedLight.indirectSpecular *= specAo * skinSpecScale;
    // Inner lips see the mouth and lips, not the (blue) room: what little
    // ambient light gets in is warm bounce.
    reflectedLight.indirectSpecular *= mix( vec3( 1.0 ), vec3( 1.0, 0.8, 0.65 ), skinMouthIn );
    reflectedLight.indirectDiffuse = mix( reflectedLight.indirectDiffuse,
        vec3( dot( reflectedLight.indirectDiffuse, vec3( 0.3, 0.55, 0.15 ) ) ) * vec3( 1.25, 0.85, 0.7 ), skinMouthIn );
    // Inside the mouth: the room through the lip opening plus warm bounce.
    if ( skinMouthSocket > 0.5 ) {
        float envIrr = dot( iblIrradiance + irradiance, vec3( 0.3, 0.55, 0.15 ) );
        reflectedLight.indirectDiffuse = ( envIrr * mouthCavityAmbient( skinMouthView, uMouthOpen )
            + mouthCavityBounce( skinMouthView, uMouthOpen ) ) * BRDF_Lambert( skinAlbedo );
        reflectedLight.indirectSpecular *= skinMouthView / max( specAo, 1e-3 ) * 0.5;
    }
    #if defined( USE_SHEEN )
        sheenSpecularIndirect *= ao * ( 1.0 - skinMouthIn );
    #endif
}
`;

export function createSkinMaterial(textures, deformUniforms) {
    const uniforms = createSkinUniforms(textures);
    const material = new THREE.MeshPhysicalMaterial({
        color: 0xffffff,
        roughness: 0.46,
        metalness: 0,
        specularIntensity: 1.0,
        specularColor: new THREE.Color(1, 1, 1),
        ior: 1.4,
        sheen: 0.06,
        sheenRoughness: 0.7,
        sheenColor: new THREE.Color(0.32, 0.24, 0.21),
        envMapIntensity: 0.85
    });
    patchHeadMaterial(material, deformUniforms, {
        cacheKey: 'skin',
        defines: { SEIMAS_EYES: '', USE_UV: '' },
        uniforms,
        vertexPars: SKIN_VERTEX_PARS,
        vertexPost: SKIN_VERTEX_POST,
        fragmentPars: SKIN_FRAGMENT_PARS + MOUTH_FWD_VARYING + SKIN_HEAD_PARS,
        fragmentReplace: [
            ['#include <lights_physical_pars_fragment>', SKIN_DIRECT],
            ['#include <map_fragment>', SKIN_ALBEDO],
            ['#include <roughnessmap_fragment>', SKIN_ROUGHNESS],
            ['#include <normal_fragment_maps>', SKIN_NORMAL],
            ['#include <aomap_fragment>', SKIN_AO],
            ['#include <shadowmap_pars_fragment>', SKIN_SHADOW_PARS],
            ['#include <opaque_fragment>', '#include <opaque_fragment>\nif ( abs( uSkinDebug - 5.0 ) < 0.5 ) gl_FragColor = vec4( ( reflectedLight.directSpecular + reflectedLight.indirectSpecular ) * 6.0, 1.0 );\nelse if ( uSkinDebug > 0.5 ) gl_FragColor = vec4( skinDebugColor, 1.0 );']
        ],
        onShader(shader) {
            // lights_fragment_begin is included verbatim; expand and patch the
            // directional shadow term for the red penumbra.
            const chunk = THREE.ShaderChunk.lights_fragment_begin;
            if (chunk.includes(SKIN_SHADOW_SEARCH)) {
                shader.fragmentShader = shader.fragmentShader.replace('#include <lights_fragment_begin>',
                    chunk.replace(SKIN_SHADOW_SEARCH, SKIN_SHADOW_REPLACE));
            }
        }
    });
    material.userData.skinUniforms = uniforms;
    return material;
}

// ---- Chest / neckline skin (wardrobe 'chest-skin' mesh).
// Its UVs are cylindrical in metres (not head UVs), so it uses the same tone
// model and lighting as the head with the head maps replaced by the values
// they take at the bottom of the neck (flush 0.19, melanin modulation 0.37,
// mottle 0.59), and tiling pore detail only. The head shader blends towards
// the same constants near its lower edge, so the two meet without a seam.
const CHEST_VERTEX_PARS = /* glsl */`
varying float vPart;
varying vec3 vRest;
`;
const CHEST_VERTEX_POST = /* glsl */`
vPart = 0.0;
vRest = position;
`;

const CHEST_ALBEDO = /* glsl */`
vec2 microUv = vUv * 58.0;
vec4 micro = texture2D( tSkinMicro, microUv );
float footprint = length( fwidth( microUv ) ) * 512.0;
skinMicroFade = 1.0 / ( 1.0 + max( footprint - 0.8, 0.0 ) * 0.9 );
skinCavity = clamp( ( micro.a - 0.5 ) * 1.6, 0.0, 1.0 );
skinInterior = 0.0;
skinMouthIn = 0.0;
skinMouthFwd = vec3( 0.0, 0.0, 1.0 );
skinCurv = 0.12;
skinThin = 0.0;
skinSpecField = 0.0;
skinSpecAmt = 0.0;
skinSpecScale = mix( 0.84, 0.7, clamp( uPhotoYouth / 0.7, 0.0, 1.0 ) );
skinSpecSlope = vec2( 0.0 );
#ifdef USE_COLOR
    // The wardrobe's notch AO sits right where the neck crosses the chest;
    // ignore it there so the crossing does not read as a dark seam.
    skinAo = mix( vColor.r, 1.0, smoothstep( -0.2, -0.17, vRest.y ) );
#else
    skinAo = 1.0;
#endif
// Short necks end above the chest's usual start, where the chest faces the
// key light and reads lighter than the shadowed neck rim: shade the first
// two centimetres below the rim (normal-length necks are unaffected).
skinAo *= 1.0 - 0.3 * smoothstep( -0.17, -0.16, uNeckRimY ) * smoothstep( uNeckRimY - 0.018, uNeckRimY, vRest.y );
// Broad, low-contrast tone variation (no head-map blotches).
float mott = 0.09 + ( texture2D( tSkinMicro, vUv * 1.3 + 0.41 ).a - 0.5 ) * 0.35;
float mott2 = ( texture2D( tSkinMicro, vUv * 4.1 + 0.13 ).a - 0.5 ) * 0.5;
float spotField = texture2D( tSkinMicro, microUv * 0.43 + uSpotOffset ).b;
float spotThr = 1.0 - uSpotAmount * 0.12;
float spot = smoothstep( spotThr, spotThr + 0.25, spotField );
float mel = uMelanin * ( 0.886 + mott * uMottle * 0.35 ) + spot * ( 0.06 + uMelanin * 0.2 );
float hbO = uHemoglobin * ( 0.64 + 0.193 * uRedness * 0.42 + mott2 * 0.45 + mott * 0.3 );
float toneL = texture2D( tSkinMicro, microUv * 0.023 + 0.61 ).a - 0.5;
float toneM = texture2D( tSkinMicro, microUv * 0.047 + 0.13 ).a - 0.5;
hbO *= 1.0 + toneL * 0.7 + toneM * 0.4;
mel *= 1.0 + toneL * 0.12 - toneM * 0.1;
vec3 albedo = skinChromophores( mel, hbO, 0.04, uCarotene );
albedo *= 1.0 - skinCavity * 0.1 * skinMicroFade;
float tone = texture2D( tSkinMicro, microUv * 0.21 + 0.71 ).a - 0.5;
float toneCm = texture2D( tSkinMicro, microUv * 0.061 + 0.29 ).a - 0.5;
albedo *= 1.0 + tone * 0.1 + toneCm * ( 0.07 + 0.08 * uAge );
skinAlbedo = albedo;
diffuseColor.rgb = albedo;
`;

const CHEST_ROUGHNESS = /* glsl */`
float roughnessFactor = roughness;
roughnessFactor += skinCavity * 0.08 * skinMicroFade + uMicroStrength * ( 0.03 + 0.1 * ( 1.0 - skinMicroFade ) );
roughnessFactor += uAge * 0.04;
roughnessFactor = clamp( roughnessFactor, 0.22, 0.9 );
`;

const CHEST_NORMAL = /* glsl */`
skinSmoothNormal = normal;
skinMidNormal = normal;
skinSpecNormal = normal;
{
    vec3 q0 = dFdx( - vViewPosition );
    vec3 q1 = dFdy( - vViewPosition );
    vec2 st0 = dFdx( vUv );
    vec2 st1 = dFdy( vUv );
    vec3 N = normal;
    vec3 q1perp = cross( q1, N );
    vec3 q0perp = cross( N, q0 );
    vec3 T = q1perp * st0.x + q0perp * st1.x;
    vec3 B = q1perp * st0.y + q0perp * st1.y;
    float det = max( dot( T, T ), dot( B, B ) );
    float scale = ( det == 0.0 ) ? 0.0 : inversesqrt( det );
    mat3 tbn = mat3( T * scale, B * scale, N );
    vec2 nMicro = micro.xy * 2.0 - 1.0;
    vec2 nMicro2 = texture2D( tSkinMicro, mat2( 0.8, 0.6, -0.6, 0.8 ) * microUv * 2.3 + 0.17 ).xy * 2.0 - 1.0;
    vec2 nMeso = texture2D( tSkinMicro, mat2( 0.6, -0.8, 0.8, 0.6 ) * microUv * 0.31 + 0.53 ).xy * 2.0 - 1.0;
    float microAmt = uMicroStrength * 0.55 * skinMicroFade;
    vec2 xy = nMeso * ( 0.08 + 0.06 * uAge ) + ( nMicro + nMicro2 * 0.5 ) * microAmt;
    normal = normalize( tbn * vec3( xy, 1.0 ) );
    skinMidNormal = normalize( tbn * vec3( xy * 0.5, 1.0 ) );
    // Where the chest emerges from under the neck, lean towards the neck's
    // (more vertical) orientation so the two shade alike across the crossing.
    vec3 upV = normalize( ( viewMatrix * vec4( 0.0, 1.0, 0.0, 0.0 ) ).xyz );
    float chestTop = smoothstep( -0.19, -0.163, vRest.y );
    normal = normalize( normal - upV * dot( normal, upV ) * chestTop * 0.5 );
    skinSpecNormal = normal;
    skinMidNormal = normalize( skinMidNormal - upV * dot( skinMidNormal, upV ) * chestTop * 0.5 );
    skinSmoothNormal = normalize( skinSmoothNormal - upV * dot( skinSmoothNormal, upV ) * chestTop * 0.5 );
}
`;

/**
 * Skin material for the wardrobe's open-neckline chest mesh
 * (pass as buildWardrobe options.chestMaterial). Shares the head's skin
 * uniforms when `sharedUniforms` (head material.userData.skinUniforms) is
 * given, so it follows every applySkinPersona call on the head; otherwise it
 * owns uniforms and `persona` (if given) is applied. Re-apply a persona later
 * with applySkinPersona(material.userData.skinUniforms, persona). The caller
 * owns and disposes the material.
 */
export function createChestSkinMaterial(textures, persona = null, sharedUniforms = null) {
    const uniforms = sharedUniforms || createSkinUniforms(textures);
    if (!sharedUniforms && persona) applySkinPersona(uniforms, persona);
    const material = new THREE.MeshPhysicalMaterial({
        color: 0xffffff,
        roughness: 0.48,
        metalness: 0,
        specularIntensity: 0.9,
        specularColor: new THREE.Color(1, 1, 1),
        ior: 1.4,
        sheen: 0.06,
        sheenRoughness: 0.7,
        sheenColor: new THREE.Color(0.32, 0.24, 0.21),
        envMapIntensity: 0.85,
        vertexColors: true
    });
    material.defines = { USE_UV: '' };
    material.onBeforeCompile = shader => {
        Object.assign(shader.uniforms, uniforms);
        shader.vertexShader = shader.vertexShader
            .replace('#include <common>', '#include <common>\n' + CHEST_VERTEX_PARS)
            .replace('#include <begin_vertex>', '#include <begin_vertex>\n' + CHEST_VERTEX_POST);
        let fs = shader.fragmentShader
            .replace('#include <common>', '#include <common>\n' + SKIN_FRAGMENT_PARS)
            .replace('#include <lights_physical_pars_fragment>', SKIN_DIRECT)
            .replace('#include <color_fragment>', CHEST_ALBEDO)
            .replace('#include <roughnessmap_fragment>', CHEST_ROUGHNESS)
            .replace('#include <normal_fragment_maps>', CHEST_NORMAL)
            .replace('#include <aomap_fragment>', SKIN_AO)
            .replace('#include <shadowmap_pars_fragment>', SKIN_SHADOW_PARS);
        const chunk = THREE.ShaderChunk.lights_fragment_begin;
        if (chunk.includes(SKIN_SHADOW_SEARCH)) {
            fs = fs.replace('#include <lights_fragment_begin>', chunk.replace(SKIN_SHADOW_SEARCH, SKIN_SHADOW_REPLACE));
        }
        shader.fragmentShader = fs;
    };
    material.customProgramCacheKey = () => 'seimas-chest-skin';
    material.userData.skinUniforms = uniforms;
    return material;
}

/**
 * Maps a persona's skin description to shader uniforms. Concentrations are
 * relative chromophore densities: melanin ~0.5 (very fair) .. 3 (dark brown),
 * haemoglobin ~0.2 (pale) .. 0.45 (ruddy), carotene 0 .. 0.35 (yellow/olive).
 */
export function applySkinPersona(s, persona) {
    const sk = persona.skin;
    s.uMelanin.value = sk.melanin;
    s.uHemoglobin.value = sk.hemoglobin;
    s.uCarotene.value = sk.carotene;
    // Young skin (and women's, whose texture is kept fine) needs more
    // capillary flush and blotchiness (nose, cheeks, chin): without it a
    // smooth face reads as an evenly tinted shell. Older men keep their tuned
    // values (their texture carries the variation).
    const youth = Math.min(1, Math.max(0, 1 - persona.ageT * 1.4));
    const flushW = Math.max(youth, persona.female ? 0.7 : 0);
    s.uRedness.value = sk.redness * (1 + 0.4 * flushW);
    s.uMottle.value = sk.mottle * (1 + 0.35 * flushW);
    // Women: lighter under-eye (concealer / thicker tissue), less hollow look.
    // (kept above zero: the faint under-eye shadow is part of the eye's shape).
    s.uPeri.value = sk.peri * (persona.female ? 0.75 : 1);
    s.uMakeup.value = sk.makeup;
    s.uSpotAmount.value = sk.spots;
    s.uSpotOffset.value.set(sk.spotOffset[0], sk.spotOffset[1]);
    s.uLipColor.value.setRGB(sk.lip[0], sk.lip[1], sk.lip[2]);
    // Natural vermilion contrast: men only slightly redder than skin, women
    // varied per persona (deterministic from the spot offset hash).
    const lipVar = sk.spotOffset ? sk.spotOffset[1] : 0.5;
    // Kept low: saturated, evenly coloured lips read as painted on.
    s.uLipStrength.value = persona.female ? 0.12 + lipVar * 0.3 : lipVar * 0.06;
    // Vermilion colour strength: women vary widely, men stay close to their
    // skin tone; lips pale with age. A second hash keeps it independent of
    // the spot layout.
    const lipVar2 = (lipVar * 7.31 + (sk.spotOffset ? sk.spotOffset[0] : 0.3) * 3.7) % 1;
    s.uLipTone.value = Math.max(0.05, (persona.female ? 0.55 + 0.4 * lipVar2 : 0.18 + 0.3 * lipVar2) - 0.3 * persona.ageT);
    s.uAgeT.value = persona.ageT;
    s.uFemale.value = persona.female ? 1 : 0;
    // Women: finer skin texture and lines at the same age (thicker
    // subcutaneous fat, skincare); men keep the full age term.
    s.uAge.value = Math.min(1, 0.1 + persona.ageT * (persona.female ? 0.6 : 0.95));
    s.uMicroStrength.value = 0.34 + persona.ageT * 0.16 + (persona.female ? -0.06 : 0.04) + 0.06 * youth;
    // Older faces keep the full photo gain; young ones get less, and their
    // mid band (blotches, lines) and darkening side are suppressed in the
    // shader via uPhotoYouth (women count as slightly younger).
    s.uPhotoAmt.value = 0.9 + 0.25 * persona.ageT;
    // Capped below 1: fully suppressed photo detail left young skin as an
    // airbrushed, featureless surface; part of the mid band stays.
    s.uPhotoYouth.value = 0.7 * Math.min(1, Math.max(0, 1 - persona.ageT * 1.4 + (persona.female ? 0.2 : 0)));
    // Thin-tissue glow (ears, nostrils) kept moderate: at full strength the
    // back-lit ears read as orange rubber.
    s.uTranslucency.value = 0.55;
    applyPhotoSkin(s, persona);
}
