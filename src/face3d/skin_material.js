// Physically based skin for the synthetic head.
//
// MeshPhysicalMaterial + shader patches:
//  * albedo synthesised from procedural masks (melanin, haemoglobin, lips,
//    brows, beard shadow, scalp hair, periorbital tone, mottling) and
//    per-speaker uniforms;
//  * macro normal (creases) + age wrinkles from a height channel + tiling
//    pore/micro-relief normal;
//  * dual specular lobe (base + clearcoat) and peach-fuzz sheen;
//  * subsurface approximation: per-channel wrapped diffuse that uses a
//    smoothed (pre-detail) normal for the red channel, softening the
//    terminator the way light diffusing through skin does;
//  * baked vertex ambient occlusion + mouth/eye socket interior darkening.
import * as THREE from 'three';
import { patchHeadMaterial } from './shader_lib.js';

export function createSkinUniforms(textures) {
    return {
        tSkinMaps: { value: textures.skinMaps },
        tSkinMaps2: { value: textures.skinMaps2 },
        tSkinNormal: { value: textures.skinNormal },
        tSkinMicro: { value: textures.skinMicro },
        uSkinBase: { value: new THREE.Color(0.62, 0.42, 0.33) },
        uSkinRed: { value: new THREE.Color(0.62, 0.22, 0.2) },
        uRedness: { value: 0.5 },
        uLipColor: { value: new THREE.Color(0.5, 0.2, 0.19) },
        uLipStrength: { value: 0.75 },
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
        uMicroStrength: { value: 0.55 },
        uMouthOpen: { value: 0.0 },
        uSkinDebug: { value: 0 }
    };
}

const SKIN_VERTEX_PARS = /* glsl */`
attribute float aAo;
varying float vAo;
varying float vPart;
varying vec3 vRest;
`;

const SKIN_VERTEX_POST = /* glsl */`
vAo = aAo;
vPart = aPart;
vRest = position;
`;

const SKIN_FRAGMENT_PARS = /* glsl */`
uniform sampler2D tSkinMaps;
uniform sampler2D tSkinMaps2;
uniform sampler2D tSkinNormal;
uniform sampler2D tSkinMicro;
uniform vec3 uSkinBase;
uniform vec3 uSkinRed;
uniform float uRedness;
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
uniform float uMouthOpen;
uniform float uSkinDebug;
vec3 skinDebugColor;
varying float vAo;
varying float vPart;
varying vec3 vRest;

vec3 skinSmoothNormal;
float skinCavity;
float skinInterior;

float skinHash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

// Wrapped diffuse per colour channel: red light reaches further around the
// terminator (subsurface scattering in the dermis).
vec3 skinWrapDiffuse(float nlRough, float nlSmooth) {
    vec3 wrap = vec3(0.32, 0.16, 0.11);
    vec3 nl = vec3(nlSmooth, mix(nlSmooth, nlRough, 0.6), nlRough);
    vec3 d = clamp((nl + wrap) / ((1.0 + wrap) * (1.0 + wrap)), 0.0, 1.0);
    return d;
}
`;

// Replaces the direct-light term with the wrapped/subsurface version.
const SKIN_DIRECT = /* glsl */`
#include <lights_physical_pars_fragment>
void RE_Direct_Skin( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial material, inout ReflectedLight reflectedLight ) {
    float nlRough = dot( geometryNormal, directLight.direction );
    float nlSmooth = dot( skinSmoothNormal, directLight.direction );
    float dotNL = saturate( nlRough );
    vec3 irradiance = dotNL * directLight.color;
    #ifdef USE_CLEARCOAT
        float dotNLcc = saturate( dot( geometryClearcoatNormal, directLight.direction ) );
        vec3 ccIrradiance = dotNLcc * directLight.color;
        clearcoatSpecularDirect += ccIrradiance * BRDF_GGX_Clearcoat( directLight.direction, geometryViewDir, geometryClearcoatNormal, material );
    #endif
    #ifdef USE_SHEEN
        sheenSpecularDirect += irradiance * BRDF_Sheen( directLight.direction, geometryViewDir, geometryNormal, material.sheenColor, material.sheenRoughness );
    #endif
    reflectedLight.directSpecular += irradiance * BRDF_GGX( directLight.direction, geometryViewDir, geometryNormal, material ) * (1.0 - 0.6 * skinCavity);
    vec3 diffuseIrr = skinWrapDiffuse( nlRough, nlSmooth ) * directLight.color * 1.06;
    reflectedLight.directDiffuse += diffuseIrr * BRDF_Lambert( material.diffuseColor ) * (1.0 - skinInterior * 0.8);
}
#undef RE_Direct
#define RE_Direct RE_Direct_Skin
`;

const SKIN_ALBEDO = /* glsl */`
vec4 maps = texture2D( tSkinMaps, vUv );
vec4 maps2 = texture2D( tSkinMaps2, vUv );
vec2 microUv = vUv * vec2( 2.0, 1.0 ) * uMicroScale;
vec4 micro = texture2D( tSkinMicro, microUv );
skinCavity = clamp( (micro.a - 0.5) * 1.6, 0.0, 1.0 );
float part = floor( vPart + 0.5 );

// Interior of mouth / eye sockets: darker, wetter, redder.
float mouthSocket = part == 1.0 ? 1.0 : 0.0;
float eyeSocket = part == 2.0 ? 1.0 : 0.0;
// Depth behind the lips (rest pose, metres): the further in, the darker.
float mouthDepth = clamp( (0.112 - vRest.z) / 0.03, 0.0, 1.0 );
skinInterior = mouthSocket * mix( 0.35, 0.92, mouthDepth ) + eyeSocket * 0.6;

// Base tone with low-frequency mottling (melanin) and haemoglobin.
float mott = maps2.a - 0.5;
vec3 albedo = uSkinBase * ( 1.0 + mott * uMottle * 0.35 );
float red = clamp( maps.r * uRedness * ( 0.85 + mott * 0.6 ), 0.0, 1.0 );
albedo = mix( albedo, albedo * uSkinRed / max( uSkinBase, vec3( 0.05 ) ) * 0.9, red * 0.42 );
// Periorbital tone (thinner skin, venous tint), stronger with age.
albedo *= mix( vec3( 1.0 ), vec3( 0.83, 0.76, 0.8 ), maps2.b * uPeri );
// Fine cavity darkening from the pore map.
albedo *= 1.0 - skinCavity * 0.12;

// Lips (vermilion), with optional subtle lipstick.
float lips = maps.g;
vec3 lipTone = mix( uLipColor, uLipColor * vec3( 1.15, 0.8, 0.85 ), uMakeup );
albedo = mix( albedo, lipTone, lips * uLipStrength );

// Brows painted under the strand geometry (fills gaps, follicle density).
float browField = maps.b;
float brow = smoothstep( uBrowThreshold, uBrowThreshold + 0.3, browField ) * uBrowDensity;
float follicle = smoothstep( 0.35, 0.75, micro.a );
albedo = mix( albedo, uBrowColor, clamp( brow * ( 0.22 + 0.3 * follicle ), 0.0, 1.0 ) );

// Beard shadow / stubble: dense follicle dots tinted by hair colour.
float beardField = maps.a;
float beard = smoothstep( uBeardThreshold - 0.3, uBeardThreshold + 0.6, beardField ) * uBeardDensity;
float dots = smoothstep( 0.45, 0.8, texture2D( tSkinMicro, microUv * 2.7 + 0.37 ).a );
vec3 stubble = mix( uHairColor, vec3( 0.12, 0.13, 0.15 ), 0.35 );
albedo = mix( albedo, albedo * 0.82 * mix( vec3( 1.0 ), stubble * 4.0, 0.25 ), beard * 0.55 );
albedo = mix( albedo, stubble, beard * dots * 0.55 );

// Scalp hair base colour under strand hair (hides gaps between strands).
float scalpField = maps2.r;
float scalp = smoothstep( uScalpThreshold - 0.08, uScalpThreshold + 0.12, scalpField ) * uScalpCoverage;
float scalpNoise = texture2D( tSkinMicro, microUv * 0.37 ).a;
albedo = mix( albedo, uHairColor * ( 0.75 + 0.5 * scalpNoise ), clamp( scalp, 0.0, 1.0 ) * 0.92 );

// Interiors.
albedo = mix( albedo, vec3( 0.32, 0.09, 0.09 ), mouthSocket * 0.85 );
albedo *= 1.0 - mouthSocket * mouthDepth * 0.75;
albedo = mix( albedo, albedo * vec3( 0.75, 0.55, 0.55 ), eyeSocket );

diffuseColor.rgb = albedo;
skinDebugColor = uSkinDebug < 1.5 ? albedo : uSkinDebug < 2.5 ? vec3(maps.g, maps.r, maps.b) : uSkinDebug < 3.5 ? vec3(vAo) : vec3(maps.a, maps2.r, maps2.b);
float skinOil = maps2.g;
float skinLips = lips;
float skinBeard = beard;
float skinScalp = scalp;
`;

const SKIN_ROUGHNESS = /* glsl */`
float roughnessFactor = roughness;
roughnessFactor = mix( roughnessFactor, roughnessFactor * 0.72, skinOil );
roughnessFactor = mix( roughnessFactor, 0.36, skinLips * 0.8 );
roughnessFactor = mix( roughnessFactor, 0.62, max( skinBeard * 0.5, skinScalp * 0.7 ) );
roughnessFactor = mix( roughnessFactor, 0.26, max( mouthSocket, eyeSocket ) );
roughnessFactor += skinCavity * 0.1;
roughnessFactor = clamp( roughnessFactor, 0.18, 0.9 );
`;

const SKIN_NORMAL = /* glsl */`
skinSmoothNormal = normal;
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
    vec3 nMacro = macro.xyz * 2.0 - 1.0;
    // Age wrinkles from the height channel (central differences).
    vec2 texel = vec2( 1.0 / 2048.0, 1.0 / 1024.0 );
    float hL = texture2D( tSkinNormal, vUv - vec2( texel.x, 0.0 ) ).a;
    float hR = texture2D( tSkinNormal, vUv + vec2( texel.x, 0.0 ) ).a;
    float hD = texture2D( tSkinNormal, vUv - vec2( 0.0, texel.y ) ).a;
    float hU = texture2D( tSkinNormal, vUv + vec2( 0.0, texel.y ) ).a;
    vec2 wrinkleGrad = vec2( hR - hL, hU - hD ) * 5.0 * uAge;
    vec3 nMicro = micro.xyz * 2.0 - 1.0;
    float microAmt = uMicroStrength * ( 1.0 - 0.6 * skinScalp ) * ( 1.0 - skinInterior );
    vec3 combined = normalize( vec3(
        nMacro.xy + nMicro.xy * microAmt - wrinkleGrad,
        nMacro.z ) );
    normal = normalize( tbn * combined );
    // Smoothed normal for subsurface diffuse keeps the macro creases only.
    skinSmoothNormal = normalize( tbn * normalize( vec3( nMacro.xy - wrinkleGrad * 0.6, nMacro.z ) ) );
}
`;

const SKIN_AO = /* glsl */`
{
    float ambientOcclusion = mix( 1.0, vAo, 0.75 ) * ( 1.0 - skinInterior * 0.85 );
    reflectedLight.indirectDiffuse *= ambientOcclusion;
    reflectedLight.indirectSpecular *= ambientOcclusion * ambientOcclusion;
    #if defined( USE_CLEARCOAT )
        clearcoatSpecularIndirect *= ambientOcclusion * ambientOcclusion;
    #endif
    #if defined( USE_SHEEN )
        sheenSpecularIndirect *= ambientOcclusion;
    #endif
    reflectedLight.directSpecular *= mix( 1.0, vAo, 0.5 );
}
`;

export function createSkinMaterial(textures, deformUniforms) {
    const uniforms = createSkinUniforms(textures);
    const material = new THREE.MeshPhysicalMaterial({
        color: 0xffffff,
        roughness: 0.52,
        metalness: 0,
        specularIntensity: 0.55,
        specularColor: new THREE.Color(1, 1, 1),
        ior: 1.4,
        clearcoat: 0.22,
        clearcoatRoughness: 0.34,
        sheen: 0.35,
        sheenRoughness: 0.55,
        sheenColor: new THREE.Color(0.32, 0.26, 0.24),
        envMapIntensity: 0.9
    });
    patchHeadMaterial(material, deformUniforms, {
        cacheKey: 'skin',
        defines: { SEIMAS_EYES: '', USE_UV: '' },
        uniforms,
        vertexPars: SKIN_VERTEX_PARS,
        vertexPost: SKIN_VERTEX_POST,
        fragmentPars: SKIN_FRAGMENT_PARS,
        fragmentReplace: [
            ['#include <lights_physical_pars_fragment>', SKIN_DIRECT],
            ['#include <map_fragment>', SKIN_ALBEDO],
            ['#include <roughnessmap_fragment>', SKIN_ROUGHNESS],
            ['#include <normal_fragment_maps>', SKIN_NORMAL],
            ['#include <aomap_fragment>', SKIN_AO],
            ['#include <opaque_fragment>', '#include <opaque_fragment>\nif ( uSkinDebug > 0.5 ) gl_FragColor = vec4( skinDebugColor, 1.0 );']
        ]
    });
    material.userData.skinUniforms = uniforms;
    return material;
}
