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
const failed = new Set();

export function neutralPhotoTexture() {
    if (!neutralTexture) {
        neutralTexture = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
        neutralTexture.needsUpdate = true;
    }
    return neutralTexture;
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
            resolve(tex);
        }, undefined, () => {
            failed.add(stem);
            cache.delete(stem);       // retried on a later speaker change
            console.warn('Photo skin detail unavailable, using procedural skin: ' + stem);
            resolve(null);
        });
    });
    cache.set(stem, p);
    while (cache.size > CACHE_LIMIT) {
        const [oldStem, oldPromise] = cache.entries().next().value;
        cache.delete(oldStem);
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
    uniforms.uPhotoReady.value = 0;
    const pending = Promise.all([loadPhoto(choice.a), loadPhoto(choice.b)]).then(([ta, tb]) => {
        if (uniforms.tPhotoA.userData !== token) return false;      // superseded
        if (!ta || !tb) {
            uniforms.tPhotoA.value = neutralPhotoTexture();
            uniforms.tPhotoB.value = neutralPhotoTexture();
            return false;
        }
        uniforms.tPhotoA.value = ta;
        uniforms.tPhotoB.value = tb;
        uniforms.uPhotoMix.value = choice.mix;
        uniforms.uPhotoReady.value = 1;
        return true;
    });
    // Test hook: automated screenshots wait for this before rendering.
    globalThis.__seimasPhotoSkinPending = pending;
    return pending;
}

export function photoSkinFailed() {
    return failed.size > 0;
}
