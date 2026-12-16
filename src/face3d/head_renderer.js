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
import { createSkinMaterial, applySkinPersona, createChestSkinMaterial } from './skin_material.js';
import {
    createEyeUniforms, createInnerEyeMaterial, createCorneaMaterial, createTearLineMaterial,
    createEyeOcclusionMaterial, createLashMaterial, createTeethMaterial, createMouthMaterial
} from './eye_mouth_materials.js';
import { derivePersona } from './persona.js';
import { sculptIdentity } from './sculpt.js';
import { HairSystem, HAIR_TIERS } from './hair.js';
import { buildWardrobeSteps, buildGlasses, buildEarrings, measureNeck } from './wardrobe.js';
import { createStudioEnvironment, createStudioLights, createBackdrop, fitBackdrop } from './studio.js';
import { BroadcastPost } from './post.js';
import { IdleFaceDriver, IdleStyle } from './idle_driver.js';

// Resting mouth-corner tone added to every frame (see _applyFrame).
const RESTING_SMILE = 0.03;   // sculpt.js also levels the corners
// Look-down lid follow (see _applyFrame): weight w -> w * (GAIN - EASE * w).
const LID_FOLLOW_GAIN = 0.9;
// Neck band for the head-turn weight (see _buildScene).
const NECK_RANGE = [-0.112, -0.064];
const LID_FOLLOW_EASE = 0.35;

const ASSET_BASE = (import.meta.env?.BASE_URL || '/') + 'legacy/face_assets/';
const MAX_DPR = 2;
const MAX_PIXELS = 2.6e6;
const MIN_SCALE = 0.6;
const HAIR_TIER_SCALE = 0.85;   // resolution kept above this until the hair tier is lowest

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

function speakerKey(info) {
    return JSON.stringify([info?.name || '', info?.party || '', info?.gender || '', info?.personality || '', info?.tone || '']);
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
        const [asset, skinMaps, skinMaps2, skinNormal, skinMicro, backdropTex, skinMaps3] = await Promise.all([
            loadHeadAsset(ASSET_BASE, signal),
            loadTexture(loader, ASSET_BASE + 'skin_maps.png'),
            loadTexture(loader, ASSET_BASE + 'skin_maps2.png'),
            loadTexture(loader, ASSET_BASE + 'skin_normal.png'),
            loadTexture(loader, ASSET_BASE + 'skin_micro.png', { repeat: true }),
            loadTexture(loader, ASSET_BASE + 'backdrop.jpg', { srgb: true }),
            loadTexture(loader, ASSET_BASE + 'skin_maps3.png')
        ]);
        if (this.disposed) {
            [skinMaps, skinMaps2, skinMaps3, skinNormal, skinMicro, backdropTex].forEach(t => t.dispose());
            renderer.dispose();
            return;
        }
        this.asset = asset;
        this.textures = { skinMaps, skinMaps2, skinMaps3, skinNormal, skinMicro, backdrop: backdropTex };

        this._buildScene();
        this._initHairTier();
        this._createDriver();

        this.container.innerHTML = '';
        this.container.appendChild(canvas);
        this._observe();
        this._resize();
        this.ready = true;
        this.setSpeaker(this.pendingSpeaker || { name: '', party: '' }, { immediate: true, onShown: this._pendingShown });
        this._pendingShown = null;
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
        scene.environmentIntensity = 0.36;   // key/fill ratio carries the facial planes
        this.lights = createStudioLights(scene);
        this.backdrop = createBackdrop(this.textures.backdrop);
        scene.add(this.backdrop);

        this.deformUniforms = createDeformUniforms();
        // Head-turn weight band (rest y). The jaw and chin reach y ~ -0.075,
        // so a band ending at the lobes (-0.035) left the chin turning only
        // half as far as the skull and the neck twisting like rubber at 3/4.
        // Rotation now completes just under the jaw; the twist is spread
        // over the neck down to the collar line, whose base stays on the
        // torso.
        this.deformUniforms.uNeckRange.value.set(NECK_RANGE[0], NECK_RANGE[1]);
        this.eyeUniforms = createEyeUniforms();
        this.mouthUniforms = {
            uTeethColor: { value: new THREE.Color(0.8, 0.76, 0.68) },
            uMouthOpen: { value: 0 },
            // Key light radiance, for the light it bounces around the open mouth.
            uMouthKey: { value: new THREE.Color() }
        };
        this.lashUniforms = { uLashDensity: { value: 1 }, uLashColor: { value: new THREE.Color(0.02, 0.015, 0.012) } };

        const asset = this.asset;
        const geometry = asset.createGeometry();
        this.headGeometry = geometry;
        const names = geometry.userData.groupNames;
        const skin = createSkinMaterial(this.textures, this.deformUniforms);
        this.skinUniforms = skin.userData.skinUniforms;
        skin.userData.skinUniforms.uMouthOpen = this.mouthUniforms.uMouthOpen;
        skin.userData.skinUniforms.uMouthKey = this.mouthUniforms.uMouthKey;
        this.mouthUniforms.uMouthKey.value.copy(this.lights.key.color).multiplyScalar(this.lights.key.intensity);
        // Warm light the lids and cheek return onto the eyeballs.
        this.eyeUniforms.uEyeBounce.value.copy(this.mouthUniforms.uMouthKey.value).multiply(new THREE.Color(0.055, 0.041, 0.034));
        // Open necklines: same tone model as the head, follows applySkinPersona.
        this.chestMaterial = createChestSkinMaterial(this.textures, null, this.skinUniforms);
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
        // The tear meniscus mirrors the bright room: give it its own env map
        // (material.envMapIntensity is ignored for scene.environment, which
        // the rest of the head shares at scene.environmentIntensity).
        materials.lacrimal.envMap = this.envTarget.texture;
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

        // Grooms (scalp hair, cap, brows, lashes, beard); facial grooms read
        // this.influences every frame to follow the expression.
        this.hair = new HairSystem(this.deformUniforms, this.influences);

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

    // A speaker change is built off-scene in small steps spread over several
    // frames (the current head keeps animating), its programs and buffers are
    // warmed up offscreen, and only then swapped in under a short dissolve.
    // Only the latest request wins; stale builds are cancelled and disposed.
    // `onShown(info)` fires when the new face becomes visible (dissolve
    // midpoint) so captions/lower thirds can change in the same frame.
    setSpeaker(info, { immediate = false, onShown = null } = {}) {
        const key = speakerKey(info);
        if (!this.ready) {
            this.pendingSpeaker = info;
            this._pendingShown = onShown;
            return;
        }
        if (key === this._speakerKey) {
            const job = this._job;
            if (job && job.key === key) {
                if (onShown) job.callbacks.push(onShown);
            } else if (onShown) {
                onShown(info);
            }
            return;
        }
        this._speakerKey = key;
        const persona = derivePersona(info || {});
        if (immediate || !this.persona) {
            this._cancelJob();
            this._discardPrepared();
            this._applyPersona(persona);
            this._setDriverPersona(persona, info);
            if (onShown) onShown(info);
            return;
        }
        this._startJob(key, info, persona, onShown);
    }

    /** Hint: build this speaker in idle frames so a later setSpeaker is instant. */
    prepareSpeaker(info) {
        if (!this.ready || !info || !info.name) return;
        const key = speakerKey(info);
        if (key === this._speakerKey || (this._prepared && this._prepared.key === key) || (this._prepJob && this._prepJob.key === key)) return;
        this._discardPrepared();
        this._prepJob = this._newJob(key, info, derivePersona(info));
    }

    _setDriverPersona(persona, info) {
        if (this.driver && typeof this.driver.setPersona === 'function') {
            this.driver.setPersona({ seed: persona.seedKey, energy: persona.energy, tone: info?.tone, personality: info?.personality, idle: persona.idle });
        }
    }

    _newJob(key, info, persona) {
        const partial = { persona, objects: [] };
        return {
            key, info, persona, partial,
            gen: this._buildSpeaker(persona, partial),
            built: null, callbacks: [],
            started: performance.now(), cpuMs: 0, longestMs: 0, slices: 0, frames: 0, stepMs: {}
        };
    }

    _startJob(key, info, persona, onShown) {
        this._cancelJob();
        let job;
        if (this._prepared && this._prepared.key === key) {
            job = this._prepared;
            this._prepared = null;
            job.fromPrepared = true;
        } else if (this._prepJob && this._prepJob.key === key) {
            job = this._prepJob;
            this._prepJob = null;
            job.fromPrepared = true;
        } else {
            this._discardPrepared();
            job = this._newJob(key, info, persona);
        }
        job.info = info;
        job.requested = performance.now();
        if (onShown) job.callbacks.push(onShown);
        this._job = job;
        this._finishStalledJob();
    }

    _cancelJob() {
        const job = this._job;
        this._job = null;
        if (job) this._disposeJob(job);
    }

    _discardPrepared() {
        if (this._prepJob) this._disposeJob(this._prepJob);
        if (this._prepared) this._disposeJob(this._prepared);
        this._prepJob = null;
        this._prepared = null;
    }

    _disposeJob(job) {
        if (job.gen) {
            try { job.gen.return(); } catch (error) { /* ignore */ }
        }
        this._disposeSpeakerObjects((job.built || job.partial).objects);
    }

    // Runs build steps until the frame budget is used; returns the job's state.
    _runJob(job, budgetMs) {
        if (job.built) return true;
        const start = performance.now();
        job.frames++;
        for (;;) {
            const t = performance.now();
            const step = job.gen.next();
            const d = performance.now() - t;
            job.cpuMs += d;
            job.slices++;
            job.longestMs = Math.max(job.longestMs, d);
            const label = step.done ? 'final' : String(step.value);
            job.stepMs[label] = Math.max(job.stepMs[label] || 0, Math.round(d));
            if (step.done) {
                job.built = step.value;
                job.gen = null;
                return true;
            }
            if (performance.now() - start >= budgetMs) return false;
        }
    }

    // Called once per animation frame before rendering. Returns true when the
    // frame was already rendered by a swap.
    _pumpJobs() {
        const job = this._job;
        // Frame budget for build steps: ~8 ms, more on devices whose frames are
        // slow anyway (keeps the switch latency bounded there).
        const budget = Math.max(8, Math.min(60, this.stats.avgMs * 0.5));
        if (job) {
            if (!this._runJob(job, budget)) return false;
            this._job = null;
            return this._completeJob(job, true);
        }
        const prep = this._prepJob;
        if (prep && this._runJob(prep, 5)) {
            this._prepJob = null;
            this._prepared = prep;
        }
        return false;
    }

    _completeJob(job, dissolve) {
        const t = performance.now();
        const built = job.built;
        const notify = () => {
            for (const cb of job.callbacks) {
                try { cb(job.info); } catch (error) { console.warn('Seimas 3D head: onShown callback failed', error); }
            }
        };
        this._setDriverPersona(built.persona, job.info);
        const dissolved = dissolve && this._dissolveTo(built, notify);
        if (!dissolved) {
            this._swapIn(built);
            notify();
        }
        const now = performance.now();
        this.lastSwitch = {
            name: built.persona.name,
            prepared: Boolean(job.fromPrepared),
            buildCpuMs: Math.round(job.cpuMs),
            longestStepMs: Math.round(job.longestMs),
            swapMs: Math.round(now - t),
            swapInMs: Math.round(this.lastSwapInMs || 0),
            frames: job.frames,
            stepMs: job.stepMs,
            latencyMs: Math.round(now - (job.requested || job.started)),
            hairTier: this.hair.tier
        };
        this.lastBuildMs = job.cpuMs;
        return dissolved;
    }

    // Finishes the pending build synchronously when no frames are coming
    // (hidden tab, off-screen, paused loop or lost context).
    _finishStalledJob() {
        const job = this._job;
        if (!job || (this._visible && this._inView && !this.paused && !this._contextLost && this._raf)) return;
        this._job = null;
        this._draining = true;
        try {
            this._runJob(job, Infinity);
        } finally {
            this._draining = false;
        }
        this._completeJob(job, false);
    }

    _dissolveTo(built, onMidpoint) {
        if (!this.canvas || !this.canvas.width || !this._visible || !this._inView || this.paused || this._contextLost) return false;
        try {
            // Render now so the drawing buffer is valid within this task.
            this.renderFrame(0);
            const snap = document.createElement('canvas');
            snap.width = this.canvas.width;
            snap.height = this.canvas.height;
            snap.className = 'seimas-head3d-dissolve';
            snap.setAttribute('aria-hidden', 'true');
            Object.assign(snap.style, {
                position: 'absolute', inset: '0', width: '100%', height: '100%',
                pointerEvents: 'none', opacity: '1', transition: 'opacity 450ms cubic-bezier(0.4, 0, 0.2, 1)'
            });
            snap.getContext('2d').drawImage(this.canvas, 0, 0);
            if (this._dissolveEl && this._dissolveEl.parentNode) this._dissolveEl.parentNode.removeChild(this._dissolveEl);
            this._dissolveEl = snap;
            this.container.appendChild(snap);
            this._swapIn(built);   // the new head renders on the next frame, under the snapshot
            let fired = false;
            const midpoint = () => {
                if (fired) return;
                fired = true;
                if (onMidpoint) onMidpoint();
            };
            requestAnimationFrame(() => requestAnimationFrame(() => {
                snap.style.opacity = '0';
                setTimeout(midpoint, 200);
            }));
            // Safety net if frames stall (hidden tab): never hold the caption back.
            setTimeout(midpoint, 900);
            setTimeout(() => { if (snap.parentNode) snap.parentNode.removeChild(snap); }, 1000);
            return true;
        } catch (error) {
            return false;
        }
    }

    _ensureMorphSource() {
        if (this.morphSource) return this.morphSource;
        const n = this.asset.expressionNames.length;
        this.morphSource = [];
        for (let i = 0; i < n; i++) this.morphSource.push(this.asset.sourceExpressionDelta(i));
        return this.morphSource;
    }

    _disposeSpeakerObjects(list) {
        for (const obj of list) {
            const root = obj.mesh || obj.group;
            if (root && root.parent) root.parent.remove(root);
            if (obj.mesh) obj.mesh.geometry.dispose();
            if (obj.dispose) obj.dispose();
        }
    }

    _clearSpeakerObjects() {
        this._disposeSpeakerObjects(this.speakerObjects);
        this.speakerObjects = [];
    }

    /** Synchronous build + swap (first speaker, lab, hidden tab). */
    _applyPersona(persona) {
        const t0 = performance.now();
        const steps = this._buildSpeaker(persona, { persona, objects: [] }, { warm: false });
        let step = steps.next();
        while (!step.done) step = steps.next();
        this._swapIn(step.value);
        this.lastBuildMs = performance.now() - t0;
    }

    /**
     * Generator: builds everything for a persona without touching the scene
     * or the shared state the current head renders with. Yields between
     * steps; returns `built` for _swapIn. Objects go into `built.objects` as
     * they are made so a cancelled build can be disposed.
     */
    *_buildSpeaker(persona, built, { warm = true } = {}) {
        const asset = this.asset;
        const ranges = asset.meta.ranges;
        const neutralNormals = this._neutralNormals || (this._neutralNormals = asset.sourceNormals(asset.sourcePositions));
        const anatomy = { landmarks: asset.landmarks, irisRanges: asset.meta.irisRanges, sourcePart: asset.sourcePart, parts: asset.parts };
        built.baked = asset.bakeIdentity(persona.identity, positions => sculptIdentity(positions, neutralNormals, ranges, persona, anatomy));
        yield 'identity';
        built.bakedNormals = asset.sourceNormals(built.baked);
        built.landmarks = this._measureHeadLandmarks(built.baked);
        built.lidScale = this._lidFollowLimit(built.baked, built.landmarks);
        yield 'landmarks';

        // Clothing first: hair collides with it.
        const neck = measureNeck(built.baked, ranges.head_neck[1]);
        const steps = buildWardrobeSteps(persona, neck, this.deformUniforms, { chestMaterial: this.chestMaterial });
        let step = steps.next();
        while (!step.done) {
            yield 'wardrobe';
            step = steps.next();
        }
        const wardrobe = step.value;
        built.wardrobe = wardrobe;
        built.objects.push({ group: wardrobe.group, dispose: wardrobe.dispose });
        yield 'wardrobe';

        // The groom builder configures shared materials/uniforms for the new
        // persona; record what it changed and put the current state back
        // until the swap.
        const hairOptions = {
            quality: this.quality,
            torso: wardrobe.torso,
            headInfo: built.landmarks.headInfo,
            skinUniforms: this.skinUniforms,
            lashStripMaterial: this.headMaterials.lashes
        };
        let groom;
        if (typeof this.hair.buildStaged === 'function') {
            // Staged groom build (scalp / brows+lashes / beard+morph): the
            // shared groom state is swapped in and out around every step.
            const hairSteps = this.hair.buildStaged(asset, built.baked, built.bakedNormals, persona, hairOptions);
            let hairState = null;
            for (;;) {
                const before = this._captureSharedState();
                if (hairState) this._restoreSharedState(hairState);
                let step;
                try {
                    step = hairSteps.next();
                    hairState = this._captureSharedState();
                } finally {
                    this._restoreSharedState(before);
                }
                if (step.done) {
                    groom = step.value;
                    built.sharedState = this._diffSharedState(before, hairState);
                    break;
                }
                yield 'hair';
            }
        } else {
            const before = this._captureSharedState();
            try {
                groom = this.hair.build(asset, built.baked, built.bakedNormals, persona, hairOptions);
                built.sharedState = this._diffSharedState(before, this._captureSharedState());
            } finally {
                this._restoreSharedState(before);
            }
        }
        for (const mesh of groom.meshes) built.objects.push({ mesh });
        built.objects.push({ dispose: groom.dispose });
        built.hairMs = groom.ms;
        yield 'hair';

        const glasses = buildGlasses(persona, built.landmarks.headInfo, this.deformUniforms);
        if (glasses) built.objects.push({ group: glasses.group, dispose: glasses.dispose });
        const earrings = buildEarrings(persona, built.landmarks.headInfo, this.deformUniforms);
        if (earrings) built.objects.push({ group: earrings.group, dispose: earrings.dispose });
        if (warm) {
            yield 'accessories';
            yield* this._warmUp(built);
        }
        return built;
    }

    // Compiles the new objects' programs against the live scene's lights
    // (asynchronously where the driver supports it) and uploads their
    // buffers with offscreen renders, one object per step.
    *_warmUp(built) {
        const roots = built.objects.map(o => o.mesh || o.group).filter(Boolean);
        if (!roots.length || this._contextLost) return;
        const holder = new THREE.Group();
        for (const root of roots) holder.add(root);
        let compiled = false;
        try {
            if (this.renderer.extensions.has('KHR_parallel_shader_compile')) {
                this.renderer.compileAsync(holder, this.camera, this.scene).then(() => { compiled = true; }, () => { compiled = true; });
            } else {
                this.renderer.compile(holder, this.camera, this.scene);
                compiled = true;
            }
        } catch (error) {
            compiled = true;
        }
        const until = performance.now() + 3000;
        // (Never wait for the async compile while draining synchronously.)
        while (!compiled && !this._draining && performance.now() < until) yield 'compile';
        for (const root of roots) {
            this._warmRender(root);
            yield 'upload';
        }
        for (const root of roots) holder.remove(root);
    }

    _warmRender(root) {
        if (this._contextLost || !this.post || !this.post.sceneTarget) return;
        const renderer = this.renderer;
        const scene = this.scene;
        const hidden = [];
        for (const child of scene.children) {
            if (!child.isLight && child.visible) {
                child.visible = false;
                hidden.push(child);
            }
        }
        const parent = root.parent;
        scene.add(root);
        const autoShadow = renderer.shadowMap.autoUpdate;
        const target = renderer.getRenderTarget();
        try {
            renderer.shadowMap.autoUpdate = false;
            renderer.setRenderTarget(this.post.sceneTarget);
            renderer.render(scene, this.camera);
        } finally {
            renderer.setRenderTarget(target);
            renderer.shadowMap.autoUpdate = autoShadow;
            scene.remove(root);
            if (parent) parent.add(root);
            for (const child of hidden) child.visible = true;
        }
    }

    // Uniform values (and a few fields) that per-speaker builders write into
    // long-lived materials: the groom materials and the skin's hair layers.
    _sharedStateSlots() {
        const slots = [];
        const hair = this.hair;
        const addUniforms = (owner, uniforms) => {
            for (const name of Object.keys(uniforms || {})) {
                const u = uniforms[name];
                if (u && typeof u === 'object' && 'value' in u) slots.push({ owner: u, field: 'value', id: owner + '.' + name });
            }
        };
        for (const key of Object.keys(hair)) {
            const v = hair[key];
            if (v && typeof v === 'object' && v.uniforms) addUniforms('hair.' + key, v.uniforms);
            else if (key.endsWith('Uniforms')) addUniforms('hair.' + key, v);
            else if (!(v && (v.isMaterial || v.isTexture))) slots.push({ owner: hair, field: key, id: 'hair#' + key });
        }
        addUniforms('skin', this.skinUniforms);
        slots.push({ owner: this.headMaterials.lashes, field: 'visible', id: 'lashes#visible' });
        return slots;
    }

    _captureSharedState() {
        const state = new Map();
        for (const slot of this._sharedStateSlots()) {
            const v = slot.owner[slot.field];
            state.set(slot.id, { slot, value: v && typeof v.clone === 'function' && !v.isTexture ? v.clone() : v });
        }
        return state;
    }

    _diffSharedState(before, after) {
        const changed = new Map();
        for (const [id, entry] of after) {
            const prev = before.get(id);
            const a = entry.value, b = prev ? prev.value : undefined;
            const same = a && typeof a.equals === 'function' && !a.isTexture ? b && a.equals(b) : a === b;
            if (!same) changed.set(id, entry);
        }
        return changed;
    }

    _restoreSharedState(state) {
        for (const { slot, value } of state.values()) {
            const cur = slot.owner[slot.field];
            if (cur && value && typeof cur.copy === 'function' && !cur.isTexture && cur !== value) cur.copy(value);
            else slot.owner[slot.field] = value;
        }
    }

    /** Makes a built speaker current. Cheap: mostly assignments and one geometry update. */
    _swapIn(built) {
        const t0 = performance.now();
        const persona = built.persona;
        this.persona = persona;
        this.idleStyle = new IdleStyle(persona.idle, persona.seed);
        this.asset.applyToGeometry(this.headGeometry, built.baked);
        this.baked = built.baked;
        this._applyHeadLandmarks(built.landmarks);
        this._clearSpeakerObjects();

        // Skin / eye / mouth parameters, then the groom's shared state.
        const s = this.skinUniforms;
        applySkinPersona(s, persona);
        if (s.uNeckRimY) s.uNeckRimY.value = built.wardrobe && built.wardrobe.torso && built.wardrobe.torso.neck.bottomFront !== undefined ? built.wardrobe.torso.neck.bottomFront : -0.2;
        if (built.sharedState) this._restoreSharedState(built.sharedState);

        const e = this.eyeUniforms;
        e.uIrisInner.value.setRGB(...persona.eyes.inner);
        e.uIrisOuter.value.setRGB(...persona.eyes.outer);
        e.uIrisSeed.value = persona.eyes.seed;
        e.uPupilRadius.value = persona.eyes.pupil;
        e.uScleraRed.value = 0.2 + persona.ageT * 0.5;
        this.mouthUniforms.uTeethColor.value.setRGB(...persona.teeth);
        this.lashUniforms.uLashDensity.value = persona.female ? 1.0 : 0.9;
        this.lidScale = built.lidScale || 1;

        this.wardrobe = built.wardrobe;
        this.torso = built.wardrobe.torso;
        for (const obj of built.objects) {
            const root = obj.mesh || obj.group;
            if (root) this.scene.add(root);
        }
        this.speakerObjects = built.objects;
        this.lastHairMs = built.hairMs;
        this.backdrop.material.uniforms.uAccent.value.setRGB(...persona.clothing.accent);
        this.backdrop.material.uniforms.uAccentAmount.value = 1;
        this._frameCamera();
        this.lastSwapInMs = performance.now() - t0;
    }

    _updateHeadLandmarks(baked) {
        this._applyHeadLandmarks(this._measureHeadLandmarks(baked));
    }

    _applyHeadLandmarks(lm) {
        this.deformUniforms.uEyeCenter.value[0].copy(lm.eyeCentres[0]);
        this.deformUniforms.uEyeCenter.value[1].copy(lm.eyeCentres[1]);
        this.eyeUniforms.uEyeAxis.value[0].copy(lm.axes[0]);
        this.eyeUniforms.uEyeAxis.value[1].copy(lm.axes[1]);
        this.headInfo = lm.headInfo;
        this.focusPoint = lm.focusPoint;
    }

    /**
     * Largest share of the look-down lid travel this head can take without
     * the upper lid sinking into the down-turned eye (the iris then shows
     * through the lid as a dark patch). Identity shape changes how tightly
     * the lid wraps the cornea, so it is measured per head: upper-lid skin
     * with the look-down and blink shapes applied (the weights _applyFrame
     * produces at full and 60% look-down) against the cornea/sclera shell
     * turned down by the matching gaze pitch. Pure; CPU, a few ms.
     */
    _lidFollowLimit(baked, landmarks) {
        const asset = this.asset;
        const r = asset.meta.ranges;
        const morph = this._ensureMorphSource();
        const idx = name => asset.expressionIndex(name);
        const sides = [
            { look: morph[idx('eyeLookDown_L')], blink: morph[idx('eyeBlink_L')], shell: r.eyeball_left },
            { look: morph[idx('eyeLookDown_R')], blink: morph[idx('eyeBlink_R')], shell: r.eyeball_right }
        ];
        if (sides.some(sd => !sd.look || !sd.blink)) return 1;
        const shellPart = new Set([asset.parts.scleraLeft, asset.parts.scleraRight]);
        const faceEnd = r.face[1];
        // Test poses: [look-down blend weight, gaze pitch, blink weight].
        const poses = [[1, 0.5, 0.5], [0.6, 0.3, 0.34], [0.8, 0.4, 0.42]];
        let best = 1;
        sides.forEach((sd, k) => {
            const c = landmarks.eyeCentres[k];
            // Outer eye surface samples (local, rest), as unit dirs + radius.
            const dirs = [];
            for (let i = sd.shell[0]; i < sd.shell[1]; i++) {
                if (!shellPart.has(asset.sourcePart[i])) continue;
                const x = baked[i * 3] - c.x, y = baked[i * 3 + 1] - c.y, z = baked[i * 3 + 2] - c.z;
                const l = Math.hypot(x, y, z);
                if (l > 1e-4) dirs.push(x / l, y / l, z / l, l);
            }
            if (!dirs.length) return;
            const surface = (x, y, z) => {
                const l = Math.hypot(x, y, z);
                let rad = 0;
                for (let j = 0; j < dirs.length; j += 4) {
                    const d = (dirs[j] * x + dirs[j + 1] * y + dirs[j + 2] * z) / l;
                    if (d > 0.9975) rad = Math.max(rad, dirs[j + 3]);          // within ~4 deg
                }
                return { l, rad };
            };
            // Upper-lid skin in front of the eye, clearly clear of it at rest.
            const lid = [];
            for (let i = 0; i < faceEnd; i++) {
                const x = baked[i * 3] - c.x, y = baked[i * 3 + 1] - c.y, z = baked[i * 3 + 2] - c.z;
                if (z < 0.002 || y < -0.004 || Math.hypot(x, y, z) > 0.02) continue;
                if (!sd.look[i * 3 + 1] && !sd.blink[i * 3 + 1]) continue;
                const s0 = surface(x, y, z);
                if (s0.rad && s0.l - s0.rad > 0.0003) lid.push(i);
            }
            const clearOk = (scale, look, pitch, blink) => {
                const wl = look * (LID_FOLLOW_GAIN - LID_FOLLOW_EASE * look) * scale;
                const cp = Math.cos(pitch), sp = Math.sin(pitch);
                for (const i of lid) {
                    const x = baked[i * 3] - c.x + sd.look[i * 3] * wl + sd.blink[i * 3] * blink;
                    const y = baked[i * 3 + 1] - c.y + sd.look[i * 3 + 1] * wl + sd.blink[i * 3 + 1] * blink;
                    const z = baked[i * 3 + 2] - c.z + sd.look[i * 3 + 2] * wl + sd.blink[i * 3 + 2] * blink;
                    // Into the eye's own frame: undo the downward rotation.
                    const ly = cp * y + sp * z, lz = -sp * y + cp * z;
                    const s1 = surface(x, ly, lz);
                    if (s1.rad && s1.l < s1.rad + 0.00015) return false;
                }
                return true;
            };
            for (const [look, pitch, blink] of poses) {
                if (clearOk(best, look, pitch, blink)) continue;
                let lo = 0.2, hi = best;
                for (let it = 0; it < 7; it++) {
                    const mid = (lo + hi) / 2;
                    if (clearOk(mid, look, pitch, blink)) lo = mid; else hi = mid;
                }
                best = lo;
            }
        });
        return best;
    }

    /** Eye centres/axes, glasses and earring anchors of a baked head (pure). */
    _measureHeadLandmarks(baked) {
        const asset = this.asset;
        const [ir0, ir1] = asset.meta.irisRanges;
        const r = asset.meta.ranges;
        const centre = (a, b) => {
            const c = new THREE.Vector3();
            for (let i = a; i < b; i++) c.x += baked[i * 3], c.y += baked[i * 3 + 1], c.z += baked[i * 3 + 2];
            return c.multiplyScalar(1 / (b - a));
        };
        const eyeCentres = [centre(ir0[0], ir0[1]), centre(ir1[0], ir1[1])];
        // Optical axis: from the eyeball centre through the centre of the flat
        // iris disc (all iris vertices within 1.2 mm of the frontmost one).
        const axes = eyeCentres.map((c, k) => {
            const [a, b] = k === 0 ? ir0 : ir1;
            let maxZ = -Infinity;
            for (let i = a; i < b; i++) maxZ = Math.max(maxZ, baked[i * 3 + 2]);
            const disc = new THREE.Vector3();
            let n = 0;
            for (let i = a; i < b; i++) {
                if (baked[i * 3 + 2] > maxZ - 0.0012) {
                    disc.x += baked[i * 3]; disc.y += baked[i * 3 + 1]; disc.z += baked[i * 3 + 2];
                    n++;
                }
            }
            return disc.multiplyScalar(1 / Math.max(1, n)).sub(c).normalize();
        });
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
        const headInfo = {
            eyeCentres,
            corneaFrontZ,
            templeHalfWidth: Math.max(0.06, templeHalfWidth),
            earTopY,
            earZ: 0.0,
            earlobes: earlobes.length === 2 ? earlobes : null,
            baked,
            skinEnd
        };
        const focusPoint = eyeCentres[0].clone().add(eyeCentres[1]).multiplyScalar(0.5);
        return { eyeCentres, axes, headInfo, focusPoint };
    }

    _frameCamera() {
        const cam = this.camera;
        const aspect = this.width / Math.max(1, this.height);
        cam.aspect = aspect;
        // Broadcast medium close-up on an ~85 mm lens (16 deg vertical on full
        // frame). The lens stays constant; the operator dollies back for
        // narrow frames so the shoulders still fit, keeping perspective.
        const vfov = 16;
        cam.fov = vfov;
        const eyeY = this.focusPoint ? this.focusPoint.y : 0.036;
        let top, bottom;
        if (this.framing) {
            top = this.framing.top;
            bottom = this.framing.bottom;
        } else {
            // Interview close-up: frame height ~0.44 m in wide frames (top of
            // the hair near the top edge, frame bottom at the upper chest, the
            // face ~40% of the frame), so at the usual ~500 px stage skin and
            // features get enough pixels. Tall frames dolly back to keep
            // ~0.36 m of shoulders. Eyes sit on the upper-third line; tall
            // frames keep the extra room below the chin for the lower third.
            const height = THREE.MathUtils.clamp(Math.max(0.44, 0.36 / aspect), 0.44, 0.66);
            top = eyeY + 0.14 + (height - 0.44) * 0.1;
            bottom = top - height;
        }
        const height = top - bottom;
        const dist = height / (2 * Math.tan(THREE.MathUtils.degToRad(vfov / 2)));
        const centreY = (top + bottom) / 2;
        const orbit = this.framing && this.framing.orbit ? THREE.MathUtils.degToRad(this.framing.orbit) : 0;
        // Lens at eye height, aimed at the frame centre (a slight downward tilt).
        cam.position.set(Math.sin(orbit) * (dist + 0.02), eyeY + 0.004, Math.cos(orbit) * (dist + 0.02));
        cam.lookAt(0, centreY, 0.02);
        cam.near = Math.max(0.1, dist - 1.0);
        cam.far = dist + 6;
        cam.updateProjectionMatrix();
        this.cameraBase = cam.position.clone();
        this.cameraTarget = new THREE.Vector3(0, centreY, 0.02);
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
            this._finishStalledJob();
        };
        document.addEventListener('visibilitychange', this._onVisibility);
        if ('IntersectionObserver' in window) {
            this._io = new IntersectionObserver(entries => {
                this._inView = entries.some(e => e.isIntersecting);
                this._wake();
                this._finishStalledJob();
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
        this._gapValid = false;
        this._raf = requestAnimationFrame(this._loop);
    }

    _resize() {
        if (!this.renderer) return;
        const rect = this.container.getBoundingClientRect();
        this.width = Math.max(64, Math.floor(rect.width));
        this.height = Math.max(64, Math.floor(rect.height));
        if (this._scale === undefined) this._scale = 1;
        // Device pixel ratio (capped), limited to a pixel budget for large stages.
        let dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
        const budget = MAX_PIXELS / Math.max(1, this.width * this.height);
        dpr = Math.max(1, Math.min(dpr, Math.sqrt(budget))) * this._scale;
        const canvas = this.renderer.domElement;
        const before = canvas.width + 'x' + canvas.height;
        this.renderer.setPixelRatio(dpr);
        this.renderer.setSize(this.width, this.height, false);
        const w = Math.max(1, Math.round(this.width * dpr));
        const h = Math.max(1, Math.round(this.height * dpr));
        this.post.setSize(w, h);
        if (this.persona) this._frameCamera();
        // Resizing the canvas clears its drawing buffer; ResizeObserver runs
        // before paint, so redraw now instead of presenting a black frame
        // (or a black canvas while the loop is paused or off-screen).
        if (this.ready && this.persona && !this._contextLost && !this.disposed && before !== canvas.width + 'x' + canvas.height) {
            this.renderFrame(0);
        }
    }

    // Hair level of detail: initial tier from a quick capability guess
    // (software / integrated / mobile GPUs start lower); _adaptQuality then
    // moves it. window.__SEIMAS_HEAD3D_HAIR_TIER__ forces a tier (no adaptation).
    _initHairTier() {
        const forced = window.__SEIMAS_HEAD3D_HAIR_TIER__;
        this._hairTierForced = HAIR_TIERS.includes(forced);
        this._hairTierCalm = 0;
        this.setHairTier(this._hairTierForced ? forced : this._guessHairTier());
    }

    _guessHairTier() {
        let gpu = '';
        try {
            const gl = this.renderer.getContext();
            const ext = gl.getExtension('WEBGL_debug_renderer_info');
            gpu = String((ext && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) || gl.getParameter(gl.RENDERER) || '').toLowerCase();
        } catch (error) {
            gpu = '';
        }
        const memory = navigator.deviceMemory || 8;
        const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
        if (/swiftshader|llvmpipe|softpipe|software|basic render/.test(gpu) || memory <= 2) return 'low';
        if (coarse || memory <= 4 || /intel|uhd|iris|mali|adreno|powervr|videocore/.test(gpu)) return 'medium';
        if ((this.renderer.capabilities.maxSamples || 0) < 4) return 'medium';
        return 'high';
    }

    /** Sets the hair quality tier ('high' | 'medium' | 'low'); no rebuild. */
    setHairTier(tier) {
        if (!this.hair || !this.hair.setTier(tier)) return false;
        this.stats.hairTier = tier;
        if (this.ready && this.paused) this.renderFrame(0);
        return true;
    }

    _adaptQuality(ms) {
        const s = this.stats;
        s.avgMs = s.avgMs * 0.95 + ms * 0.05;
        s.frames++;
        if (s.frames % 90 !== 0 || window.__SEIMAS_HEAD3D_FIXED_QUALITY__) return;
        // Slow: resolution down to ~0.85 first, then hair tier, then the rest
        // of the resolution range. Fast: the reverse; the hair tier only steps
        // up after several calm checks (hysteresis).
        const tierIdx = HAIR_TIERS.indexOf(this.hair.tier);
        const canTier = !this._hairTierForced;
        if (s.avgMs > 21) {
            this._hairTierCalm = 0;
            if (this._scale > HAIR_TIER_SCALE + 0.01) {
                this._scale = Math.max(HAIR_TIER_SCALE, this._scale * 0.85);
                this._resize();
            } else if (canTier && tierIdx < HAIR_TIERS.length - 1) {
                this.setHairTier(HAIR_TIERS[tierIdx + 1]);
            } else if (this._scale > MIN_SCALE) {
                this._scale = Math.max(MIN_SCALE, this._scale * 0.85);
                this._resize();
            }
        } else if (s.avgMs < 18) {   // keeping up with a 60 Hz display
            if (this._scale < HAIR_TIER_SCALE - 0.01) {
                this._scale = Math.min(HAIR_TIER_SCALE, this._scale * 1.1);
                this._resize();
            } else if (canTier && tierIdx > 0) {
                this._hairTierCalm = s.avgMs < 15.5 ? this._hairTierCalm + 1 : 0;
                if (this._hairTierCalm >= 3) {
                    this._hairTierCalm = 0;
                    this.setHairTier(HAIR_TIERS[tierIdx - 1]);
                }
            } else if (this._scale < 1) {
                this._scale = Math.min(1, this._scale * 1.1);
                this._resize();
            }
        }
    }

    _loop(now) {
        this._raf = 0;
        if (this.disposed) return;
        if (!this._visible || !this._inView || this._contextLost || this.paused) return;   // resumed by _wake()
        const gap = now - this._lastTime;
        const dt = Math.min(0.1, Math.max(0, gap / 1000));
        this._lastTime = now;
        // Speaker builds run in slices before the frame; a swap renders itself.
        const building = !!(this._job || this._prepJob);
        if (this._pumpJobs()) {
            this._gapValid = false;
            this._raf = requestAnimationFrame(this._loop);
            return;
        }
        const t0 = performance.now();
        this.renderFrame(dt);
        // GPU-bound frames barely show up in JS time, so the frame interval
        // counts too (except after a build slice or a wake, which inflate it).
        const cpuMs = performance.now() - t0;
        this._adaptQuality(this._gapValid ? Math.max(cpuMs, Math.min(100, gap)) : cpuMs);
        this._gapValid = !building;
        this.stats.fps = dt > 0 ? this.stats.fps * 0.9 + (1 / dt) * 0.1 : this.stats.fps;
        this._raf = requestAnimationFrame(this._loop);
    }

    /**
     * Persona layer under the animation: the habitual resting expression
     * (with the mouth part fading out as speech uses the mouth), the upper
     * lip lift that shows the incisors when the jaw opens, and (live frames
     * only) the idle mannerisms. Returns a new blendshape map; the driver's
     * frame is not modified.
     */
    _personaShapes(frame, idle) {
        const src = frame.blendshapes || {};
        const bs = {};
        for (const k in src) bs[k] = +src[k] || 0;
        const p = this.persona;
        const add = (k, v) => { if (v) bs[k] = (bs[k] || 0) + v; };
        const rest = p && p.rest;
        const jaw = bs.jawOpen || 0;
        // Mouth rest tone gives way to articulation (open, rounded or closed lips).
        const mouthFade = 1 - Math.min(1, jaw * 3 + (bs.mouthFunnel || 0) * 2 + (bs.mouthPucker || 0) * 2 + (bs.mouthClose || 0) * 2);
        const side = rest ? Math.max(-1, Math.min(1, rest.side || 0)) : 0;
        add('mouthSmileLeft', RESTING_SMILE + (rest ? rest.smile * (1 + side * 0.4) : 0) * (0.6 + 0.4 * mouthFade));
        add('mouthSmileRight', RESTING_SMILE + (rest ? rest.smile * (1 - side * 0.4) : 0) * (0.6 + 0.4 * mouthFade));
        if (rest) {
            add('browInnerUp', rest.browInnerUp);
            add('browOuterUpLeft', rest.browOuterUp * (1 + side * 0.5));
            add('browOuterUpRight', rest.browOuterUp * (1 - side * 0.5));
            add('browDownLeft', rest.browDown);
            add('browDownRight', rest.browDown);
            add('eyeSquintLeft', rest.squint);
            add('eyeSquintRight', rest.squint);
            add('eyeWideLeft', rest.wide);
            add('eyeWideRight', rest.wide);
            add('cheekSquintLeft', rest.cheekSquint);
            add('cheekSquintRight', rest.cheekSquint);
            add('noseSneerLeft', rest.sneer);
            add('noseSneerRight', rest.sneer);
            add('mouthFrownLeft', rest.frown * mouthFade);
            add('mouthFrownRight', rest.frown * mouthFade);
            add('mouthPressLeft', rest.press * mouthFade);
            add('mouthPressRight', rest.press * mouthFade);
            add('mouthDimpleLeft', rest.dimple * mouthFade);
            add('mouthDimpleRight', rest.dimple * mouthFade);
            add('jawForward', rest.jawForward * mouthFade);
            add('mouthRollLower', rest.lipRoll * mouthFade);
        }
        // The jaw-open shape drags the upper lip down over the incisors (none
        // showed even wide open). Lift it with the jaw, by the persona's
        // incisor display (younger / female faces show more).
        const show = p && typeof p.incisorShow === 'number' ? p.incisorShow : 1.5;
        const lift = Math.min(0.45, jaw * 0.9 * (0.35 + 0.18 * show));
        add('mouthUpperUpLeft', lift * 0.45);
        add('mouthUpperUpRight', lift * 0.45);
        add('mouthShrugUpper', lift * 0.5);
        if (idle) {
            for (const k in idle.shapes) add(k, idle.shapes[k]);
            if (idle.blink) {
                bs.eyeBlinkLeft = Math.max(bs.eyeBlinkLeft || 0, idle.blink);
                bs.eyeBlinkRight = Math.max(bs.eyeBlinkRight || 0, idle.blink);
            }
        }
        for (const k in bs) bs[k] = Math.max(0, Math.min(1, bs[k]));
        return bs;
    }

    _applyFrame(frame, idle = null) {
        const infl = this.influences;
        infl.fill(0);
        const bs = this._personaShapes(frame, idle);
        const jawScale = 0.9;
        // Slight resting upper-lid droop: the source rig's neutral eyes are wide open.
        // Fades as the gaze drops: eyeLookDown already lowers the lids.
        const lookDown = Math.max(+bs.eyeLookDownLeft || 0, +bs.eyeLookDownRight || 0);
        // Younger faces have firmer lids: less droop (older faces keep 0.17).
        const ageT = this.persona ? this.persona.ageT : 0.6;
        const lidDroop = this.persona && this.persona.rest ? this.persona.rest.lidDroop || 0 : 0;
        const lidRest = Math.max(0, 0.11 + 0.07 * Math.min(1, ageT) + lidDroop) * (1 - Math.min(1, lookDown * 1.5));
        // Lids move together (only a trace of per-side difference survives),
        // so expression noise never leaves one eye half-closed.
        const blinkAvg = ((+bs.eyeBlinkLeft || 0) + (+bs.eyeBlinkRight || 0)) * 0.5;
        for (const entry of this.morphMap) {
            let w = +bs[entry.name] || 0;
            if (entry.name === 'eyeLookDownLeft' || entry.name === 'eyeLookDownRight') {
                // The source rig's look-down lid travel assumes a larger eye
                // rotation than the gaze pitch the engine drives (0.5 rad at
                // full weight), so at full weight the lowered lid sinks behind
                // the cornea and the iris shows through it as a dark patch.
                // Ease the lid travel off as the gaze drops.
                w *= (LID_FOLLOW_GAIN - LID_FOLLOW_EASE * Math.min(1, Math.max(0, w))) * (this.lidScale || 1);
            }
            if (entry.name === 'jawOpen' || entry.name === 'mouthClose') w *= jawScale;
            else if (entry.name === 'eyeBlinkLeft' || entry.name === 'eyeBlinkRight') {
                w = blinkAvg + (w - blinkAvg) * 0.2;
                w = lidRest + w * (1 - lidRest);
            }
            for (const idx of entry.indices) infl[idx] = w;
        }
        for (const mesh of [this.headMesh, this.overlayMesh, this.browMesh, this.beardMesh]) {
            if (!mesh || !mesh.morphTargetInfluences) continue;
            const target = mesh.morphTargetInfluences;
            for (let i = 0; i < target.length; i++) target[i] = infl[i];
        }
        this.mouthUniforms.uMouthOpen.value = Math.max(0, (+bs.jawOpen || 0) - (+bs.mouthClose || 0) * 0.8);
        const head = frame.head || {};
        // Idle style: per-person scale of the driver's head and eye motion
        // plus the additive sway / tilt / weight shift / gaze drifts.
        const hs = idle ? idle.headScale : 1, ih = idle ? idle.head : null;
        this.deformUniforms.uHeadEuler.value.set(
            (+head.pitch || 0) * hs + (ih ? ih.pitch : 0),
            (+head.yaw || 0) * hs + (ih ? ih.yaw : 0),
            (+head.roll || 0) * hs + (ih ? ih.roll : 0));
        this.deformUniforms.uHeadOffset.value.set((+head.x || 0) + (ih ? ih.x : 0), (+head.y || 0) + (ih ? ih.y : 0), +head.z || 0);
        // Eye rotation from gaze (eye-in-head); eyeLook* morphs only shape the lids.
        const g0 = frame.gaze || {};
        const gaze = idle ? { yaw: (+g0.yaw || 0) * idle.gazeScale + idle.gaze.yaw, pitch: (+g0.pitch || 0) * idle.gazeScale + idle.gaze.pitch } : g0;
        // Converge on the camera: each eye turns by atan(half IPD / distance).
        const camDist = this.cameraBase ? Math.max(0.5, this.cameraBase.z) : 2;
        const halfIpd = this.headInfo ? Math.abs(this.headInfo.eyeCentres[0].x) : 0.031;
        const conv = Math.atan2(halfIpd, camDist);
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
        // Idle mannerisms only on live frames (lab overrides stay exact).
        const idle = !this.frameOverride && this.idleStyle ? this.idleStyle.update(dt, frame) : null;
        this._applyFrame(frame, idle);
        if (this.wardrobe && this.wardrobe.update) this.wardrobe.update(idle ? { ...frame, head: { ...(frame.head || {}), x: (+(frame.head || {}).x || 0) + idle.head.x } } : frame, this.clock);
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
            this._cancelJob();
            this._discardPrepared();
            this._clearSpeakerObjects();
            this.headGeometry.dispose();
            const mats = new Set();
            Object.values(this.headMaterials).forEach(m => mats.add(m));
            this.hair.dispose();
            mats.add(this.headMesh.customDepthMaterial);
            mats.add(this._hiddenMaterial);
            if (this.chestMaterial) mats.add(this.chestMaterial);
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
            if (!this._contextLost) this.renderer.forceContextLoss();
        }
        if (this.canvas && this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
    }
}
