// Compact broadcast-camera post pipeline:
//   scene -> MSAA HDR target (with depth)
//   bright-pass + separable blur at quarter resolution (bloom / halation)
//   final: depth-of-field disc blur, bloom, ACES filmic tone mapping,
//          sRGB encode, vignette, film grain, subtle chromatic aberration,
//          cut-to-speaker fade.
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

const FINAL_FS = /* glsl */`
#include <common>
uniform sampler2D tColor;
uniform sampler2D tDepth;
uniform sampler2D tBloom;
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
varying vec2 vUv;

float linearDepth(vec2 uv) {
    float d = texture2D(tDepth, uv).x;
    float z = d * 2.0 - 1.0;
    return (2.0 * uNear * uFar) / (uFar + uNear - z * (uFar - uNear));
}

float coc(float depth) {
    float c = abs(depth - uFocus) / depth * uAperture;
    return clamp(c, 0.0, uMaxCoc);
}

vec3 aces(vec3 color) {
    // ACES fitted (Stephen Hill), same curve family as three's ACESFilmic.
    const mat3 inM = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777);
    const mat3 outM = mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602);
    color = inM * color;
    vec3 a = color * (color + 0.0245786) - 0.000090537;
    vec3 b = color * (0.983729 * color + 0.4329510) + 0.238081;
    color = a / b;
    return clamp(outM * color, 0.0, 1.0);
}

vec3 toSRGB(vec3 c) {
    return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

void main() {
    vec2 texel = 1.0 / uResolution;
    float centreDepth = linearDepth(vUv);
    float centreCoc = coc(centreDepth);
    vec3 color = texture2D(tColor, vUv).rgb;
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
    // Lateral chromatic aberration towards the frame edges.
    vec2 fromCentre = vUv - 0.5;
    float edge = dot(fromCentre, fromCentre);
    if (uAberration > 0.0) {
        vec2 shift = fromCentre * edge * uAberration * 0.012;
        color.r = mix(color.r, texture2D(tColor, vUv - shift).r, 0.85);
        color.b = mix(color.b, texture2D(tColor, vUv + shift).b, 0.85);
    }
    color += texture2D(tBloom, vUv).rgb * uBloom;
    color *= uExposure;
    color = aces(color);
    // Vignette (optical falloff).
    float vig = 1.0 - uVignette * smoothstep(0.12, 0.62, edge * 1.6);
    color *= vig;
    color = toSRGB(color);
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
                uResolution: { value: new THREE.Vector2(2, 2) },
                uNear: { value: 0.1 },
                uFar: { value: 10 },
                uFocus: { value: 2 },
                uAperture: { value: 9 },
                uMaxCoc: { value: 7 },
                uExposure: { value: 1.0 },
                uBloom: { value: 0.12 },
                uGrain: { value: 0.022 },
                uVignette: { value: 0.32 },
                uFade: { value: 1 },
                uTime: { value: 0 },
                uAberration: { value: 1 }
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
        this.quad.geometry.dispose();
        this.brightMaterial.dispose();
        this.blurMaterial.dispose();
        this.finalMaterial.dispose();
    }
}
