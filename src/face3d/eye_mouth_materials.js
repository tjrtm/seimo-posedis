// Eyes (procedural iris/sclera with corneal refraction, wet cornea shell
// with area-light catchlights, lid occlusion, tear line, eyelashes) and
// mouth interior (teeth, gums, tongue) materials.
import * as THREE from 'three';
import { patchHeadMaterial, MOUTH_FWD_VARYING, MOUTH_FWD_VERTEX, MOUTH_CAVITY_PARS, SOFT_SHADOW_REPLACE, softenKeyShadow } from './shader_lib.js';

export function createEyeUniforms() {
    return {
        uEyeAxis: { value: [new THREE.Vector3(0.07, 0, 1).normalize(), new THREE.Vector3(-0.07, 0, 1).normalize()] },
        uIrisRadius: { value: 0.0056 },
        uPupilRadius: { value: 0.0021 },
        uIrisInner: { value: new THREE.Color(0.35, 0.22, 0.08) },
        uIrisOuter: { value: new THREE.Color(0.12, 0.2, 0.26) },
        uIrisSeed: { value: 0.3 },
        uScleraTint: { value: new THREE.Color(0.56, 0.52, 0.485) },
        uScleraRed: { value: 0.3 },
        uCorneaHeight: { value: 0.0024 },
        // Warm light returned onto the eyeball by the lids and cheek (set
        // from the key light by the renderer).
        uEyeBounce: { value: new THREE.Color(0, 0, 0) }
    };
}

const EYE_VERTEX_PARS = /* glsl */`
varying vec3 vEyeLocal;
varying vec3 vEyeView;
varying float vEyeIdx;
varying vec3 vEyeDown;
`;

// View direction expressed in the rest (un-rotated) eye frame, so the
// refraction is computed in the same space as the iris pattern.
const EYE_VERTEX_POST = /* glsl */`
{
    int eyeIdx = seimasEyeIndex();
    vEyeIdx = float(eyeIdx);
    vEyeLocal = eyeIdx == 0 ? position - uEyeCenter[0] : position - uEyeCenter[1];
    vec3 worldP = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;
    vec3 dirObj = transpose( mat3( modelMatrix ) ) * ( cameraPosition - worldP );
    dirObj = transpose( seimasRot( uHeadEuler * seimasHeadWeight( position ) ) ) * dirObj;
    vEyeView = eyeIdx == 0 ? transpose( uEyeRot[0] ) * dirObj : transpose( uEyeRot[1] ) * dirObj;
    vEyeDown = normalize( normalMatrix * ( seimasRot( uHeadEuler ) * vec3( 0.0, -1.0, 0.0 ) ) );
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
uniform float uCorneaHeight;
uniform vec3 uEyeBounce;
varying vec3 vEyeLocal;
varying vec3 vEyeView;
varying float vEyeIdx;
varying vec3 vEyeDown;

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
    float rr0 = length(perp);
    vec3 refU = normalize(cross(vec3(0.0, 1.0, 0.0), axis));
    vec3 refV = cross(axis, refU);
    float front = step(0.0, along);

    // --- corneal refraction: the visible iris point is where the refracted
    // view ray (through the dome above this fragment) meets the iris plane.
    vec3 V = normalize(vEyeView);
    float limbR = uIrisRadius * 1.02;
    float q = clamp(rr0 / limbR, 0.0, 1.0);
    float h = uCorneaHeight * (1.0 - q * q) * front;
    vec2 pr2 = vec2(dot(perp, refU), dot(perp, refV));
    vec2 dir2 = rr0 > 1e-6 ? pr2 / rr0 : vec2(0.0);
    vec3 nC = normalize(axis + (refU * dir2.x + refV * dir2.y) * (2.0 * uCorneaHeight * rr0 / (limbR * limbR)));
    vec3 T = refract(-V, nC, 1.0 / 1.376);
    float va = max(dot(V, axis), 0.15);
    float ta = max(dot(-T, axis), 0.15);
    vec3 shift = V * (h / va) + T * (h / ta);
    vec2 p2 = pr2 + vec2(dot(shift, refU), dot(shift, refV)) * step(q, 0.999);
    float rr = length(p2);
    float ang = atan(p2.y, p2.x) + 3.14159265;

    float ir = rr / uIrisRadius;                 // 0 centre .. 1 limbus
    float pr = uPupilRadius / uIrisRadius;
    eyeIrisMask = front * (1.0 - smoothstep(0.95, 1.06, ir));
    eyeLimbus = front * smoothstep(0.72, 1.0, ir) * (1.0 - smoothstep(1.0, 1.25, ir));

    // --- iris: fine radial stroma fibres, collarette, crypts, furrows, limbal ring
    float t = clamp((ir - pr) / (1.0 - pr), 0.0, 1.0);
    float seed = uIrisSeed * 37.0;
    float fib = eyeRadialNoise(ang, t * 0.6 + seed, 260.0, 2.0) * 0.4
              + eyeRadialNoise(ang, t * 1.3 + seed, 120.0, 4.0) * 0.35
              + eyeRadialNoise(ang, t * 2.5 + seed, 48.0, 8.0) * 0.25;
    float crypt = smoothstep(0.6, 0.82, eyeRadialNoise(ang, t * 1.5 + seed * 2.0, 26.0, 5.0)) * smoothstep(0.22, 0.38, t) * (1.0 - smoothstep(0.65, 0.85, t));
    float furrow = 0.5 + 0.5 * cos(t * 38.0 + eyeRadialNoise(ang, seed, 12.0, 1.0) * 4.0);
    float collarette = exp(-pow((t - 0.3 - 0.05 * eyeRadialNoise(ang, seed * 3.0, 16.0, 1.0)) / 0.06, 2.0));
    // Pupillary zone tinted by the inner colour, ciliary zone by the outer;
    // the inner pigment is partly mixed into the outer for natural blends.
    vec3 innerC = mix(uIrisInner, uIrisOuter, 0.35);
    vec3 iris = mix(innerC, uIrisOuter, smoothstep(0.12, 0.42, t));
    // Moderate fibre contrast: a crisp, high-contrast stroma reads as glass.
    iris *= 0.66 + 0.52 * fib;
    iris = mix(iris, innerC * 1.15 + 0.01, collarette * 0.18);
    // Lighter radial streaks (trabeculae) in the ciliary zone.
    iris += uIrisOuter * 0.16 * smoothstep(0.55, 0.85, fib) * smoothstep(0.35, 0.6, t);
    iris *= 1.0 - crypt * 0.5;
    iris *= 1.0 - 0.12 * furrow * smoothstep(0.55, 0.8, t);
    // Limbal ring: width and darkness vary per person (prominent in some
    // eyes, nearly absent in others).
    float limbStart = 0.7 + 0.12 * fract(uIrisSeed * 7.13);
    float limbDark = 0.1 + 0.35 * fract(uIrisSeed * 3.71);
    iris *= mix(1.0, limbDark, smoothstep(limbStart, 1.0, t));
    iris *= mix(0.5, 1.0, smoothstep(0.0, 0.1, t));             // pupil margin
    float pupil = 1.0 - smoothstep(pr - 0.03, pr + 0.015, ir);
    iris = mix(iris, vec3(0.003), pupil);

    // --- sclera: never a flat paper white. Faintly blue-white next to the
    // cornea on young eyes, creamier / yellower towards the periphery with
    // age, a pink conjunctival wash and a few fine vessels towards the
    // corners (the exposed part between the lids), soft limbal darkening.
    float ageE = clamp((uScleraRed - 0.2) / 0.5, 0.0, 1.0);
    float cosA = along / max(length(l), 1e-5);
    float periphery = smoothstep(0.88, 0.3, cosA);
    float sideways = abs(dot(normalize(perp + 1e-6), refU));
    // Across the visible part (between the lids): limbus .. eye corners.
    float outward = smoothstep(0.86, 0.55, cosA);
    float corner = outward * smoothstep(0.3, 0.9, sideways);
    vec3 sclera = uScleraTint * mix(1.0, 0.74, periphery) * (1.0 - 0.06 * outward);
    sclera *= mix(vec3(1.0), vec3(1.0, 0.95, 0.85), outward * (0.25 + 0.6 * ageE));
    sclera *= mix(vec3(1.0), vec3(1.0, 0.86, 0.84), corner * (0.35 + 0.35 * uScleraRed));
    sclera *= mix(vec3(1.0), vec3(0.975, 0.99, 1.02), (1.0 - outward) * (1.0 - ageE));
    // Low-frequency mottling (no flat fill).
    sclera *= 0.95 + 0.1 * eyeNoise(vec2(ang * 2.2, cosA * 7.0) + seed);
    // Vessels: ridges of anisotropic noise run roughly from the corners
    // towards the cornea (fine along the angle, slow along the radius),
    // wavy and branching; strongest near the corners, gone before the
    // limbus. Below ~0.25 mm per pixel they would sparkle: only their mean
    // tint stays.
    float fwE = length(fwidth(vEyeLocal));
    float vVis = 1.0 - smoothstep(0.00012, 0.0004, fwE);
    float wob = 0.35 * eyeNoise(vec2(cosA * 11.0, ang * 1.5) + seed * 1.7);
    float v1 = 1.0 - abs(2.0 * eyeRadialNoise(ang + wob * 0.2, cosA * 2.4 + seed, 34.0, 1.0) - 1.0);
    float v2 = 1.0 - abs(2.0 * eyeRadialNoise(ang - wob * 0.3, cosA * 4.0 + seed * 2.3, 86.0, 1.0) - 1.0);
    float vessel = pow(v1, 10.0) * 0.9 + pow(v2, 16.0) * 0.5;
    float vMask = smoothstep(0.15, 0.8, outward) * (0.3 + 0.7 * smoothstep(0.4, 0.95, sideways));
    float vAmt = vMask * (0.35 + 0.5 * uScleraRed);
    vec3 vesselC = vec3(0.5, 0.17, 0.15) * dot(sclera, vec3(0.3, 0.55, 0.15)) * 1.6;
    sclera = mix(sclera, vesselC, clamp(vessel * vAmt * vVis, 0.0, 0.6));
    sclera *= mix(vec3(1.0), vec3(1.0, 0.94, 0.93), vAmt * (1.0 - vVis) * 0.5);
    // Limbal transition: a soft, slightly cool darkening around the cornea.
    float limbSoft = smoothstep(1.5, 1.0, ir) * front;
    sclera *= mix(vec3(1.0), vec3(0.8, 0.8, 0.83), limbSoft * limbSoft);

    // Pigment reads darker than the raw palette once refracted and wet.
    iris *= 0.82;
    diffuseColor.rgb = mix(sclera, iris, eyeIrisMask);
    // Upper lid and lashes shade the top of the eyeball (rest frame: the lids
    // do not rotate with the gaze), so irises do not glow from under the lid.
    float upAmt = dot(perp, refV) / uIrisRadius;
    diffuseColor.rgb *= mix(1.0, 0.55, smoothstep(0.1, 1.15, upAmt));
    // Seen through the pupil opening: the dark interior of the eye.
    // Everything behind the iris disc (the eye's interior and the walls of
    // the pupil opening, seen obliquely through the pupil) is dark too; with
    // the sclera's wrapped lighting it would otherwise glow through it.
    bool behindIris = rr0 < uIrisRadius && along < 0.86 * length(l);
    if (front < 0.5 || behindIris || rr0 < uPupilRadius * 1.08) diffuseColor.rgb = vec3(0.003);
}
`;

// Eyeball direct light: the sclera is a dense scatterer, so light wraps well
// past the terminator (a Lambert sphere goes black at the lower lid and on
// the side away from the key, which reads as a black rim or an empty socket).
const EYE_DIRECT = /* glsl */`
#include <lights_physical_pars_fragment>
void RE_Direct_Eye( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial material, inout ReflectedLight reflectedLight ) {
    float nl = dot( geometryNormal, directLight.direction );
    float wrap = 0.5 * ( 1.0 - eyeIrisMask );
    float wrapped = saturate( ( nl + wrap ) / ( 1.0 + wrap ) );
    // Light scattered past the terminator comes out warmer (blood vessels).
    vec3 tint = mix( vec3( 1.0 ), vec3( 1.0, 0.8, 0.74 ), saturate( 1.0 - saturate( nl ) * 3.0 ) * wrap );
    reflectedLight.directDiffuse += wrapped * directLight.color * tint * BRDF_Lambert( material.diffuseContribution );
    reflectedLight.directSpecular += saturate( nl ) * directLight.color * BRDF_GGX( directLight.direction, geometryViewDir, geometryNormal, material );
}
#undef RE_Direct
#define RE_Direct RE_Direct_Eye
`;

// The visible eyeball sits in a pocket of lit skin: the lower lid and cheek
// below it and the lids around it return warm light (uEyeBounce, set from
// the key light), mostly onto the lower half of the eye.
const EYE_AO = /* glsl */`
{
    float down = saturate( dot( normal, normalize( vEyeDown ) ) * 0.6 + 0.5 );
    reflectedLight.indirectDiffuse += uEyeBounce * ( 0.35 + 0.65 * down ) * BRDF_Lambert( diffuseColor.rgb );
}
`;

export function createInnerEyeMaterial(deformUniforms, eyeUniforms) {
    const material = new THREE.MeshPhysicalMaterial({
        color: 0xffffff,
        roughness: 0.5,
        metalness: 0,
        specularIntensity: 0.15,
        envMapIntensity: 0.5
    });
    patchHeadMaterial(material, deformUniforms, {
        cacheKey: 'inner-eye',
        defines: { SEIMAS_EYES: '', SEIMAS_SHADOW_STATIC: '' },
        uniforms: eyeUniforms,
        vertexPars: EYE_VERTEX_PARS,
        vertexPost: EYE_VERTEX_POST,
        fragmentPars: EYE_FRAGMENT_PARS,
        fragmentReplace: [
            ['#include <map_fragment>', EYE_ALBEDO],
            ['#include <roughnessmap_fragment>', 'float roughnessFactor = mix(roughness, 0.7, eyeIrisMask);'],
            ['#include <lights_physical_pars_fragment>', EYE_DIRECT],
            ['#include <aomap_fragment>', EYE_AO],
            SOFT_SHADOW_REPLACE
        ],
        onShader: softenKeyShadow
    });
    return material;
}

// Direct light on a wet, mirror-like surface: the lobe is widened by the
// softbox's apparent size so catchlights have a visible, soft-edged shape.
const WET_DIRECT = /* glsl */`
#include <lights_physical_pars_fragment>
void RE_Direct_Wet( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial material, inout ReflectedLight reflectedLight ) {
    vec3 L = directLight.direction;
    float dotNL = saturate( dot( geometryNormal, L ) );
    float dotNV = saturate( dot( geometryNormal, geometryViewDir ) );
#ifdef WET_WINDOW
    // Catchlight shaped like the softbox it mirrors: a soft-edged rounded
    // rectangle in the angles between the mirrored view ray and the light,
    // slightly brighter towards its top, rather than a round GGX dot.
    vec3 R = reflect( - geometryViewDir, geometryNormal );
    vec3 upV = normalize( ( viewMatrix * vec4( 0.0, 1.0, 0.0, 0.0 ) ).xyz );
    vec3 ex = normalize( cross( upV, L ) );
    vec3 ey = cross( L, ex );
    vec2 wa = vec2( dot( R, ex ), dot( R, ey ) ) / vec2( 0.14, 0.17 );
    float sq = pow( pow( abs( wa.x ), 4.0 ) + pow( abs( wa.y ), 4.0 ), 0.25 );
    float win = smoothstep( 1.0, 0.4, sq ) * step( 0.0, dot( R, L ) ) * ( 0.85 + 0.15 * clamp( wa.y, -1.0, 1.0 ) );
    vec3 Fw = F_Schlick( material.specularColor, material.specularF90, dotNV );
    reflectedLight.directSpecular += directLight.color * dotNL * Fw * win * WET_WINDOW;
    return;
#endif
    vec3 H = normalize( L + geometryViewDir );
    float dotNH = saturate( dot( geometryNormal, H ) );
    float dotVH = saturate( dot( geometryViewDir, H ) );
    float a = pow2( max( material.roughness, 0.02 ) ) + WET_WIDEN;
    float a2 = a * a;
    float d = dotNH * dotNH * ( a2 - 1.0 ) + 1.0;
    float D = a2 / ( PI * d * d );
    float Vis = V_GGX_SmithCorrelated( a, dotNL, dotNV );
    vec3 F = F_Schlick( material.specularColor, material.specularF90, dotVH );
    reflectedLight.directSpecular += directLight.color * dotNL * F * min( D * Vis, WET_MAX );
}
#undef RE_Direct
#define RE_Direct RE_Direct_Wet
`;

// The outer eyeball shell is rendered as a pure specular, additive layer:
// it carries the cornea bulge, tear film reflections and the catchlights.
export function createCorneaMaterial(deformUniforms) {
    const material = new THREE.MeshPhysicalMaterial({
        color: 0x000000,
        roughness: 0.03,
        metalness: 0,
        ior: 1.376,
        specularIntensity: 1,
        envMapIntensity: 3.2,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending
    });
    return patchHeadMaterial(material, deformUniforms, {
        cacheKey: 'cornea',
        defines: { SEIMAS_EYES: '', WET_WIDEN: '0.03', WET_MAX: '60.0', WET_WINDOW: '20.0' },
        fragmentReplace: [['#include <lights_physical_pars_fragment>', WET_DIRECT]]
    });
}

export function createTearLineMaterial(deformUniforms) {
    const material = new THREE.MeshPhysicalMaterial({
        color: 0x1a0d0c,
        roughness: 0.05,
        metalness: 0,
        ior: 1.33,
        specularIntensity: 1,
        // Applies once the renderer gives it its own envMap (see head_renderer).
        envMapIntensity: 0.45,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -2
    });
    return patchHeadMaterial(material, deformUniforms, {
        cacheKey: 'tear',
        defines: { SEIMAS_EYES: '', SEIMAS_SHADOW_STATIC: '', WET_WIDEN: '0.04', WET_MAX: '18.0' },
        vertexPars: 'varying vec3 vTearRest;\n',
        vertexPost: 'vTearRest = position;\n',
        fragmentPars: 'varying vec3 vTearRest;\n',
        fragmentReplace: [
            ['#include <lights_physical_pars_fragment>', WET_DIRECT],
            // A real tear meniscus glints in short, broken segments and
            // fades at grazing view (the far eye in a 3/4 view), where a
            // continuous Fresnel-bright crescent read as a white line.
            ['#include <opaque_fragment>', /* glsl */`
            {
                float tx = vTearRest.x * 1400.0 + vTearRest.y * 500.0;
                float ti = floor(tx);
                float tf = tx - ti;
                float ta = fract(sin(ti * 12.9898) * 43758.5453);
                float tb = fract(sin((ti + 1.0) * 12.9898) * 43758.5453);
                float seg = mix(ta, tb, tf * tf * (3.0 - 2.0 * tf));
                float broken = mix(0.2, 1.0, smoothstep(0.35, 0.7, seg));
                float nv = saturate(dot(normal, normalize(vViewPosition)));
                outgoingLight *= broken * mix(0.25, 1.0, smoothstep(0.15, 0.6, nv));
            }
            #include <opaque_fragment>
            `],
            SOFT_SHADOW_REPLACE
        ],
        onShader: softenKeyShadow
    });
}

// Soft shadowing of the eyeball by the lids (UE digital-human style shell):
// a broad soft shadow under the upper lid and lashes; only a trace at the
// lower lid and in the corners, where the eyeball meets a lit, wet lid
// margin (a dark rim there reads as eyeliner or an empty socket).
export function createEyeOcclusionMaterial(deformUniforms) {
    const material = new THREE.MeshBasicMaterial({
        color: 0x1c0d09,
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
                float upper = smoothstep(0.38, 1.0, lv);
                upper = upper * upper * (3.0 - 2.0 * upper);
                float lower = smoothstep(0.32, 0.0, lv);
                float corners = smoothstep(0.28, 0.0, lu) + smoothstep(0.72, 1.0, lu);
                diffuseColor.a = clamp(upper * 0.68 + lower * 0.06 + corners * 0.12, 0.0, 0.85);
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

// Mouth interior lighting. Light reaches the cavity only through the lip
// opening: mouthView is the view factor of that opening from the fragment
// (shader_lib mouthCavityView), so the inner cheeks, tongue and teeth fall
// off with depth and with a closing jaw. Direct light only gets in from in
// front of the face (rim and back lights would otherwise light the teeth
// and tongue from inside the skull) and only where the opening is in view;
// the ambient is the room seen through the opening plus warm multi-bounce
// light from the red, wet walls (never zero, so the throat reads as a deep
// red-brown rather than a black hole).
const MOUTH_DIRECT = /* glsl */`
#include <lights_physical_pars_fragment>
void RE_Direct_Mouth( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial material, inout ReflectedLight reflectedLight ) {
    IncidentLight l = directLight;
    l.color *= smoothstep( 0.0, 0.55, dot( l.direction, normalize( vMouthFwd ) ) ) * mouthDirectVis;
    RE_Direct_Physical( l, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
}
#undef RE_Direct
#define RE_Direct RE_Direct_Mouth
`;

const MOUTH_PARS = MOUTH_FWD_VARYING + MOUTH_CAVITY_PARS + /* glsl */`
uniform float uMouthOpen;
varying vec3 vRest;
float mouthView;
float mouthDirectVis;
void mouthSetView() {
    mouthView = mouthCavityView( vRest, uMouthOpen );
    mouthDirectVis = smoothstep( 0.02, 0.3, mouthView );
}
`;

const MOUTH_AO = /* glsl */`
{
    // Unoccluded room irradiance (IBL + ambient), as seen from the opening.
    float envIrr = dot( iblIrradiance + irradiance, vec3( 0.3, 0.55, 0.15 ) );
    reflectedLight.indirectDiffuse = ( envIrr * mouthCavityAmbient( mouthView, uMouthOpen )
        + mouthCavityBounce( mouthView, uMouthOpen ) ) * BRDF_Lambert( diffuseColor.rgb );
    // Wet highlights: the room only mirrors where the opening is in view.
    float vis = mouthView;
    reflectedLight.indirectSpecular = vec3( dot( reflectedLight.indirectSpecular, vec3( 0.3, 0.55, 0.15 ) ) ) * vec3( 1.0, 0.88, 0.76 ) * vis * 0.6;
    reflectedLight.directSpecular *= vec3( 1.0, 0.95, 0.88 );
    #ifdef USE_CLEARCOAT
        clearcoatSpecularIndirect = vec3( dot( clearcoatSpecularIndirect, vec3( 0.3, 0.55, 0.15 ) ) ) * vec3( 1.0, 0.88, 0.76 ) * vis * 0.6;
    #endif
}
`;

// Teeth: off-white with per-tooth tone variation, translucent incisal edges,
// a darker cervical (gum-line) band, duller molars and a wet (saliva)
// specular sheen; the falloff towards the back of the mouth is lighting.
export function createTeethMaterial(deformUniforms, mouthUniforms) {
    const material = new THREE.MeshPhysicalMaterial({
        color: 0xffffff,
        roughness: 0.2,
        metalness: 0,
        specularIntensity: 0.8,
        clearcoat: 0.35,
        clearcoatRoughness: 0.12,
        envMapIntensity: 0.5
    });
    return patchHeadMaterial(material, deformUniforms, {
        cacheKey: 'teeth',
        defines: { SEIMAS_EYES: '', SEIMAS_SHADOW_STATIC: '' },
        uniforms: mouthUniforms,
        vertexPars: 'varying vec3 vRest;\n' + MOUTH_FWD_VARYING,
        vertexPost: 'vRest = position;\n' + MOUTH_FWD_VERTEX,
        fragmentPars: MOUTH_PARS + /* glsl */`
            uniform vec3 uTeethColor;
            float teethHash(float n) { return fract(sin(n * 91.7) * 43758.5453); }
        `,
        fragmentReplace: [
            ['#include <map_fragment>', /* glsl */`
            {
                // Depth falloff is lighting (mouthView): the back teeth see
                // little of the opening and stay in the cheeks' shade.
                mouthSetView();
                // Per-tooth tone; tooth boundaries fall on the midline.
                float ang = atan(vRest.x, vRest.z - 0.075);
                float toothF = ang / 0.13;
                float toothId = floor(toothF) + (vRest.y < -0.0335 ? 40.0 : 0.0);
                float tone = 0.9 + 0.12 * teethHash(toothId + 3.0);
                // Slight per-tooth hue: some teeth yellower, some greyer.
                vec3 hue = mix(vec3(1.0, 0.975, 0.92), vec3(0.97, 0.97, 0.965), teethHash(toothId + 17.0));
                // Soft interdental shading: a smooth dip at the contacts, no
                // dark lines (the gaps themselves are geometry and lighting).
                float bnd = abs(fract(toothF) - 0.5) * 2.0;           // 1 at a contact
                float gap = 1.0 - 0.14 * bnd * bnd * bnd;
                // Upper/lower arch: distance from the occlusal plane (incisal edge).
                float occl = abs(vRest.y + 0.0335);
                float edge = smoothstep(0.0028, 0.0, occl);              // translucent tips
                float cervical = smoothstep(0.0065, 0.0095, occl);       // towards the gums
                vec3 c = uTeethColor * tone * hue * gap * 0.97 * vec3(1.0, 0.95, 0.92);
                // Incisal translucency: the enamel edge lets the dark mouth
                // through, slightly blue-grey, with a thin brighter rim.
                c = mix(c, c * vec3(0.8, 0.84, 0.9), edge * 0.45);
                c *= 1.0 + 0.06 * smoothstep(0.0006, 0.0, occl);
                c = mix(c, c * vec3(0.97, 0.9, 0.78), cervical * 0.45);
                // Molars: same enamel, only a little duller and darker (the
                // depth falloff is the cavity lighting).
                float molar = smoothstep(0.3, 0.7, abs(ang));
                c = mix(c, vec3(dot(c, vec3(0.3, 0.55, 0.15))) * vec3(1.0, 0.97, 0.94), molar * 0.2) * mix(1.0, 0.8, molar);
                // The cheeks shade the back teeth from the key light.
                mouthDirectVis *= 1.0 - 0.6 * molar;
                diffuseColor.rgb = c;
            }
            `],
            ['#include <lights_physical_pars_fragment>', MOUTH_DIRECT],
            ['#include <aomap_fragment>', MOUTH_AO],
            SOFT_SHADOW_REPLACE
        ],
        onShader: softenKeyShadow
    });
}

// Gums and tongue: moist mucosa (low roughness, saliva sheen), the tongue
// with a papillae-roughened dorsum; darker pharynx mucosa at the back.
export function createMouthMaterial(deformUniforms, mouthUniforms) {
    const material = new THREE.MeshPhysicalMaterial({
        color: 0xffffff,
        roughness: 0.3,
        metalness: 0,
        specularIntensity: 0.7,
        envMapIntensity: 0.5
    });
    return patchHeadMaterial(material, deformUniforms, {
        cacheKey: 'mouth',
        defines: { SEIMAS_EYES: '', SEIMAS_SHADOW_STATIC: '' },
        uniforms: mouthUniforms,
        vertexPars: 'varying vec3 vRest;\nvarying float vPartM;\n' + MOUTH_FWD_VARYING,
        vertexPost: 'vRest = position;\nvPartM = aPart;\n' + MOUTH_FWD_VERTEX,
        fragmentPars: MOUTH_PARS + /* glsl */`
            varying float vPartM;
            float mouthTongue;
            float mouthPap = 0.0;
            float mouthHash(vec3 p) { return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }
            float mouthNoise(vec3 p) {
                vec3 i = floor(p), f = fract(p);
                f = f * f * (3.0 - 2.0 * f);
                return mix(mix(mix(mouthHash(i), mouthHash(i + vec3(1, 0, 0)), f.x), mix(mouthHash(i + vec3(0, 1, 0)), mouthHash(i + vec3(1, 1, 0)), f.x), f.y),
                           mix(mix(mouthHash(i + vec3(0, 0, 1)), mouthHash(i + vec3(1, 0, 1)), f.x), mix(mouthHash(i + vec3(0, 1, 1)), mouthHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
            }
        `,
        fragmentReplace: [
            ['#include <map_fragment>', /* glsl */`
            {
                mouthSetView();
                // Pharynx and soft palate: darker, more purple-red mucosa.
                float depth = clamp((0.09 - vRest.z) / 0.06, 0.0, 1.0);
                mouthTongue = floor(vPartM + 0.5) == 4.0 ? 1.0 : 0.0;
                // Fine, smooth papillae (no blocky cells), faded once they
                // fall below a pixel.
                float fwM = length(fwidth(vRest)) * 2600.0;
                float papVis = 1.0 - smoothstep(0.5, 1.5, fwM);
                float pap = (mouthNoise(vRest * 2600.0) - 0.5) * papVis;
                float pap2 = (mouthNoise(vRest * 900.0 + 7.1) - 0.5);
                vec3 gums = vec3(0.54, 0.22, 0.22) * (0.95 + 0.08 * pap2);
                // Tongue: moist pink muscle, pinker at the tip and edges,
                // darker and duskier towards the throat, a soft median groove
                // and only a faint, even coat on the back of the dorsum.
                float tip = smoothstep(0.08, 0.105, vRest.z);
                float side = smoothstep(0.008, 0.02, abs(vRest.x));
                float groove = exp(-pow(vRest.x / 0.0022, 2.0)) * (1.0 - tip);
                vec3 tongue = mix(vec3(0.6, 0.27, 0.27), vec3(0.68, 0.33, 0.32), max(tip, side * 0.6));
                tongue *= 1.0 + 0.24 * pap + 0.08 * pap2;
                float coat = (1.0 - tip) * (1.0 - side) * smoothstep(0.1, 0.6, depth) * (0.8 + 0.4 * pap2);
                tongue = mix(tongue, vec3(0.56, 0.4, 0.38), coat * 0.12);
                tongue *= 1.0 - 0.2 * groove;
                tongue = mix(tongue, tongue * vec3(0.78, 0.72, 0.78), smoothstep(0.2, 0.8, depth));
                vec3 base = mix(gums, tongue, mouthTongue);
                base = mix(base, mix(base, vec3(dot(base, vec3(0.3, 0.55, 0.15))), 0.3) * 0.82, depth * (1.0 - mouthTongue));
                mouthPap = pap;
                diffuseColor.rgb = base;
            }
            `],
            ['#include <roughnessmap_fragment>', 'float roughnessFactor = mix(roughness, 0.36 + 0.12 * mouthPap, mouthTongue);'],
            ['#include <lights_physical_pars_fragment>', MOUTH_DIRECT],
            ['#include <aomap_fragment>', MOUTH_AO],
            SOFT_SHADOW_REPLACE
        ],
        onShader: softenKeyShadow
    });
}
