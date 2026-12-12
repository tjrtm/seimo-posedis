// Eyes (procedural iris/sclera, wet cornea shell, lid occlusion, tear line,
// eyelashes) and mouth interior (teeth, gums, tongue) materials.
import * as THREE from 'three';
import { patchHeadMaterial } from './shader_lib.js';

export function createEyeUniforms() {
    return {
        uEyeAxis: { value: [new THREE.Vector3(0.05, 0, 1).normalize(), new THREE.Vector3(-0.05, 0, 1).normalize()] },
        uIrisRadius: { value: 0.0064 },
        uPupilRadius: { value: 0.0021 },
        uIrisInner: { value: new THREE.Color(0.35, 0.22, 0.08) },
        uIrisOuter: { value: new THREE.Color(0.12, 0.2, 0.26) },
        uIrisSeed: { value: 0.3 },
        uScleraTint: { value: new THREE.Color(0.8, 0.76, 0.72) },
        uScleraRed: { value: 0.3 }
    };
}

const EYE_VERTEX_PARS = /* glsl */`
varying vec3 vEyeLocal;
varying float vEyeIdx;
`;

const EYE_VERTEX_POST = /* glsl */`
{
    int eyeIdx = seimasEyeIndex();
    vEyeIdx = float(eyeIdx);
    vEyeLocal = eyeIdx == 0 ? position - uEyeCenter[0] : position - uEyeCenter[1];
}
`;

const EYE_FRAGMENT_PARS = /* glsl */`
uniform vec3 uEyeAxis[2];
uniform float uIrisRadius;
uniform float uPupilRadius;
uniform vec3 uIrisInner;
uniform vec3 uIrisOuter;
uniform float uIrisSeed;
uniform vec3 uScleraTint;
uniform float uScleraRed;
varying vec3 vEyeLocal;
varying float vEyeIdx;

float eyeHash(vec2 p) { return fract(sin(dot(p, vec2(41.3, 289.1))) * 43758.5453); }
float eyeNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = eyeHash(i), b = eyeHash(i + vec2(1.0, 0.0));
    float c = eyeHash(i + vec2(0.0, 1.0)), d = eyeHash(i + vec2(1.0, 1.0));
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
// Angular noise that wraps cleanly around the iris (period = cells).
float eyeRadialNoise(float ang, float r, float cells, float rScale) {
    float a = ang / 6.2831853 * cells;
    float n0 = eyeNoise(vec2(a, r * rScale));
    float n1 = eyeNoise(vec2(a - cells, r * rScale));
    return mix(n0, n1, smoothstep(cells - 1.0, cells, a));
}
float eyeIrisMask;
float eyeLimbus;
`;

const EYE_ALBEDO = /* glsl */`
{
    vec3 axis = vEyeIdx < 0.5 ? uEyeAxis[0] : uEyeAxis[1];
    vec3 l = vEyeLocal;
    float along = dot(l, axis);
    vec3 perp = l - axis * along;
    float rr = length(perp);
    vec3 refU = normalize(cross(vec3(0.0, 1.0, 0.0), axis));
    vec3 refV = cross(axis, refU);
    float ang = atan(dot(perp, refV), dot(perp, refU)) + 3.14159265;
    float front = step(0.0, along);
    float ir = rr / uIrisRadius;                 // 0 centre .. 1 limbus
    float pr = uPupilRadius / uIrisRadius;
    eyeIrisMask = front * (1.0 - smoothstep(0.96, 1.04, ir));
    eyeLimbus = front * smoothstep(0.72, 1.0, ir) * (1.0 - smoothstep(1.0, 1.18, ir));

    // --- iris: radial fibres, collarette, crypts, limbal ring
    float t = clamp((ir - pr) / (1.0 - pr), 0.0, 1.0);
    float seed = uIrisSeed * 37.0;
    float fib = eyeRadialNoise(ang, t + seed, 180.0, 3.0) * 0.55 + eyeRadialNoise(ang, t * 2.0 + seed, 64.0, 6.0) * 0.45;
    float crypt = smoothstep(0.62, 0.8, eyeRadialNoise(ang, t * 1.5 + seed * 2.0, 22.0, 4.0)) * smoothstep(0.25, 0.4, t) * (1.0 - smoothstep(0.7, 0.85, t));
    float collarette = exp(-pow((t - 0.32) / 0.07, 2.0));
    vec3 iris = mix(uIrisInner, uIrisOuter, smoothstep(0.18, 0.6, t));
    iris *= 0.55 + 0.75 * fib;
    iris = mix(iris, uIrisInner * 1.35 + 0.03, collarette * 0.45);
    iris *= 1.0 - crypt * 0.45;
    iris *= mix(1.0, 0.25, smoothstep(0.78, 1.0, t));          // limbal ring
    iris *= mix(0.55, 1.0, smoothstep(0.0, 0.12, t));           // pupil margin
    float pupil = 1.0 - smoothstep(pr - 0.04, pr + 0.02, ir);
    iris = mix(iris, vec3(0.004), pupil);

    // --- sclera: warm white, veins and darkening towards the periphery
    float cosA = along / max(length(l), 1e-5);
    float periphery = smoothstep(0.85, 0.35, cosA);
    float veins = smoothstep(0.62, 0.78, eyeRadialNoise(ang, cosA * 3.0 + seed, 40.0, 7.0)) * periphery;
    vec3 sclera = uScleraTint * mix(1.0, 0.72, periphery);
    sclera = mix(sclera, vec3(0.62, 0.22, 0.2), veins * uScleraRed * 0.6);
    sclera = mix(sclera, sclera * vec3(0.96, 0.9, 0.86), smoothstep(1.0, 1.6, ir) * (1.0 - smoothstep(1.6, 2.4, ir)) * 0.6);

    diffuseColor.rgb = mix(sclera, iris, eyeIrisMask);
}
`;

export function createInnerEyeMaterial(deformUniforms, eyeUniforms) {
    const material = new THREE.MeshPhysicalMaterial({
        color: 0xffffff,
        roughness: 0.42,
        metalness: 0,
        specularIntensity: 0.3,
        envMapIntensity: 0.6
    });
    patchHeadMaterial(material, deformUniforms, {
        cacheKey: 'inner-eye',
        defines: { SEIMAS_EYES: '' },
        uniforms: eyeUniforms,
        vertexPars: EYE_VERTEX_PARS,
        vertexPost: EYE_VERTEX_POST,
        fragmentPars: EYE_FRAGMENT_PARS,
        fragmentReplace: [
            ['#include <map_fragment>', EYE_ALBEDO],
            ['#include <roughnessmap_fragment>', 'float roughnessFactor = mix(roughness, 0.6, eyeIrisMask);']
        ]
    });
    return material;
}

// The outer eyeball shell is rendered as a pure specular, additive layer:
// it carries the cornea bulge and the tear film reflections.
export function createCorneaMaterial(deformUniforms) {
    const material = new THREE.MeshPhysicalMaterial({
        color: 0x000000,
        roughness: 0.035,
        metalness: 0,
        ior: 1.376,
        specularIntensity: 1,
        envMapIntensity: 1.6,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending
    });
    return patchHeadMaterial(material, deformUniforms, {
        cacheKey: 'cornea',
        defines: { SEIMAS_EYES: '' }
    });
}

export function createTearLineMaterial(deformUniforms) {
    const material = new THREE.MeshPhysicalMaterial({
        color: 0x1a0d0c,
        roughness: 0.06,
        metalness: 0,
        ior: 1.33,
        specularIntensity: 1,
        envMapIntensity: 1.4,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -2
    });
    return patchHeadMaterial(material, deformUniforms, { cacheKey: 'tear', defines: { SEIMAS_EYES: '' } });
}

// Soft shadowing of the eyeball by the lids (UE digital-human style shell).
export function createEyeOcclusionMaterial(deformUniforms) {
    const material = new THREE.MeshBasicMaterial({
        color: 0x1a0c08,
        transparent: true,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -4
    });
    return patchHeadMaterial(material, deformUniforms, {
        cacheKey: 'eye-occlusion',
        defines: { SEIMAS_EYES: '', USE_UV: '' },
        fragmentReplace: [
            ['#include <alphamap_fragment>', /* glsl */`
            {
                float lu = vUv.x;
                float lv = vUv.y;
                float upper = smoothstep(0.42, 1.0, lv);
                float lower = smoothstep(0.3, 0.0, lv);
                float corners = smoothstep(0.25, 0.0, lu) + smoothstep(0.75, 1.0, lu);
                diffuseColor.a = clamp(upper * 0.72 + lower * 0.3 + corners * 0.35, 0.0, 0.85);
            }
            `]
        ]
    });
}

// Eyelash strips: procedural strands along u, root at v = 0.5, tips at 0 / 1.
export function createLashMaterial(deformUniforms, lashUniforms) {
    const material = new THREE.MeshStandardMaterial({
        color: 0x0c0907,
        roughness: 0.45,
        metalness: 0,
        side: THREE.DoubleSide,
        transparent: false,
        alphaTest: 0.35,
        alphaToCoverage: true
    });
    return patchHeadMaterial(material, deformUniforms, {
        cacheKey: 'lashes',
        defines: { SEIMAS_EYES: '', USE_UV: '' },
        uniforms: lashUniforms,
        fragmentPars: 'uniform float uLashDensity;\nuniform vec3 uLashColor;\n',
        fragmentReplace: [
            ['#include <alphamap_fragment>', /* glsl */`
            {
                float tip = abs(vUv.y - 0.5) * 2.0;           // 0 root .. 1 tip
                float upperLid = step(0.5, vUv.y);
                float freq = mix(150.0, 230.0, upperLid) * uLashDensity;
                float x = vUv.x * freq;
                float id = floor(x);
                float h = fract(sin(id * 12.9898) * 43758.5453);
                float len = mix(0.55, 1.0, h) * mix(0.28, 1.0, upperLid);
                if (upperLid < 0.5 && fract(h * 7.3) > 0.25) len = 0.0;   // sparse, short lower lashes
                float curl = (tip * tip) * (h - 0.5) * 0.8;
                float d = abs(fract(x + curl) - 0.5);
                float width = mix(0.32, 0.06, tip / len);
                width *= mix(0.6, 1.0, upperLid);
                float strand = (1.0 - smoothstep(width * 0.6, width, d)) * mix(0.42, 1.0, upperLid);
                strand *= 1.0 - smoothstep(len * 0.82, len, tip);
                diffuseColor.a = strand;
                diffuseColor.rgb = uLashColor;
            }
            `]
        ]
    });
}

export function createTeethMaterial(deformUniforms, mouthUniforms) {
    const material = new THREE.MeshPhysicalMaterial({
        color: 0xffffff,
        roughness: 0.22,
        metalness: 0,
        specularIntensity: 0.7,
        clearcoat: 0.4,
        clearcoatRoughness: 0.15,
        envMapIntensity: 0.7
    });
    return patchHeadMaterial(material, deformUniforms, {
        cacheKey: 'teeth',
        defines: { SEIMAS_EYES: '' },
        uniforms: mouthUniforms,
        vertexPars: 'varying vec3 vRest;\n',
        vertexPost: 'vRest = position;\n',
        fragmentPars: 'uniform vec3 uTeethColor;\nuniform float uMouthOpen;\nvarying vec3 vRest;\nfloat mouthDark;\n',
        fragmentReplace: [
            ['#include <map_fragment>', /* glsl */`
            {
                // Darken with depth behind the lips; brighter when the mouth opens.
                float depth = clamp((0.112 - vRest.z) / 0.045, 0.0, 1.0);
                mouthDark = mix(0.25, 0.95, depth);
                mouthDark = mix(mouthDark, mouthDark * 0.65, clamp(uMouthOpen * 1.6, 0.0, 1.0));
                float edge = smoothstep(0.003, 0.0, abs(vRest.y + 0.032)) * 0.15;
                diffuseColor.rgb = uTeethColor * (1.0 - mouthDark) * (1.0 + edge);
            }
            `],
            ['#include <aomap_fragment>', /* glsl */`
                reflectedLight.indirectDiffuse *= 1.0 - mouthDark;
                reflectedLight.indirectSpecular *= (1.0 - mouthDark) * (1.0 - mouthDark);
                reflectedLight.directSpecular *= 1.0 - mouthDark * 0.7;
            `]
        ]
    });
}

export function createMouthMaterial(deformUniforms, mouthUniforms) {
    const material = new THREE.MeshPhysicalMaterial({
        color: 0xffffff,
        roughness: 0.32,
        metalness: 0,
        specularIntensity: 0.6,
        envMapIntensity: 0.5
    });
    return patchHeadMaterial(material, deformUniforms, {
        cacheKey: 'mouth',
        defines: { SEIMAS_EYES: '' },
        uniforms: mouthUniforms,
        vertexPars: 'varying vec3 vRest;\nvarying float vPartM;\n',
        vertexPost: 'vRest = position;\nvPartM = aPart;\n',
        fragmentPars: 'uniform float uMouthOpen;\nvarying vec3 vRest;\nvarying float vPartM;\nfloat mouthDark;\n',
        fragmentReplace: [
            ['#include <map_fragment>', /* glsl */`
            {
                float depth = clamp((0.112 - vRest.z) / 0.05, 0.0, 1.0);
                mouthDark = mix(0.35, 0.97, depth);
                mouthDark = mix(mouthDark, mouthDark * 0.75, clamp(uMouthOpen * 1.6, 0.0, 1.0));
                bool tongue = floor(vPartM + 0.5) == 4.0;
                vec3 base = tongue ? vec3(0.5, 0.2, 0.19) : vec3(0.55, 0.2, 0.21);
                diffuseColor.rgb = base * (1.0 - mouthDark);
            }
            `],
            ['#include <aomap_fragment>', /* glsl */`
                reflectedLight.indirectDiffuse *= 1.0 - mouthDark;
                reflectedLight.indirectSpecular *= (1.0 - mouthDark) * (1.0 - mouthDark);
                reflectedLight.directSpecular *= 1.0 - mouthDark * 0.7;
            `]
        ]
    });
}
