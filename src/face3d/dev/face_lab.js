// Development harness: renders the 3D head in isolation and exposes hooks
// (window.lab) for automated screenshots. Not imported by the app.
import { HeadRenderer } from '../head_renderer.js';
import { ARKIT_NAMES } from '../head_asset.js';
import * as THREE from 'three';
import { patchHeadMaterial } from '../shader_lib.js';

const params = new URLSearchParams(location.search);
const stage = document.getElementById('stage');
if (params.get('w')) stage.style.width = params.get('w') + 'px';
if (params.get('h')) stage.style.height = params.get('h') + 'px';
window.__SEIMAS_HEAD3D_CAPTURE__ = true;
window.__SEIMAS_HEAD3D_FIXED_QUALITY__ = true;
// Hair quality tier for reproducible shots: ?hair=high|medium|low (default high).
window.__SEIMAS_HEAD3D_HAIR_TIER__ = params.get('hair') || 'high';

const head = new HeadRenderer(stage, { language: 'lt', quality: Number(params.get('q') || 1) });

function neutralFrame() {
    const blendshapes = {};
    for (const n of ARKIT_NAMES) blendshapes[n] = 0;
    return { blendshapes, head: { pitch: 0, yaw: 0, roll: 0, x: 0, y: 0, z: 0 }, gaze: { yaw: 0, pitch: 0 }, speaking: false, amplitude: 0 };
}

window.lab = {
    head,
    // For diagnostic scripts (ID renders with head-deforming materials).
    THREE,
    patchHeadMaterial,
    ready: head.init().then(() => true),
    setSpeaker(info) {
        head.setSpeaker(info, { immediate: true });
        return { persona: head.persona, buildMs: head.lastBuildMs };
    },
    pose(shapes = {}, headPose = {}, gaze = {}) {
        const f = neutralFrame();
        Object.assign(f.blendshapes, shapes);
        Object.assign(f.head, headPose);
        Object.assign(f.gaze, gaze);
        head.frameOverride = f;
    },
    pauseLoop(paused = true) {
        head.paused = paused;
        if (!paused) head._wake();
    },
    live() {
        head.frameOverride = null;
    },
    // Start text-driven speech and advance the animation by `seconds` of
    // simulated time (60 Hz steps) so mid-speech frames are reproducible.
    speakAt(text, seconds) {
        head.frameOverride = null;
        head.speak(text, 1);
        const steps = Math.round(seconds * 60);
        for (let i = 0; i < steps; i++) head.driver.update(1 / 60);
        head.renderFrame(0);
        const f = head.lastFrame;
        return { speaking: f.speaking, jaw: f.blendshapes.jawOpen, funnel: f.blendshapes.mouthFunnel, close: f.blendshapes.mouthClose };
    },
    render(dt = 0.016) {
        head.renderFrame(dt);
    },
    framing(top, bottom, orbit = 0) {
        head.framing = top === undefined ? null : { top, bottom, orbit };
        head._frameCamera();
    },
    // Switch the hair quality tier live (no rebuild); returns the active tier.
    hairTier(tier) {
        if (tier) head.setHairTier(tier);
        return head.hair.tier;
    },
    skinDebug(mode) {
        head.skinUniforms.uSkinDebug.value = mode;
    },
    stats() {
        return { ...head.stats, driver: head.driverKind, scale: head._scale, build: head.lastBuildMs, hairTier: head.hair && head.hair.tier };
    }
};
window.lab.ready.catch(err => {
    document.getElementById('info').textContent = 'init failed: ' + err.message;
    console.error(err);
});
