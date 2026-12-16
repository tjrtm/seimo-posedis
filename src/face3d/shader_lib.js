// Shared GLSL snippets and material patching helpers for the 3D head.
import * as THREE from 'three';

// Uniforms shared by every material that renders part of the head (skin,
// eyes, mouth, hair, brows, glasses). One object, referenced everywhere, so a
// single update per frame drives all passes including shadow depth.
export function createDeformUniforms() {
    return {
        uHeadEuler: { value: new THREE.Vector3() },       // pitch, yaw, roll (radians)
        uHeadOffset: { value: new THREE.Vector3() },      // metres
        uHeadPivot: { value: new THREE.Vector3(0, -0.045, -0.015) },
        uNeckRange: { value: new THREE.Vector2(-0.112, -0.035) },
        uEyeCenter: { value: [new THREE.Vector3(0.031, 0.036, 0.08), new THREE.Vector3(-0.031, 0.036, 0.08)] },
        uEyeRot: { value: [new THREE.Matrix3(), new THREE.Matrix3()] },
        uTime: { value: 0 }
    };
}

export const DEFORM_PARS = /* glsl */`
uniform vec3 uHeadEuler;
uniform vec3 uHeadOffset;
uniform vec3 uHeadPivot;
uniform vec2 uNeckRange;
uniform vec3 uEyeCenter[2];
uniform mat3 uEyeRot[2];
uniform float uTime;
#ifdef SEIMAS_EYES
attribute float aPart;
#endif

mat3 seimasRot(vec3 e) {
    float cx = cos(e.x), sx = sin(e.x);
    float cy = cos(e.y), sy = sin(e.y);
    float cz = cos(e.z), sz = sin(e.z);
    mat3 rx = mat3(1.0, 0.0, 0.0, 0.0, cx, sx, 0.0, -sx, cx);
    mat3 ry = mat3(cy, 0.0, -sy, 0.0, 1.0, 0.0, sy, 0.0, cy);
    mat3 rz = mat3(cz, sz, 0.0, -sz, cz, 0.0, 0.0, 0.0, 1.0);
    return ry * rx * rz;
}

float seimasHeadWeight(vec3 rest) {
    return smoothstep(uNeckRange.x, uNeckRange.y, rest.y);
}

int seimasEyeIndex() {
    #ifdef SEIMAS_EYES
        float p = floor(aPart + 0.5);
        if (p == 6.0 || p == 8.0) return 0;
        if (p == 7.0 || p == 9.0) return 1;
    #endif
    return -1;
}

vec3 seimasEyeRotate(vec3 p, int eye) {
    if (eye == 0) return uEyeCenter[0] + uEyeRot[0] * (p - uEyeCenter[0]);
    if (eye == 1) return uEyeCenter[1] + uEyeRot[1] * (p - uEyeCenter[1]);
    return p;
}

vec3 seimasEyeRotateDir(vec3 n, int eye) {
    if (eye == 0) return uEyeRot[0] * n;
    if (eye == 1) return uEyeRot[1] * n;
    return n;
}

vec3 seimasDeformPosition(vec3 p, vec3 rest) {
    p = seimasEyeRotate(p, seimasEyeIndex());
    float w = seimasHeadWeight(rest);
    mat3 r = seimasRot(uHeadEuler * w);
    return uHeadPivot + r * (p - uHeadPivot) + uHeadOffset * w;
}

vec3 seimasDeformNormal(vec3 n, vec3 rest) {
    n = seimasEyeRotateDir(n, seimasEyeIndex());
    return seimasRot(uHeadEuler * seimasHeadWeight(rest)) * n;
}
`;

// Head forward axis in view space (the mouth opening faces it). Used by the
// mouth-interior materials to let only light from in front of the face
// reach inside; rim and back lights are blocked by the head.
export const MOUTH_FWD_VARYING = 'varying vec3 vMouthFwd;\n';
export const MOUTH_FWD_VERTEX = 'vMouthFwd = normalize( normalMatrix * ( seimasRot( uHeadEuler ) * vec3( 0.0, 0.0, 1.0 ) ) );\n';

// How much of the outside world a point inside the mouth sees through the
// lip opening (rest-pose coordinates, metres). View factor of the opening,
// treated as a disc of area A at distance r facing forward:
// F ~ A cos / (A + pi r^2). The opening grows with the jaw; multiple bounces
// off the red mucosa keep a small floor so the deepest cavity is a dark
// red-brown, never black. Shared by the inner lips/cheeks (skin), gums,
// tongue and teeth so their shading matches across material borders.
export const MOUTH_CAVITY_GLSL = /* glsl */`
float mouthCavityView( vec3 rest, float open ) {
    vec3 c = vec3( 0.0, -0.0345, 0.109 );
    vec3 d = c - rest;
    float r2 = dot( d, d );
    float area = 0.046 * ( 0.0025 + 0.034 * clamp( open, 0.0, 1.2 ) );
    // Points beside the opening see it obliquely.
    float cosA = mix( 0.25, 1.0, clamp( d.z * inversesqrt( max( r2, 1e-8 ) ), 0.0, 1.0 ) );
    float F = area * cosA / ( area + 3.14159 * r2 );
    return clamp( F, 0.0, 1.0 );
}
// Average opening view factor over the cavity walls (~5 cm away).
float mouthCavityMeanView( float open ) {
    float area = 0.046 * ( 0.0025 + 0.034 * clamp( open, 0.0, 1.2 ) );
    return area / ( area + 0.0079 );
}
// Multiplier for the room (environment) irradiance at an interior point
// (the hue of the walls' own albedo is applied by the caller; the tint is
// kept mild because the tone mapper's toe saturates dark reds strongly):
// direct view of the room through the opening plus what the red, wet walls
// pass on after a few bounces (red survives more bounces than green/blue).
vec3 mouthCavityAmbient( float F, float open ) {
    vec3 tint = vec3( 1.0, 0.86, 0.8 );
    return vec3( F ) + ( 1.0 - F ) * tint * mouthCavityMeanView( open ) * 2.5;
}
// Key light that entered through the opening, hit the tongue and lower lip
// and was scattered around the cavity (irradiance, before albedo).
vec3 mouthCavityBounce( float F, float open ) {
    vec3 tint = vec3( 1.0, 0.86, 0.8 );
    return uMouthKey * tint * mouthCavityMeanView( open ) * ( 0.55 + 0.4 * F );
}
`;
export const MOUTH_CAVITY_PARS = 'uniform vec3 uMouthKey;\n' + MOUTH_CAVITY_GLSL;

// Soft key-light shadow shared by every head material that receives it. The
// stock PCF filter takes 5 rotated taps; over the key's wide radius that
// shows as a per-pixel dither, which on the bright, smooth sclera reads as a
// regular halftone grid. 16 Vogel taps (same rotation noise) instead.
export const SOFT_SHADOW_SEARCH = 'getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize';
export const SOFT_SHADOW_PARS = /* glsl */`
#include <shadowmap_pars_fragment>
#if defined( USE_SHADOWMAP ) && defined( SHADOWMAP_TYPE_PCF )
float seimasSoftShadow( sampler2DShadow shadowMap, vec2 shadowMapSize, float shadowIntensity, float shadowBias, float shadowRadius, vec4 shadowCoord ) {
    shadowCoord.xyz /= shadowCoord.w;
    #ifdef USE_REVERSED_DEPTH_BUFFER
        shadowCoord.z -= shadowBias;
    #else
        shadowCoord.z += shadowBias;
    #endif
    if ( shadowCoord.x < 0.0 || shadowCoord.x > 1.0 || shadowCoord.y < 0.0 || shadowCoord.y > 1.0 || shadowCoord.z > 1.0 ) return 1.0;
    vec2 radius = shadowRadius / shadowMapSize;
    #ifdef SEIMAS_SHADOW_STATIC
        // Smooth surfaces (eyeball, teeth): a fixed tap pattern. Per-pixel
        // rotation noise shows there as a fine dot grid; 16 bilinear PCF
        // taps over the wide radius are smooth enough without it.
        const float phi = 0.0;
    #else
        float phi = interleavedGradientNoise( gl_FragCoord.xy ) * PI2;
    #endif
    float shadow = 0.0;
    for ( int k = 0; k < 16; k ++ ) {
        shadow += texture( shadowMap, vec3( shadowCoord.xy + vogelDiskSample( k, 16, phi ) * radius, shadowCoord.z ) );
    }
    return mix( 1.0, shadow / 16.0, shadowIntensity );
}
#define SEIMAS_GET_SHADOW seimasSoftShadow
#else
#define SEIMAS_GET_SHADOW getShadow
#endif
`;

/**
 * fragmentReplace entry + onShader hook giving a patched material the soft
 * 16-tap key shadow (lights_fragment_begin is expanded and its directional
 * getShadow call swapped).
 */
export const SOFT_SHADOW_REPLACE = ['#include <shadowmap_pars_fragment>', SOFT_SHADOW_PARS];
export function softenKeyShadow(shader) {
    const chunk = THREE.ShaderChunk.lights_fragment_begin;
    if (!chunk.includes(SOFT_SHADOW_SEARCH)) {
        console.warn('Head shader patch target missing: directional getShadow');
        return;
    }
    shader.fragmentShader = shader.fragmentShader.replace('#include <lights_fragment_begin>',
        chunk.split(SOFT_SHADOW_SEARCH).join('SEIMAS_GET_SHADOW( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize'));
}

/**
 * Patches a built-in material so that it follows the head pose (neck bend,
 * eye rotation). `extra` lets callers inject more code:
 *   { defines, uniforms, vertexPars, vertexBegin, vertexPost, fragmentPars,
 *     fragmentReplace: [[search, replacement], ...], cacheKey }
 */
export function patchHeadMaterial(material, deformUniforms, extra = {}) {
    material.defines = Object.assign({}, material.defines || {}, extra.defines || {});
    const prev = material.onBeforeCompile;
    material.onBeforeCompile = (shader, renderer) => {
        if (prev) prev(shader, renderer);
        Object.assign(shader.uniforms, deformUniforms, extra.uniforms || {});
        let vs = shader.vertexShader;
        vs = vs.replace('#include <common>', '#include <common>\n' + DEFORM_PARS + (extra.vertexPars || ''));
        if (extra.vertexBegin) {
            vs = vs.replace('#include <begin_vertex>', extra.vertexBegin);
        }
        if (vs.includes('#include <defaultnormal_vertex>')) {
            vs = vs.replace('#include <defaultnormal_vertex>',
                'objectNormal = seimasDeformNormal(objectNormal, position);\n#include <defaultnormal_vertex>');
        }
        vs = vs.replace('#include <skinning_vertex>',
            '#include <skinning_vertex>\ntransformed = seimasDeformPosition(transformed, position);\n' + (extra.vertexPost || ''));
        shader.vertexShader = vs;
        let fs = shader.fragmentShader;
        if (extra.fragmentPars) fs = fs.replace('#include <common>', '#include <common>\n' + extra.fragmentPars);
        for (const [search, replacement] of extra.fragmentReplace || []) {
            if (!fs.includes(search)) {
                console.warn('Head shader patch target missing:', search);
            }
            fs = fs.replace(search, replacement);
        }
        shader.fragmentShader = fs;
        if (extra.onShader) extra.onShader(shader);
    };
    const key = 'seimas-head:' + (extra.cacheKey || material.type);
    material.customProgramCacheKey = () => key;
    return material;
}

/** Depth / distance materials for shadow casting that follow the head pose. */
export function createHeadDepthMaterial(deformUniforms, extra = {}) {
    const material = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
    return patchHeadMaterial(material, deformUniforms, Object.assign({}, extra, { cacheKey: 'depth:' + (extra.cacheKey || '') }));
}
