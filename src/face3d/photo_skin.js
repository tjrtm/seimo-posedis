// Photo-derived skin detail (MakeHuman CC0 skins, re-projected offline onto
// the ICT atlas by tools/face_assets/transfer_photo_skin.py; see CREDITS.md).
// Each map stores only fine structure as a log ratio against its own 3D
// low-pass (0.5 = neutral), so per-persona tone still comes from the
// chromophore model in skin_material.js. Two same-sex base skins are mixed
// per persona; maps load lazily and the procedural look is the fallback.
import * as THREE from 'three';

const ASSET_BASE = '/legacy/face_assets/';

// [file stem, nominal age]; one list per sex, sorted by age.
const BASE_SKINS = {
    female: [['skin_photo_f_young1', 24], ['skin_photo_f_young2', 30], ['skin_photo_f_middle', 47], ['skin_photo_f_old', 70]],
    male: [['skin_photo_m_young1', 24], ['skin_photo_m_young2', 30], ['skin_photo_m_middle', 47], ['skin_photo_m_old', 70]]
};
const CACHE_LIMIT = 4;           // ~11 MB GPU each (2048x1024 + mips)

let neutralTexture = null;
const cache = new Map();         // stem -> Promise<THREE.Texture|null>
const loaded = new Map();        // stem -> THREE.Texture (settled cache entries)
const FADE_MS = 300;
const failed = new Set();
// Shared smear mask (tools/face_assets/build_photo_smear.py): where the
// transfer magnified its source into streaks, the shader fades the detail.
let smearPromise = null;
let smearTexture = null;
let smearSettled = false;
let blackTexture = null;

export function neutralPhotoTexture() {
    if (!neutralTexture) {
        neutralTexture = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
        neutralTexture.needsUpdate = true;
    }
    return neutralTexture;
}

/** 1x1 zero texture: no smear, until the mask has loaded. */
export function neutralSmearTexture() {
    if (!blackTexture) {
        blackTexture = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
        blackTexture.needsUpdate = true;
    }
    return blackTexture;
}

function loadSmear() {
    if (!smearPromise) {
        smearPromise = new Promise(resolve => {
            new THREE.TextureLoader().load(ASSET_BASE + 'skin_photo_smear.png', tex => {
                tex.colorSpace = THREE.NoColorSpace;
                smearTexture = tex;
                smearSettled = true;
                resolve(tex);
            }, undefined, () => { smearSettled = true; resolve(null); });
        });
    }
    return smearPromise;
}

/**
 * Seeded choice of two base skins of the persona's sex around its age and
 * their mix weight. Deterministic per persona; no mirroring (identities and
 * the transferred detail are asymmetric).
 */
export function photoSkinChoice(persona) {
    const list = persona.female ? BASE_SKINS.female : BASE_SKINS.male;
    const age = persona.age || 45;
    const seed = persona.skin && persona.skin.spotOffset ? persona.skin.spotOffset[0] : 0.5;
    let k = 0;
    while (k < list.length - 2 && age > list[k + 1][1]) k++;
    let a = list[k], b = list[k + 1];
    // The two young skins are alternatives, not an age step: pick one by seed.
    if (k === 0 && age <= list[1][1]) {
        a = seed < 0.5 ? list[0] : list[1];
        b = seed < 0.5 ? list[1] : list[0];
        return { a: a[0], b: b[0], mix: 0.15 + 0.2 * ((seed * 7.31) % 1) };
    }
    const t = Math.min(1, Math.max(0, (age - a[1]) / (b[1] - a[1])));
    // Seeded jitter so same-age personas still differ.
    const mix = Math.min(0.9, Math.max(0.1, t + (((seed * 13.7) % 1) - 0.5) * 0.3));
    return { a: a[0], b: b[0], mix };
}

function loadPhoto(stem) {
    if (failed.has(stem)) return Promise.resolve(null);    // no retry storm
    if (cache.has(stem)) {
        const p = cache.get(stem);
        cache.delete(stem);
        cache.set(stem, p);       // LRU order
        return p;
    }
    const p = new Promise(resolve => {
        new THREE.TextureLoader().load(ASSET_BASE + stem + '.jpg', tex => {
            tex.colorSpace = THREE.NoColorSpace;
            tex.anisotropy = 8;
            if (cache.get(stem) === p) loaded.set(stem, tex);
            resolve(tex);
        }, undefined, () => {
            if (!failed.size) console.warn('Photo skin detail unavailable, using procedural skin: ' + stem);
            failed.add(stem);         // one warning per session; not retried
            cache.delete(stem);
            resolve(null);
        });
    });
    cache.set(stem, p);
    while (cache.size > CACHE_LIMIT) {
        const [oldStem, oldPromise] = cache.entries().next().value;
        cache.delete(oldStem);
        loaded.delete(oldStem);
        oldPromise.then(tex => { if (tex) tex.dispose(); });
    }
    return p;
}

/**
 * Point the skin uniforms at the persona's photo detail maps. Until both
 * load (or if either fails) the material renders the procedural skin.
 * Returns a promise that settles once the maps are in place.
 */
export function applyPhotoSkin(uniforms, persona) {
    if (!uniforms.tPhotoA) return Promise.resolve(false);
    const choice = photoSkinChoice(persona);
    const token = {};
    uniforms.tPhotoA.userData = token;
    const show = (ta, tb) => {
        uniforms.tPhotoA.value = ta;
        uniforms.tPhotoB.value = tb;
        uniforms.uPhotoMix.value = choice.mix;
    };
    const pa = loadPhoto(choice.a), pb = loadPhoto(choice.b);
    const ps = loadSmear();
    if (uniforms.tPhotoSmear) {
        if (smearTexture) uniforms.tPhotoSmear.value = smearTexture;
        else ps.then(tex => { if (tex) uniforms.tPhotoSmear.value = tex; });
    }
    // Cached maps go in with the new face itself (no procedural frame).
    if (loaded.has(choice.a) && loaded.has(choice.b) && smearSettled) {
        show(loaded.get(choice.a), loaded.get(choice.b));
        uniforms.uPhotoReady.value = 1;
        globalThis.__seimasPhotoSkinPending = Promise.resolve(true);
        return globalThis.__seimasPhotoSkinPending;
    }
    uniforms.uPhotoReady.value = 0;
    const started = performance.now();
    const pending = Promise.all([pa, pb, ps]).then(([ta, tb]) => {
        if (uniforms.tPhotoA.userData !== token) return false;      // superseded
        if (!ta || !tb) {
            uniforms.tPhotoA.value = neutralPhotoTexture();
            uniforms.tPhotoB.value = neutralPhotoTexture();
            return false;
        }
        show(ta, tb);
        // Maps that arrive once the face is on screen fade in instead of
        // popping (captures take them at full strength straight away).
        if (globalThis.__SEIMAS_HEAD3D_CAPTURE__ || performance.now() - started < 50 || typeof requestAnimationFrame !== 'function') {
            uniforms.uPhotoReady.value = 1;
        } else {
            const t0 = performance.now();
            const step = () => {
                if (uniforms.tPhotoA.userData !== token) return;
                uniforms.uPhotoReady.value = Math.min(1, (performance.now() - t0) / FADE_MS);
                if (uniforms.uPhotoReady.value < 1) requestAnimationFrame(step);
            };
            requestAnimationFrame(step);
        }
        return true;
    });
    // Test hook: automated screenshots wait for this before rendering.
    globalThis.__seimasPhotoSkinPending = pending;
    return pending;
}

export function photoSkinFailed() {
    return failed.size > 0;
}
