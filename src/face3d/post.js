// Compact broadcast-camera post pipeline:
//   scene -> MSAA HDR target (with depth)
//   bright-pass + separable blur at quarter resolution (bloom / halation)
//   short-range SSAO at half resolution + depth-aware blur (contact shadows)
//   final: depth-of-field disc blur (with an in-focus band covering face and
//          shoulders), camera detail enhancement, bloom, white balance,
//          neutral filmic tone mapping (hue-preserving, keeps skin from going
//          orange) with a gentle broadcast contrast curve, sRGB encode,
//          vignette, film grain, faint chromatic aberration, cut fade.
import * as THREE from 'three';

const FULLSCREEN_VS = /* glsl */`
varying vec2 vUv;
void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const BRIGHT_FS = /* glsl */`
uniform sampler2D tColor;
uniform vec2 uTexel;
uniform float uThreshold;
varying vec2 vUv;
void main() {
    vec3 c = vec3(0.0);
    c += texture2D(tColor, vUv + uTexel * vec2(-1.0, -1.0)).rgb;
    c += texture2D(tColor, vUv + uTexel * vec2(1.0, -1.0)).rgb;
    c += texture2D(tColor, vUv + uTexel * vec2(-1.0, 1.0)).rgb;
    c += texture2D(tColor, vUv + uTexel * vec2(1.0, 1.0)).rgb;
    c *= 0.25;
    float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
    gl_FragColor = vec4(c * smoothstep(uThreshold, uThreshold * 2.5, l), 1.0);
}
`;

const BLUR_FS = /* glsl */`
uniform sampler2D tColor;
uniform vec2 uDir;
varying vec2 vUv;
void main() {
    vec3 c = texture2D(tColor, vUv).rgb * 0.227027;
    c += texture2D(tColor, vUv + uDir * 1.3846153846).rgb * 0.3162162162;
    c += texture2D(tColor, vUv - uDir * 1.3846153846).rgb * 0.3162162162;
    c += texture2D(tColor, vUv + uDir * 3.2307692308).rgb * 0.0702702703;
    c += texture2D(tColor, vUv - uDir * 3.2307692308).rgb * 0.0702702703;
    gl_FragColor = vec4(c, 1.0);
}
`;


// Screen-space ambient occlusion (half resolution, depth only): short-range
// contact occlusion where geometry meets (collar/neck, hair/skin, ears, chin
// over the neck) that the shadow map and baked AO miss.
const SSAO_FS = /* glsl */`
uniform sampler2D tDepth;
uniform vec2 uTexel;
uniform float uNear;
uniform float uFar;
uniform vec2 uProj;          // projectionMatrix[0][0], [1][1]
uniform float uRadius;
varying vec2 vUv;
float viewZ(vec2 uv) {
    float d = texture2D(tDepth, uv).x * 2.0 - 1.0;
    return (2.0 * uNear * uFar) / (uFar + uNear - d * (uFar - uNear));
}
vec3 viewPos(vec2 uv) {
    float z = viewZ(uv);
    return vec3((uv * 2.0 - 1.0) * z / uProj, -z);
}
void main() {
    float zc = viewZ(vUv);
    if (zc > uFar * 0.6) { gl_FragColor = vec4(1.0); return; }
    vec3 P = viewPos(vUv);
    vec3 px = viewPos(vUv + vec2(uTexel.x, 0.0)) - P;
    vec3 nx = P - viewPos(vUv - vec2(uTexel.x, 0.0));
    vec3 py = viewPos(vUv + vec2(0.0, uTexel.y)) - P;
    vec3 ny = P - viewPos(vUv - vec2(0.0, uTexel.y));
    vec3 dx = abs(px.z) < abs(nx.z) ? px : nx;
    vec3 dy = abs(py.z) < abs(ny.z) ? py : ny;
    vec3 N = normalize(cross(dx, dy));
    float rs = uRadius * uProj.y / zc * 0.5;            // radius in uv
    float rot = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) * 6.2831853;
    float occ = 0.0;
    for (int i = 0; i < 12; i++) {
        float fi = float(i) + 0.5;
        float r = sqrt(fi / 12.0) * rs;
        float a = fi * 2.39996323 + rot;
        vec3 S = viewPos(vUv + vec2(cos(a), sin(a)) * r);
        vec3 v = S - P;
        float d2 = dot(v, v);
        float fall = max(0.0, 1.0 - d2 / (uRadius * uRadius * 4.0));
        occ += max(0.0, dot(N, v) / sqrt(d2 + 1e-8) - 0.15) * fall;
    }
    float ao = clamp(1.0 - occ / 12.0 * 2.6, 0.0, 1.0);
    gl_FragColor = vec4(vec3(ao), 1.0);
}
`;

// Depth-aware separable blur for the AO buffer.
const AO_BLUR_FS = /* glsl */`
uniform sampler2D tAo;
uniform sampler2D tDepth;
uniform vec2 uDir;
uniform float uNear;
uniform float uFar;
varying vec2 vUv;
float viewZ(vec2 uv) {
    float d = texture2D(tDepth, uv).x * 2.0 - 1.0;
    return (2.0 * uNear * uFar) / (uFar + uNear - d * (uFar - uNear));
}
void main() {
    float zc = viewZ(vUv);
    float sum = 0.0;
    float wsum = 0.0;
    for (int i = -3; i <= 3; i++) {
        vec2 uv = vUv + uDir * float(i);
        float w = exp(-float(i * i) / 8.0) * exp(-abs(viewZ(uv) - zc) * 60.0);
        sum += texture2D(tAo, uv).r * w;
        wsum += w;
    }
    gl_FragColor = vec4(vec3(sum / max(wsum, 1e-4)), 1.0);
}
`;

const FINAL_FS = /* glsl */`
#include <common>
uniform sampler2D tColor;
uniform sampler2D tDepth;
uniform sampler2D tBloom;
uniform sampler2D tAo;
uniform float uAoStrength;
uniform vec2 uResolution;
uniform float uNear;
uniform float uFar;
uniform float uFocus;
uniform float uAperture;
uniform float uMaxCoc;
uniform float uExposure;
uniform float uBloom;
uniform float uGrain;
uniform float uVignette;
uniform float uFade;
uniform float uTime;
uniform float uAberration;
uniform float uFocusBand;
uniform float uSharpen;
uniform vec3 uWhiteBalance;
uniform float uContrast;
varying vec2 vUv;

float linearDepth(vec2 uv) {
    float d = texture2D(tDepth, uv).x;
    float z = d * 2.0 - 1.0;
    return (2.0 * uNear * uFar) / (uFar + uNear - z * (uFar - uNear));
}

float coc(float depth) {
    // Everything within +-uFocusBand metres of the focus plane stays sharp.
    float c = max(abs(depth - uFocus) - uFocusBand, 0.0) / depth * uAperture;
    return clamp(c, 0.0, uMaxCoc);
}

// Khronos PBR Neutral tone mapper: linear below ~0.76, hue-preserving
// highlight compression.
vec3 neutralTonemap(vec3 color) {
    const float startCompression = 0.8 - 0.04;
    const float desaturation = 0.15;
    float x = min(color.r, min(color.g, color.b));
    float offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
    color -= offset;
    float peak = max(color.r, max(color.g, color.b));
    if (peak < startCompression) return color;
    const float d = 1.0 - startCompression;
    float newPeak = 1.0 - d * d / (peak + d - startCompression);
    color *= newPeak / peak;
    float g = 1.0 - 1.0 / (desaturation * (peak - newPeak) + 1.0);
    return mix(color, vec3(newPeak), g);
}

vec3 toSRGB(vec3 c) {
    return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

void main() {
    vec2 texel = 1.0 / uResolution;
    float centreDepth = linearDepth(vUv);
    float centreCoc = coc(centreDepth);
    vec3 color = texture2D(tColor, vUv).rgb;
    // Lateral chromatic aberration towards the frame edges (before the
    // sharpening, whose luma delta then lands on all three channels alike).
    vec2 fromCentre = vUv - 0.5;
    float edge = dot(fromCentre, fromCentre);
    if (uAberration > 0.0) {
        vec2 shift = fromCentre * edge * uAberration * 0.012;
        color.r = mix(color.r, texture2D(tColor, vUv - shift).r, 0.85);
        color.b = mix(color.b, texture2D(tColor, vUv + shift).b, 0.85);
    }
    if (centreCoc < 0.6 && uSharpen > 0.0) {
        // Camera detail enhancement (luma unsharp mask) on in-focus areas.
        vec3 n = texture2D(tColor, vUv + vec2(texel.x, 0.0)).rgb + texture2D(tColor, vUv - vec2(texel.x, 0.0)).rgb
            + texture2D(tColor, vUv + vec2(0.0, texel.y)).rgb + texture2D(tColor, vUv - vec2(0.0, texel.y)).rgb;
        vec3 hp = color - n * 0.25;
        float l = dot(hp, vec3(0.2126, 0.7152, 0.0722));
        float lc = dot(color, vec3(0.2126, 0.7152, 0.0722));
        color += clamp(l, -0.08, 0.08) * uSharpen * (1.0 - centreCoc / 0.6) * lc / max(lc, 0.05);
    }
    if (centreCoc > 0.6) {
        // Golden-angle disc gather, weighted to avoid sharp foreground bleeding.
        vec3 acc = color;
        float wsum = 1.0;
        for (int i = 1; i < 20; i++) {
            float fi = float(i);
            float r = sqrt(fi / 20.0) * centreCoc;
            float a = fi * 2.39996323;
            vec2 off = vec2(cos(a), sin(a)) * r * texel;
            float sd = linearDepth(vUv + off);
            float sc = coc(sd);
            float w = smoothstep(0.0, 1.0, sc / max(r, 0.001) + 0.2);
            acc += texture2D(tColor, vUv + off).rgb * w;
            wsum += w;
        }
        color = acc / wsum;
    }
    // Contact occlusion (only on in-focus foreground; the plate is far away).
    color *= mix(1.0, texture2D(tAo, vUv).r, uAoStrength * (1.0 - smoothstep(0.6, 2.0, centreCoc)));
    color += texture2D(tBloom, vUv).rgb * uBloom;
    color *= uExposure * uWhiteBalance;
    color = neutralTonemap(max(color, vec3(0.0)));
    // Vignette (optical falloff).
    float vig = 1.0 - uVignette * smoothstep(0.12, 0.62, edge * 1.6);
    color *= vig;
    color = toSRGB(clamp(color, 0.0, 1.0));
    // Gentle S-curve (broadcast contrast) around mid grey.
    color = mix(color, color * color * (3.0 - 2.0 * color), uContrast);
    // Film grain (luma-weighted, temporally varying).
    float g = fract(sin(dot(gl_FragCoord.xy + fract(uTime * 7.31) * 97.0, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
    float lum = dot(color, vec3(0.299, 0.587, 0.114));
    color += g * uGrain * (0.6 + 0.4 * (1.0 - lum));
    color *= uFade;
    gl_FragColor = vec4(color, 1.0);
}
`;

export class BroadcastPost {
    constructor(renderer) {
        this.renderer = renderer;
        this.samples = Math.min(4, renderer.capabilities.maxSamples || 0);
        this.sceneTarget = new THREE.WebGLRenderTarget(2, 2, {
            type: THREE.HalfFloatType,
            samples: this.samples,
            depthBuffer: true
        });
        this.sceneTarget.depthTexture = new THREE.DepthTexture(2, 2, THREE.UnsignedIntType);
        this.bloomA = new THREE.WebGLRenderTarget(2, 2, { type: THREE.HalfFloatType, depthBuffer: false });
        this.bloomB = new THREE.WebGLRenderTarget(2, 2, { type: THREE.HalfFloatType, depthBuffer: false });
        this.aoA = new THREE.WebGLRenderTarget(2, 2, { depthBuffer: false });
        this.aoB = new THREE.WebGLRenderTarget(2, 2, { depthBuffer: false });

        this.quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
        this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
        this.quad.frustumCulled = false;
        this.quadScene = new THREE.Scene();
        this.quadScene.add(this.quad);

        this.brightMaterial = new THREE.ShaderMaterial({
            uniforms: { tColor: { value: null }, uTexel: { value: new THREE.Vector2() }, uThreshold: { value: 1.1 } },
            vertexShader: FULLSCREEN_VS,
            fragmentShader: BRIGHT_FS,
            depthTest: false,
            depthWrite: false
        });
        this.ssaoMaterial = new THREE.ShaderMaterial({
            uniforms: {
                tDepth: { value: this.sceneTarget.depthTexture },
                uTexel: { value: new THREE.Vector2() },
                uNear: { value: 0.1 },
                uFar: { value: 10 },
                uProj: { value: new THREE.Vector2(1, 1) },
                uRadius: { value: 0.022 }
            },
            vertexShader: FULLSCREEN_VS,
            fragmentShader: SSAO_FS,
            depthTest: false,
            depthWrite: false
        });
        this.aoBlurMaterial = new THREE.ShaderMaterial({
            uniforms: {
                tAo: { value: null },
                tDepth: { value: this.sceneTarget.depthTexture },
                uDir: { value: new THREE.Vector2() },
                uNear: { value: 0.1 },
                uFar: { value: 10 }
            },
            vertexShader: FULLSCREEN_VS,
            fragmentShader: AO_BLUR_FS,
            depthTest: false,
            depthWrite: false
        });
        this.blurMaterial = new THREE.ShaderMaterial({
            uniforms: { tColor: { value: null }, uDir: { value: new THREE.Vector2() } },
            vertexShader: FULLSCREEN_VS,
            fragmentShader: BLUR_FS,
            depthTest: false,
            depthWrite: false
        });
        this.finalMaterial = new THREE.ShaderMaterial({
            uniforms: {
                tColor: { value: this.sceneTarget.texture },
                tDepth: { value: this.sceneTarget.depthTexture },
                tBloom: { value: this.bloomA.texture },
                tAo: { value: this.aoA.texture },
                uAoStrength: { value: 0.52 },
                uResolution: { value: new THREE.Vector2(2, 2) },
                uNear: { value: 0.1 },
                uFar: { value: 10 },
                uFocus: { value: 2 },
                uAperture: { value: 9 },
                uMaxCoc: { value: 7 },
                uExposure: { value: 1.0 },
                uBloom: { value: 0.08 },
                uGrain: { value: 0.016 },
                uVignette: { value: 0.28 },
                uFade: { value: 1 },
                uTime: { value: 0 },
                uAberration: { value: 0.35 },
                uFocusBand: { value: 0.18 },
                uSharpen: { value: 0.6 },
                uWhiteBalance: { value: new THREE.Vector3(0.985, 1.0, 1.02) },
                uContrast: { value: 0.26 }
            },
            vertexShader: FULLSCREEN_VS,
            fragmentShader: FINAL_FS,
            depthTest: false,
            depthWrite: false
        });
    }

    setSize(width, height) {
        this.sceneTarget.setSize(width, height);
        const bw = Math.max(1, Math.round(width / 4));
        const bh = Math.max(1, Math.round(height / 4));
        this.bloomA.setSize(bw, bh);
        this.bloomB.setSize(bw, bh);
        const aw = Math.max(1, Math.round(width / 2));
        const ah = Math.max(1, Math.round(height / 2));
        this.aoA.setSize(aw, ah);
        this.aoB.setSize(aw, ah);
        this.aoSize = new THREE.Vector2(aw, ah);
        this.finalMaterial.uniforms.uResolution.value.set(width, height);
        this.bloomSize = new THREE.Vector2(bw, bh);
        this.fullSize = new THREE.Vector2(width, height);
    }

    _pass(material, target) {
        this.quad.material = material;
        this.renderer.setRenderTarget(target);
        this.renderer.render(this.quadScene, this.quadCamera);
    }

    render(scene, camera, params) {
        const r = this.renderer;
        r.setRenderTarget(this.sceneTarget);
        r.clear();
        r.render(scene, camera);

        // Bloom chain at quarter resolution.
        this.brightMaterial.uniforms.tColor.value = this.sceneTarget.texture;
        this.brightMaterial.uniforms.uTexel.value.set(1 / this.fullSize.x, 1 / this.fullSize.y);
        this._pass(this.brightMaterial, this.bloomA);
        for (let i = 0; i < 2; i++) {
            const spread = 1 + i * 1.5;
            this.blurMaterial.uniforms.tColor.value = this.bloomA.texture;
            this.blurMaterial.uniforms.uDir.value.set(spread / this.bloomSize.x, 0);
            this._pass(this.blurMaterial, this.bloomB);
            this.blurMaterial.uniforms.tColor.value = this.bloomB.texture;
            this.blurMaterial.uniforms.uDir.value.set(0, spread / this.bloomSize.y);
            this._pass(this.blurMaterial, this.bloomA);
        }

        // Contact AO at half resolution + depth-aware blur.
        const so = this.ssaoMaterial.uniforms;
        so.uNear.value = camera.near;
        so.uFar.value = camera.far;
        so.uTexel.value.set(1 / this.aoSize.x, 1 / this.aoSize.y);
        so.uProj.value.set(camera.projectionMatrix.elements[0], camera.projectionMatrix.elements[5]);
        this._pass(this.ssaoMaterial, this.aoA);
        const bu = this.aoBlurMaterial.uniforms;
        bu.uNear.value = camera.near;
        bu.uFar.value = camera.far;
        bu.tAo.value = this.aoA.texture;
        bu.uDir.value.set(1 / this.aoSize.x, 0);
        this._pass(this.aoBlurMaterial, this.aoB);
        bu.tAo.value = this.aoB.texture;
        bu.uDir.value.set(0, 1 / this.aoSize.y);
        this._pass(this.aoBlurMaterial, this.aoA);

        const u = this.finalMaterial.uniforms;
        u.uNear.value = camera.near;
        u.uFar.value = camera.far;
        u.uFocus.value = params.focus;
        u.uFade.value = params.fade;
        u.uTime.value = params.time;
        u.uExposure.value = params.exposure;
        // Aperture in "pixels of CoC per unit relative defocus".
        u.uAperture.value = params.aperture * (this.fullSize.y / 720);
        u.uMaxCoc.value = 8 * (this.fullSize.y / 720);
        this._pass(this.finalMaterial, null);
    }

    dispose() {
        this.sceneTarget.depthTexture.dispose();
        this.sceneTarget.dispose();
        this.bloomA.dispose();
        this.bloomB.dispose();
        this.aoA.dispose();
        this.aoB.dispose();
        this.ssaoMaterial.dispose();
        this.aoBlurMaterial.dispose();
        this.quad.geometry.dispose();
        this.brightMaterial.dispose();
        this.blurMaterial.dispose();
        this.finalMaterial.dispose();
    }
}
