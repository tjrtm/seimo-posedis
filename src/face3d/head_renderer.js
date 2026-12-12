// Real-time 3D talking head for the Seimas session simulator.
//
// Rendering: three.js WebGL2, PBR skin with subsurface approximation, wet
// eyes with cornea shell, strand hair, procedural clothing, three-point
// studio light + PMREM environment, soft shadows, MSAA HDR target and a
// broadcast post chain (DOF, bloom, ACES, grain, vignette).
// Animation: consumes frames from window.SeimasFaceAnimationEngine (ARKit-52
// blendshapes + head pose + gaze); an internal idle driver is used only when
// that engine is missing.
import * as THREE from 'three';
import { loadHeadAsset, ARKIT_NAMES, assetTargetsForArkit } from './head_asset.js';
import { createDeformUniforms, createHeadDepthMaterial } from './shader_lib.js';
import { createSkinMaterial } from './skin_material.js';
import {
    createEyeUniforms, createInnerEyeMaterial, createCorneaMaterial, createTearLineMaterial,
    createEyeOcclusionMaterial, createLashMaterial, createTeethMaterial, createMouthMaterial
} from './eye_mouth_materials.js';
import { derivePersona } from './persona.js';
import { sculptIdentity } from './sculpt.js';
import { createHairUniforms, createHairMaterial, buildHeadContext, buildScalpHair, buildBrows, buildFacialHair, createFaceGuard } from './hair.js';
import { buildWardrobe, buildGlasses, buildEarrings, measureNeck } from './wardrobe.js';
import { createStudioEnvironment, createStudioLights, createBackdrop, fitBackdrop } from './studio.js';
import { BroadcastPost } from './post.js';
import { IdleFaceDriver } from './idle_driver.js';

const ASSET_BASE = (import.meta.env?.BASE_URL || '/') + 'legacy/face_assets/';
const MAX_DPR = 1.5;
const MIN_SCALE = 0.55;

function loadTexture(loader, url, { srgb = false, repeat = false } = {}) {
    return new Promise((resolve, reject) => {
        loader.load(url, tex => {
            tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
            tex.anisotropy = 8;
            if (repeat) tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
            resolve(tex);
        }, undefined, () => reject(new Error('Texture failed: ' + url)));
    });
}

export function webglAvailable() {
    try {
        const canvas = document.createElement('canvas');
        return Boolean(canvas.getContext('webgl2'));
    } catch (error) {
        return false;
    }
}

export class HeadRenderer {
    constructor(container, options = {}) {
        this.container = container;
        this.language = options.language === 'en' ? 'en' : 'lt';
        this.quality = options.quality ?? 1;
        this.rate = 1;
        this.disposed = false;
        this.ready = false;
        this.persona = null;
        this.pendingSpeaker = null;
        this.fade = 1;
        this.fadeTarget = 1;
        this.frameOverride = null;
        this.stats = { frames: 0, avgMs: 16.7, fps: 0 };
        this._abort = new AbortController();
    }

    async init() {
        if (!webglAvailable()) throw new Error('WebGL2 unavailable');
        const canvas = document.createElement('canvas');
        canvas.className = 'seimas-head3d-canvas';
        canvas.style.width = '100%';
        canvas.style.height = '100%';
        canvas.style.display = 'block';
        this.canvas = canvas;
        const renderer = new THREE.WebGLRenderer({
            canvas,
            antialias: false,
            alpha: false,
            powerPreference: 'high-performance',
            preserveDrawingBuffer: Boolean(window.__SEIMAS_HEAD3D_CAPTURE__)
        });
        this.renderer = renderer;
        renderer.outputColorSpace = THREE.LinearSRGBColorSpace;   // post pass encodes sRGB
        renderer.toneMapping = THREE.NoToneMapping;               // post pass applies ACES
        renderer.shadowMap.enabled = true;
        renderer.shadowMap.type = THREE.PCFShadowMap;
        renderer.autoClear = true;
        canvas.addEventListener('webglcontextlost', this._onContextLost = e => {
            e.preventDefault();
            this._contextLost = true;
            if (typeof this.onFatal === 'function') this.onFatal(new Error('WebGL context lost'));
        });

        const loader = new THREE.TextureLoader();
        const signal = this._abort.signal;
        const [asset, skinMaps, skinMaps2, skinNormal, skinMicro, backdropTex] = await Promise.all([
            loadHeadAsset(ASSET_BASE, signal),
            loadTexture(loader, ASSET_BASE + 'skin_maps.png'),
            loadTexture(loader, ASSET_BASE + 'skin_maps2.png'),
            loadTexture(loader, ASSET_BASE + 'skin_normal.png'),
            loadTexture(loader, ASSET_BASE + 'skin_micro.png', { repeat: true }),
            loadTexture(loader, ASSET_BASE + 'backdrop.jpg', { srgb: true })
        ]);
        if (this.disposed) {
            [skinMaps, skinMaps2, skinNormal, skinMicro, backdropTex].forEach(t => t.dispose());
            renderer.dispose();
            return;
        }
        this.asset = asset;
        this.textures = { skinMaps, skinMaps2, skinNormal, skinMicro, backdrop: backdropTex };

        this._buildScene();
        this._createDriver();

        this.container.innerHTML = '';
        this.container.appendChild(canvas);
        this._observe();
        this._resize();
        this.ready = true;
        this.setSpeaker(this.pendingSpeaker || { name: '', party: '' }, { immediate: true });
        this._lastTime = performance.now();
        this._loop = this._loop.bind(this);
        this._raf = requestAnimationFrame(this._loop);
    }

    // ------------------------------------------------------------- scene

    _buildScene() {
        const scene = new THREE.Scene();
        this.scene = scene;
        this.camera = new THREE.PerspectiveCamera(16, 16 / 9, 0.3, 12);
        this.envTarget = createStudioEnvironment(this.renderer);
        scene.environment = this.envTarget.texture;
        scene.environmentIntensity = 0.6;
        this.lights = createStudioLights(scene);
        this.backdrop = createBackdrop(this.textures.backdrop);
        scene.add(this.backdrop);

        this.deformUniforms = createDeformUniforms();
        this.eyeUniforms = createEyeUniforms();
        this.mouthUniforms = {
            uTeethColor: { value: new THREE.Color(0.8, 0.76, 0.68) },
            uMouthOpen: { value: 0 }
        };
        this.lashUniforms = { uLashDensity: { value: 1 }, uLashColor: { value: new THREE.Color(0.02, 0.015, 0.012) } };

        const asset = this.asset;
        const geometry = asset.createGeometry();
        this.headGeometry = geometry;
        const names = geometry.userData.groupNames;
        const skin = createSkinMaterial(this.textures, this.deformUniforms);
        this.skinUniforms = skin.userData.skinUniforms;
        skin.userData.skinUniforms.uMouthOpen = this.mouthUniforms.uMouthOpen;
        const materials = {
            skin,
            mouth: createMouthMaterial(this.deformUniforms, this.mouthUniforms),
            teeth: createTeethMaterial(this.deformUniforms, this.mouthUniforms),
            iris: createInnerEyeMaterial(this.deformUniforms, this.eyeUniforms),
            sclera: createCorneaMaterial(this.deformUniforms),
            lashes: createLashMaterial(this.deformUniforms, this.lashUniforms),
            occlusion: createEyeOcclusionMaterial(this.deformUniforms),
            lacrimal: createTearLineMaterial(this.deformUniforms)
        };
        this.headMaterials = materials;
        const opaqueGroups = new Set(['skin', 'mouth', 'teeth', 'iris']);
        const hidden = new THREE.MeshBasicMaterial({ visible: false });
        this._hiddenMaterial = hidden;
        // Two meshes share the geometry (and its morph texture): the opaque,
        // shadow-casting head and the overlay layers that must not cast.
        this.headMesh = new THREE.Mesh(geometry, names.map(n => opaqueGroups.has(n) ? materials[n] : hidden));
        this.overlayMesh = new THREE.Mesh(geometry, names.map(n => opaqueGroups.has(n) ? hidden : materials[n]));
        for (const mesh of [this.headMesh, this.overlayMesh]) {
            mesh.frustumCulled = false;
            mesh.updateMorphTargets();
        }
        this.headMesh.castShadow = true;
        this.headMesh.receiveShadow = true;
        this.overlayMesh.receiveShadow = true;
        this.overlayMesh.renderOrder = 2;
        this.headMesh.customDepthMaterial = createHeadDepthMaterial(this.deformUniforms, { cacheKey: 'head', defines: { SEIMAS_EYES: '' } });
        scene.add(this.headMesh, this.overlayMesh);

        // ARKit -> morph indices.
        this.morphMap = ARKIT_NAMES.map(name => ({
            name,
            indices: assetTargetsForArkit(name).map(t => asset.expressionIndex(t)).filter(i => i >= 0)
        }));
        this.influences = new Float32Array(asset.expressionNames.length);

        this.hairUniforms = createHairUniforms();
        this.browUniforms = createHairUniforms();
        this.beardUniforms = createHairUniforms();
        this.browUniforms.uHairWidth.value = 0.00024;
        this.browUniforms.uSpecStrength.value = 0.25;
        this.beardUniforms.uHairWidth.value = 0.00042;
        this.beardUniforms.uSpecStrength.value = 0.14;
        this.hairMats = createHairMaterial(this.deformUniforms, this.hairUniforms, 'hair');
        this.browMats = createHairMaterial(this.deformUniforms, this.browUniforms, 'brow');
        this.beardMats = createHairMaterial(this.deformUniforms, this.beardUniforms, 'beard');

        this.morphSource = null;   // dense per-expression source deltas, built lazily
        this.speakerObjects = [];
        this.post = new BroadcastPost(this.renderer);
        this.clock = 0;
    }

    _createDriver() {
        const Engine = window.SeimasFaceAnimationEngine;
        if (typeof Engine === 'function') {
            try {
                this.driver = new Engine({ language: this.language });
                this.driverKind = 'engine';
                return;
            } catch (error) {
                console.warn('Seimas 3D head: animation engine failed to start, using idle driver.', error);
            }
        }
        this.driver = new IdleFaceDriver({ language: this.language });
        this.driverKind = 'idle';
    }

    // ----------------------------------------------------------- speaker

    setSpeaker(info, { immediate = false } = {}) {
        const key = JSON.stringify([info?.name || '', info?.party || '', info?.gender || '', info?.personality || '', info?.tone || '']);
        if (!this.ready) {
            this.pendingSpeaker = info;
            return;
        }
        if (key === this._speakerKey) return;
        this._speakerKey = key;
        const persona = derivePersona(info || {});
        if (this.driver && typeof this.driver.setPersona === 'function') {
            this.driver.setPersona({ seed: persona.seedKey, energy: persona.energy, tone: info?.tone, personality: info?.personality });
        }
        if (immediate || !this.persona) {
            this._applyPersona(persona);
            return;
        }
        // Broadcast-style cut: dip to black, rebuild, fade back in.
        this._pendingPersona = persona;
        this.fadeTarget = 0;
    }

    _ensureMorphSource() {
        if (this.morphSource) return this.morphSource;
        const n = this.asset.expressionNames.length;
        this.morphSource = [];
        for (let i = 0; i < n; i++) this.morphSource.push(this.asset.sourceExpressionDelta(i));
        return this.morphSource;
    }

    _clearSpeakerObjects() {
        for (const obj of this.speakerObjects) {
            if (obj.mesh) {
                this.scene.remove(obj.mesh);
                obj.mesh.geometry.dispose();
            }
            if (obj.group) this.scene.remove(obj.group);
            if (obj.dispose) obj.dispose();
        }
        this.speakerObjects = [];
    }

    _applyPersona(persona) {
        const t0 = performance.now();
        this.persona = persona;
        const asset = this.asset;
        const ranges = asset.meta.ranges;
        const neutralNormals = this._neutralNormals || (this._neutralNormals = asset.sourceNormals(asset.sourcePositions));
        const baked = asset.bakeIdentity(persona.identity, positions => sculptIdentity(positions, neutralNormals, ranges, persona));
        const bakedNormals = asset.applyToGeometry(this.headGeometry, baked);
        this.baked = baked;
        this._updateHeadLandmarks(baked);
        this._clearSpeakerObjects();

        // Skin / eye / mouth parameters.
        const s = this.skinUniforms;
        const sk = persona.skin;
        // Pull the tone ~18% towards its luminance: the warm key and the
        // subsurface wrap already add saturation.
        const lum = sk.base[0] * 0.2126 + sk.base[1] * 0.7152 + sk.base[2] * 0.0722;
        const desat = c => (c + (lum - c) * 0.18) * 0.77;
        s.uSkinBase.value.setRGB(desat(sk.base[0]), desat(sk.base[1]), desat(sk.base[2]) * 1.01);
        s.uSkinRed.value.setRGB(sk.base[0] * 1.02, sk.base[1] * 0.62, sk.base[2] * 0.6);
        s.uRedness.value = sk.redness;
        s.uMottle.value = sk.mottle;
        s.uPeri.value = sk.peri;
        s.uMakeup.value = sk.makeup;
        s.uLipColor.value.setRGB(sk.lip[0], sk.lip[1], sk.lip[2]);
        s.uLipStrength.value = persona.female ? 0.8 : 0.6;
        s.uAge.value = Math.min(1, 0.15 + persona.ageT * 0.95);
        const hair = persona.hair;
        const hairRgb = new THREE.Color(hair.color[0], hair.color[1], hair.color[2]);
        const greyRgb = new THREE.Color(hair.greyColor[0], hair.greyColor[1], hair.greyColor[2]);
        const scalpTone = hairRgb.clone().lerp(greyRgb, hair.grey * 0.85);
        s.uHairColor.value.copy(scalpTone);
        s.uBrowColor.value.setRGB(persona.brows.color[0], persona.brows.color[1], persona.brows.color[2]);
        s.uBrowThreshold.value = 0.62 - persona.brows.thickness * 0.2;
        s.uBrowDensity.value = 0.55 + persona.brows.density * 0.3;
        const fh = persona.facialHair;
        s.uBeardDensity.value = fh.style === 'none' ? (persona.female ? 0 : 0.18) : fh.style === 'stubble' ? 0.55 + fh.density * 0.35 : 0.75;
        s.uBeardThreshold.value = fh.style === 'mustache' || fh.style === 'goatee' ? 0.55 : 0.32;
        const style = hair.style;
        s.uScalpCoverage.value = style === 'bald' ? 0.08 : style === 'bald_fringe' ? 0.45 : style === 'buzz' ? 0.85 : 0.9;
        s.uScalpThreshold.value = 0.5 + hair.recession * 0.25;

        const e = this.eyeUniforms;
        e.uIrisInner.value.setRGB(...persona.eyes.inner);
        e.uIrisOuter.value.setRGB(...persona.eyes.outer);
        e.uIrisSeed.value = persona.eyes.seed;
        e.uPupilRadius.value = persona.eyes.pupil;
        e.uScleraRed.value = 0.2 + persona.ageT * 0.5;
        this.mouthUniforms.uTeethColor.value.setRGB(...persona.teeth);
        this.lashUniforms.uLashDensity.value = persona.female ? 1.15 : 0.9;

        for (const u of [this.hairUniforms, this.beardUniforms]) {
            u.uHairColor.value.copy(hairRgb);
            u.uHairGrey.value.copy(greyRgb);
            u.uGreyAmount.value = hair.grey;
        }
        this.beardUniforms.uGreyAmount.value = Math.min(0.8, hair.grey * 0.8 + 0.05);   // salt and pepper
        this.beardUniforms.uHairGrey.value.copy(greyRgb).multiplyScalar(0.72);
        this.browUniforms.uHairColor.value.setRGB(...persona.brows.color);
        this.browUniforms.uHairGrey.value.copy(greyRgb);
        this.browUniforms.uGreyAmount.value = hair.grey * 0.3;
        this.hairUniforms.uSpecShift.value = 0.06 + hair.curl * 0.05;
        // Long styles: wider ribbons so the hanging mass reads as dense hair.
        const longStyle = ['bob', 'shoulder', 'long', 'ponytail'].includes(hair.style);
        this.hairUniforms.uHairWidth.value = longStyle ? 0.00078 : 0.0005;

        // Clothing first: hair collides with it.
        const neck = measureNeck(baked, ranges.head_neck[1]);
        const wardrobe = buildWardrobe(persona, neck, this.deformUniforms);
        this.scene.add(wardrobe.group);
        this.speakerObjects.push({ group: wardrobe.group, dispose: wardrobe.dispose });
        this.torso = wardrobe.torso;

        const ctx = buildHeadContext(asset, baked, bakedNormals);
        const morphSource = this._ensureMorphSource();
        const quality = this.quality;
        const addHair = (geometry, mats, name) => {
            if (!geometry) return;
            const mesh = new THREE.Mesh(geometry, mats.material);
            mesh.name = name;
            mesh.customDepthMaterial = mats.depth;
            mesh.castShadow = true;
            mesh.receiveShadow = true;
            mesh.frustumCulled = false;
            if (geometry.morphAttributes.position) mesh.updateMorphTargets();
            this.scene.add(mesh);
            this.speakerObjects.push({ mesh });
            return mesh;
        };
        this.scalpMesh = addHair(buildScalpHair(ctx, persona, quality, p => wardrobe.torso.collide(p), createFaceGuard(this.headInfo)), this.hairMats, 'hair');
        this.browMesh = addHair(buildBrows(ctx, persona, morphSource, quality), this.browMats, 'brows');
        this.beardMesh = addHair(buildFacialHair(ctx, persona, morphSource, quality), this.beardMats, 'beard');

        const glasses = buildGlasses(persona, this.headInfo, this.deformUniforms);
        if (glasses) {
            this.scene.add(glasses.group);
            this.speakerObjects.push({ group: glasses.group, dispose: glasses.dispose });
        }
        const earrings = buildEarrings(persona, this.headInfo, this.deformUniforms);
        if (earrings) {
            this.scene.add(earrings.group);
            this.speakerObjects.push({ group: earrings.group, dispose: earrings.dispose });
        }
        this.backdrop.material.uniforms.uAccent.value.setRGB(...persona.clothing.accent);
        this.backdrop.material.uniforms.uAccentAmount.value = 1;
        this._frameCamera();
        this.lastBuildMs = performance.now() - t0;
    }

    _updateHeadLandmarks(baked) {
        const asset = this.asset;
        const [ir0, ir1] = asset.meta.irisRanges;
        const r = asset.meta.ranges;
        const centre = (a, b) => {
            const c = new THREE.Vector3();
            for (let i = a; i < b; i++) c.x += baked[i * 3], c.y += baked[i * 3 + 1], c.z += baked[i * 3 + 2];
            return c.multiplyScalar(1 / (b - a));
        };
        const eyeCentres = [centre(ir0[0], ir0[1]), centre(ir1[0], ir1[1])];
        const axes = eyeCentres.map((c, k) => {
            const [a, b] = k === 0 ? ir0 : ir1;
            let best = -Infinity;
            const axis = new THREE.Vector3();
            for (let i = a; i < b; i++) {
                if (baked[i * 3 + 2] > best) {
                    best = baked[i * 3 + 2];
                    axis.set(baked[i * 3] - c.x, baked[i * 3 + 1] - c.y, baked[i * 3 + 2] - c.z);
                }
            }
            return axis.normalize();
        });
        this.deformUniforms.uEyeCenter.value[0].copy(eyeCentres[0]);
        this.deformUniforms.uEyeCenter.value[1].copy(eyeCentres[1]);
        this.eyeUniforms.uEyeAxis.value[0].copy(axes[0]);
        this.eyeUniforms.uEyeAxis.value[1].copy(axes[1]);
        // Cornea front for glasses placement.
        let corneaFrontZ = -Infinity;
        for (let i = r.eyeball_left[0]; i < r.eyeball_right[1]; i++) corneaFrontZ = Math.max(corneaFrontZ, baked[i * 3 + 2]);
        // Temple width, ear top height and earlobes from the skin.
        let templeHalfWidth = 0;
        let earTopY = eyeCentres[0].y + 0.004;
        const skinEnd = r.head_neck[1];
        for (let i = 0; i < skinEnd; i++) {
            const y = baked[i * 3 + 1], z = baked[i * 3 + 2];
            if (y > eyeCentres[0].y - 0.004 && y < eyeCentres[0].y + 0.02 && z > 0.02 && z < 0.07) {
                templeHalfWidth = Math.max(templeHalfWidth, Math.abs(baked[i * 3]));
            }
        }
        const earlobes = [];
        for (const sgn of [1, -1]) {
            let best = null;
            for (let i = 0; i < skinEnd; i++) {
                const x = baked[i * 3] * sgn, y = baked[i * 3 + 1], z = baked[i * 3 + 2];
                if (x > 0.06 && z > -0.005 && z < 0.05 && y > -0.02 && y < 0.03) {
                    if (!best || y < best.y) best = new THREE.Vector3(baked[i * 3], y, z);
                }
            }
            if (best) earlobes.push(best.add(new THREE.Vector3(0, -0.003, 0)));
        }
        this.headInfo = {
            eyeCentres,
            corneaFrontZ,
            templeHalfWidth: Math.max(0.06, templeHalfWidth),
            earTopY,
            earZ: 0.0,
            earlobes: earlobes.length === 2 ? earlobes : null
        };
        this.focusPoint = eyeCentres[0].clone().add(eyeCentres[1]).multiplyScalar(0.5);
    }

    _frameCamera() {
        const cam = this.camera;
        const aspect = this.width / Math.max(1, this.height);
        cam.aspect = aspect;
        // 85 mm portrait lens on full frame (16 deg vertical); in narrow
        // containers widen to keep the shoulders in frame.
        const vfov = aspect < 1.1 ? 16 * Math.min(1.5, 1.1 / aspect) : 16;
        cam.fov = vfov;
        // Frame from just above the head to mid chest; head sits in the upper part
        // of the frame (the broadcast overlay occupies the lower third).
        const top = this.framing ? this.framing.top : 0.19;
        const bottom = this.framing ? this.framing.bottom : -0.34;
        const height = top - bottom;
        const dist = height / (2 * Math.tan(THREE.MathUtils.degToRad(vfov / 2)));
        const centreY = (top + bottom) / 2;
        const orbit = this.framing && this.framing.orbit ? THREE.MathUtils.degToRad(this.framing.orbit) : 0;
        cam.position.set(Math.sin(orbit) * (dist + 0.02), 0.035, Math.cos(orbit) * (dist + 0.02));
        const lookY = centreY + (cam.position.y - centreY) * 0.0;
        cam.lookAt(0, lookY, 0.02);
        cam.near = Math.max(0.1, dist - 1.0);
        cam.far = dist + 6;
        cam.updateProjectionMatrix();
        this.cameraBase = cam.position.clone();
        this.cameraTarget = new THREE.Vector3(0, lookY, 0.02);
        fitBackdrop(this.backdrop, cam, dist + 3.5, this.textures.backdrop.image ? this.textures.backdrop.image.width / this.textures.backdrop.image.height : 16 / 9);
    }

    // --------------------------------------------------------------- audio

    syncWithAudioElement(audioElement, text) {
        if (!this.driver || !audioElement) return;
        try {
            this.driver.attachAudioElement(audioElement, text || '', { language: this.language });
        } catch (error) {
            console.warn('Seimas 3D head: attachAudioElement failed', error);
        }
    }

    speak(text, rate) {
        if (!this.driver) return Promise.resolve();
        const r = rate || this.rate || 1;
        let duration = 0;
        try {
            duration = this.driver.speakText(text || '', r) || 0;
        } catch (error) {
            console.warn('Seimas 3D head: speakText failed', error);
        }
        return new Promise(resolve => setTimeout(resolve, Math.max(0, duration) * 1000));
    }

    setRate(rate) {
        this.rate = rate || 1;
        if (this.driver && typeof this.driver.setRate === 'function') this.driver.setRate(this.rate);
    }

    setLanguage(language) {
        this.language = language === 'en' ? 'en' : 'lt';
        if (this.driver && typeof this.driver.setLanguage === 'function') this.driver.setLanguage(this.language);
    }

    stop() {
        if (this.driver && typeof this.driver.stop === 'function') this.driver.stop();
    }

    detachExternalAudio() {
        if (this.driver && typeof this.driver.detachAudio === 'function') this.driver.detachAudio();
    }

    // ---------------------------------------------------------------- loop

    _observe() {
        this._visible = !document.hidden;
        this._inView = true;
        this._onVisibility = () => {
            this._visible = !document.hidden;
            this._wake();
        };
        document.addEventListener('visibilitychange', this._onVisibility);
        if ('IntersectionObserver' in window) {
            this._io = new IntersectionObserver(entries => {
                this._inView = entries.some(e => e.isIntersecting);
                this._wake();
            });
            this._io.observe(this.container);
        }
        if ('ResizeObserver' in window) {
            this._ro = new ResizeObserver(() => this._resize());
            this._ro.observe(this.container);
        } else {
            this._onResize = () => this._resize();
            window.addEventListener('resize', this._onResize);
        }
    }

    _wake() {
        if (this.disposed || this._raf || !this._visible || !this._inView || this.paused) return;
        this._lastTime = performance.now();
        this._raf = requestAnimationFrame(this._loop);
    }

    _resize() {
        if (!this.renderer) return;
        const rect = this.container.getBoundingClientRect();
        this.width = Math.max(64, Math.floor(rect.width));
        this.height = Math.max(64, Math.floor(rect.height));
        if (this._scale === undefined) this._scale = 1;
        const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR) * this._scale;
        this.renderer.setPixelRatio(dpr);
        this.renderer.setSize(this.width, this.height, false);
        const w = Math.max(1, Math.round(this.width * dpr));
        const h = Math.max(1, Math.round(this.height * dpr));
        this.post.setSize(w, h);
        if (this.persona) this._frameCamera();
    }

    _adaptQuality(ms) {
        const s = this.stats;
        s.avgMs = s.avgMs * 0.95 + ms * 0.05;
        s.frames++;
        if (s.frames % 90 !== 0 || window.__SEIMAS_HEAD3D_FIXED_QUALITY__) return;
        if (s.avgMs > 21 && this._scale > MIN_SCALE) {
            this._scale = Math.max(MIN_SCALE, this._scale * 0.85);
            this._resize();
        } else if (s.avgMs < 11 && this._scale < 1) {
            this._scale = Math.min(1, this._scale * 1.1);
            this._resize();
        }
    }

    _loop(now) {
        this._raf = 0;
        if (this.disposed) return;
        if (!this._visible || !this._inView || this._contextLost || this.paused) return;   // resumed by _wake()
        const dt = Math.min(0.1, Math.max(0, (now - this._lastTime) / 1000));
        this._lastTime = now;
        const t0 = performance.now();
        this.renderFrame(dt);
        this._adaptQuality(performance.now() - t0 + (dt > 0 ? 0 : 0));
        this.stats.fps = dt > 0 ? this.stats.fps * 0.9 + (1 / dt) * 0.1 : this.stats.fps;
        this._raf = requestAnimationFrame(this._loop);
    }

    _applyFrame(frame) {
        const infl = this.influences;
        infl.fill(0);
        const bs = frame.blendshapes || {};
        const jawScale = 0.9;
        // Slight resting upper-lid droop: the source rig's neutral eyes are wide open.
        const lidRest = 0.14;
        for (const entry of this.morphMap) {
            let w = +bs[entry.name] || 0;
            if (entry.name === 'jawOpen' || entry.name === 'mouthClose') w *= jawScale;
            else if (entry.name === 'eyeBlinkLeft' || entry.name === 'eyeBlinkRight') w = lidRest + w * (1 - lidRest);
            for (const idx of entry.indices) infl[idx] = w;
        }
        for (const mesh of [this.headMesh, this.overlayMesh, this.browMesh, this.beardMesh]) {
            if (!mesh || !mesh.morphTargetInfluences) continue;
            const target = mesh.morphTargetInfluences;
            for (let i = 0; i < target.length; i++) target[i] = infl[i];
        }
        this.mouthUniforms.uMouthOpen.value = Math.max(0, (+bs.jawOpen || 0) - (+bs.mouthClose || 0) * 0.8);
        const head = frame.head || {};
        this.deformUniforms.uHeadEuler.value.set(+head.pitch || 0, +head.yaw || 0, +head.roll || 0);
        this.deformUniforms.uHeadOffset.value.set(+head.x || 0, +head.y || 0, +head.z || 0);
        // Eye rotation from gaze (eye-in-head); eyeLook* morphs only shape the lids.
        const gaze = frame.gaze || {};
        const conv = 0.035;   // slight convergence towards the camera
        for (let k = 0; k < 2; k++) {
            const yaw = (+gaze.yaw || 0) + (k === 0 ? -conv : conv);
            const pitch = +gaze.pitch || 0;
            const m = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(pitch, yaw, 0, 'YXZ'));
            this.deformUniforms.uEyeRot.value[k].setFromMatrix4(m);
        }
    }

    renderFrame(dt) {
        this.clock += dt;
        // Fade handling for speaker cuts.
        if (this.fadeTarget < this.fade) this.fade = Math.max(this.fadeTarget, this.fade - dt / 0.16);
        else if (this.fadeTarget > this.fade) this.fade = Math.min(this.fadeTarget, this.fade + dt / 0.28);
        if (this._pendingPersona && this.fade <= 0.001) {
            const p = this._pendingPersona;
            this._pendingPersona = null;
            this._applyPersona(p);
            this.fadeTarget = 1;
        }
        let frame = this.frameOverride;
        if (!frame) {
            try {
                frame = this.driver.update(dt);
            } catch (error) {
                console.warn('Seimas 3D head: driver update failed, switching to idle driver.', error);
                this.driver = new IdleFaceDriver({ language: this.language });
                this.driverKind = 'idle';
                frame = this.driver.update(dt);
            }
        }
        this.lastFrame = frame;
        this._applyFrame(frame);
        this.deformUniforms.uTime.value = this.clock;
        // Very slow camera drift (operator on a fluid head).
        const t = this.clock;
        if (this.cameraBase) {
            this.camera.position.set(
                this.cameraBase.x + Math.sin(t * 0.13) * 0.006,
                this.cameraBase.y + Math.sin(t * 0.09 + 1.3) * 0.003,
                this.cameraBase.z);
            this.camera.lookAt(this.cameraTarget);
        }
        const focus = this.focusPoint ? this.camera.position.distanceTo(this.focusPoint) : 2;
        this.post.render(this.scene, this.camera, {
            focus,
            fade: this.fade,
            time: this.clock,
            exposure: 1.0,
            aperture: 3.2
        });
    }

    // ------------------------------------------------------------- teardown

    destroy() {
        if (this.disposed) return;
        this.disposed = true;
        this._abort.abort();
        if (this._raf) cancelAnimationFrame(this._raf);
        this._raf = 0;
        if (this._onVisibility) document.removeEventListener('visibilitychange', this._onVisibility);
        if (this._io) this._io.disconnect();
        if (this._ro) this._ro.disconnect();
        if (this._onResize) window.removeEventListener('resize', this._onResize);
        if (this.driver && typeof this.driver.destroy === 'function') {
            try { this.driver.destroy(); } catch (error) { /* ignore */ }
        }
        if (this.scene) {
            this._clearSpeakerObjects();
            this.headGeometry.dispose();
            const mats = new Set();
            Object.values(this.headMaterials).forEach(m => mats.add(m));
            [this.hairMats, this.browMats, this.beardMats].forEach(m => { mats.add(m.material); mats.add(m.depth); });
            mats.add(this.headMesh.customDepthMaterial);
            mats.add(this._hiddenMaterial);
            mats.add(this.backdrop.material);
            mats.forEach(m => m.dispose());
            this.backdrop.geometry.dispose();
            Object.values(this.textures).forEach(t => t.dispose());
            this.envTarget.dispose();
            this.post.dispose();
            this.lights.key.shadow.map?.dispose();
        }
        if (this.canvas) this.canvas.removeEventListener('webglcontextlost', this._onContextLost);
        if (this.renderer) {
            this.renderer.dispose();
            this.renderer.forceContextLoss();
        }
        if (this.canvas && this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
    }
}
