/**
 * face_animation_engine.js — animation "brain" for the 3D talking head.
 *
 * Produces one frame of ARKit-52 blendshape weights + head pose + eye gaze per
 * rendered frame. Vanilla JS, no dependencies, no network access. Exposes
 * `window.SeimasFaceAnimationEngine` (and `module.exports` for Node tests).
 *
 *   const engine = new SeimasFaceAnimationEngine({ language: 'lt' });
 *   engine.setPersona({ seed: 'Vardas Pavardė', energy: 0.6, tone, personality });
 *   engine.attachAudioElement(audioEl, text, { language: 'lt' });
 *   const frame = engine.update(dtSeconds);
 *
 * Pipeline (per utterance):
 *   text → normalisation (numbers, acronyms) → rule-based G2P (Lithuanian /
 *   English) → phone segments with estimated durations, stress, phrase pauses
 *   and prosodic events → time-mapped to the <audio> element's media clock →
 *   Cohen–Massaro style dominance blending per articulator group (jaw / lips /
 *   tongue) + hard lip-closure constraints for bilabials and labiodentals →
 *   critically damped springs → ARKit channels.
 *
 * Live audio (Web Audio AnalyserNode) corrects the text track: silence gating,
 * loudness-scaled jaw, formant-band vowel bias, re-alignment of the text track
 * at speech onsets after pauses, and audio-only visemes when no text is given.
 *
 * Coordinate conventions (three.js Object3D Euler, head facing +Z):
 *   head.pitch  = rotation.x  (+ = chin down / nod)
 *   head.yaw    = rotation.y  (+ = turn towards the character's left = viewer's right)
 *   head.roll   = rotation.z  (+ = tilt, character's left ear up)
 *   head.x/y/z  = translation offsets in metres relative to rest pose
 *   gaze.yaw/pitch = eye-in-head rotation with the same sign convention
 *                    (+yaw = character's left, +pitch = looking down).
 * The eyeLook* blendshapes encode the same gaze; a renderer should use EITHER
 * eye bone rotation from `gaze` OR the eyeLook* morphs, not both.
 */
(function (root, factory) {
    'use strict';
    const api = factory(root);
    if (typeof module === 'object' && module && typeof module.exports === 'object') {
        module.exports = api;
    }
    if (root && typeof root === 'object') {
        root.SeimasFaceAnimationEngine = api;
    }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function (root) {
    'use strict';

    // ------------------------------------------------------------------
    // ARKit channel table
    // ------------------------------------------------------------------
    const ARKIT_NAMES = [
        'eyeBlinkLeft', 'eyeLookDownLeft', 'eyeLookInLeft', 'eyeLookOutLeft', 'eyeLookUpLeft', 'eyeSquintLeft', 'eyeWideLeft',
        'eyeBlinkRight', 'eyeLookDownRight', 'eyeLookInRight', 'eyeLookOutRight', 'eyeLookUpRight', 'eyeSquintRight', 'eyeWideRight',
        'jawForward', 'jawLeft', 'jawRight', 'jawOpen',
        'mouthClose', 'mouthFunnel', 'mouthPucker', 'mouthLeft', 'mouthRight',
        'mouthSmileLeft', 'mouthSmileRight', 'mouthFrownLeft', 'mouthFrownRight',
        'mouthDimpleLeft', 'mouthDimpleRight', 'mouthStretchLeft', 'mouthStretchRight',
        'mouthRollLower', 'mouthRollUpper', 'mouthShrugLower', 'mouthShrugUpper',
        'mouthPressLeft', 'mouthPressRight', 'mouthLowerDownLeft', 'mouthLowerDownRight',
        'mouthUpperUpLeft', 'mouthUpperUpRight',
        'browDownLeft', 'browDownRight', 'browInnerUp', 'browOuterUpLeft', 'browOuterUpRight',
        'cheekPuff', 'cheekSquintLeft', 'cheekSquintRight', 'noseSneerLeft', 'noseSneerRight', 'tongueOut'
    ];
    const N_ARKIT = ARKIT_NAMES.length;
    const K = {};
    ARKIT_NAMES.forEach((name, i) => { K[name] = i; });

    // Eye rotation (radians) that corresponds to a full-strength eyeLook* shape.
    const EYE_LOOK_RANGE = { horizontal: 0.6, up: 0.45, down: 0.5 };
    // Vestibulo-ocular reflex gain: fraction of head rotation the eyes cancel.
    const VOR_GAIN = 0.92;

    // ------------------------------------------------------------------
    // Small math helpers (allocation-free)
    // ------------------------------------------------------------------
    function clamp(v, lo, hi) { return v >= lo ? (v <= hi ? v : hi) : lo; } // NaN → lo
    function clamp01(v) { return v >= 0 ? (v <= 1 ? v : 1) : 0; }
    function finite(v, fallback) { return (typeof v === 'number' && isFinite(v)) ? v : fallback; }
    function smoothstep(e0, e1, x) {
        const t = clamp((x - e0) / (e1 - e0), 0, 1);
        return t * t * (3 - 2 * t);
    }
    function expK(dt, tau) { return tau > 0 ? 1 - Math.exp(-dt / tau) : 1; }
    function minJerk(u) {
        const t = clamp01(u);
        return t * t * t * (10 + t * (-15 + 6 * t));
    }

    /** Exact critically damped spring step (frame-rate independent, unconditionally stable). */
    function springTo(pos, vel, i, target, omega, dt) {
        const x = pos[i] - target;
        const v = vel[i];
        const e = Math.exp(-omega * dt);
        const tmp = (v + omega * x) * dt;
        vel[i] = (v - omega * tmp) * e;
        pos[i] = target + (x + tmp) * e;
    }

    function hashString(str) {
        const s = String(str);
        let h1 = 0xdeadbeef;
        let h2 = 0x41c6ce57;
        for (let i = 0; i < s.length; i++) {
            const ch = s.charCodeAt(i);
            h1 = Math.imul(h1 ^ ch, 2654435761);
            h2 = Math.imul(h2 ^ ch, 1597334677);
        }
        h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
        h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
        return (h1 ^ h2) >>> 0;
    }

    /** Seeded PRNG (mulberry32). All stochastic behaviour goes through these. */
    class Rng {
        constructor(seed) { this.s = (seed >>> 0) || 0x9e3779b9; }
        next() {
            let t = (this.s = (this.s + 0x6D2B79F5) >>> 0);
            t = Math.imul(t ^ (t >>> 15), t | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        }
        range(a, b) { return a + (b - a) * this.next(); }
        chance(p) { return this.next() < p; }
        sign() { return this.next() < 0.5 ? -1 : 1; }
        exp(mean) { return -Math.log(1 - this.next() * 0.999999) * mean; }
    }

    /** 1D gradient noise in roughly [-1, 1], seeded. */
    class Noise1D {
        constructor(rng) {
            this.g = new Float32Array(512);
            for (let i = 0; i < 256; i++) {
                this.g[i] = rng.next() * 2 - 1;
                this.g[i + 256] = this.g[i];
            }
        }
        at(x) {
            const xi = Math.floor(x);
            const f = x - xi;
            const i = xi & 255;
            const a = this.g[i] * f;
            const b = this.g[i + 1] * (f - 1);
            const u = f * f * f * (f * (f * 6 - 15) + 10);
            return (a + (b - a) * u) * 2;
        }
        /** Two-octave fractal noise. */
        fbm(x) { return this.at(x) * 0.7 + this.at(x * 2.13 + 17.7) * 0.3; }
    }

    // ------------------------------------------------------------------
    // Articulation parameter space (symmetric), expanded to ARKit later.
    // ------------------------------------------------------------------
    const A_JAW = 0, A_FUNNEL = 1, A_PUCKER = 2, A_SMILE = 3, A_STRETCH = 4, A_ROLL_LO = 5, A_ROLL_UP = 6,
        A_SHRUG_LO = 7, A_SHRUG_UP = 8, A_PRESS = 9, A_LOWER_DOWN = 10, A_UPPER_UP = 11, A_CHEEK_PUFF = 12,
        A_TONGUE = 13, A_JAW_FWD = 14;
    const N_ART = 15;
    const ART_KEYS = ['jaw', 'funnel', 'pucker', 'smile', 'stretch', 'rollLower', 'rollUpper', 'shrugLower',
        'shrugUpper', 'press', 'lowerDown', 'upperUp', 'cheekPuff', 'tongue', 'jawForward'];
    const GROUP_JAW = new Int8Array([A_JAW, A_JAW_FWD]);
    const GROUP_TONGUE = new Int8Array([A_TONGUE]);
    const GROUP_LIPS = new Int8Array([A_FUNNEL, A_PUCKER, A_SMILE, A_STRETCH, A_ROLL_LO, A_ROLL_UP, A_SHRUG_LO,
        A_SHRUG_UP, A_PRESS, A_LOWER_DOWN, A_UPPER_UP, A_CHEEK_PUFF]);
    // Spring stiffness (rad/s) per articulator: lips fast, jaw heavier, tongue fast.
    const ART_OMEGA = new Float32Array(N_ART).fill(55);
    ART_OMEGA[A_JAW] = 42;
    ART_OMEGA[A_JAW_FWD] = 30;
    ART_OMEGA[A_TONGUE] = 60;
    ART_OMEGA[A_CHEEK_PUFF] = 40;
    // Look-ahead (s) that compensates the spring lag (≈ 2/omega) per group.
    const LEAD_JAW = 0.04, LEAD_LIPS = 0.03, LEAD_TONGUE = 0.025, LEAD_SEAL = 0.02;

    /**
     * Viseme targets (Oculus/MS-style set) in articulation space. Tuned so that
     * on a typical ARKit head: bilabials seal (handled by the closure
     * constraint), F/V tuck the lower lip under the upper teeth, rounded vowels
     * funnel/pucker, spread vowels stretch, and jaw opening follows vowel height.
     */
    const VISEME_DEFS = {
        sil: {},
        PP: { jaw: 0.10, press: 0.42, rollLower: 0.12, rollUpper: 0.10, shrugLower: 0.10, cheekPuff: 0.06 },
        FF: { jaw: 0.09, rollLower: 0.42, upperUp: 0.22, shrugUpper: 0.06, stretch: 0.08, jawForward: 0.06 },
        TH: { jaw: 0.16, tongue: 0.45, upperUp: 0.10, stretch: 0.10, lowerDown: 0.10 },
        DD: { jaw: 0.15, stretch: 0.14, upperUp: 0.08, lowerDown: 0.14 },
        kk: { jaw: 0.21, stretch: 0.12, lowerDown: 0.12 },
        CH: { jaw: 0.11, funnel: 0.48, pucker: 0.22, upperUp: 0.26, lowerDown: 0.22, shrugUpper: 0.10, jawForward: 0.05 },
        SS: { jaw: 0.06, stretch: 0.30, smile: 0.14, upperUp: 0.16, lowerDown: 0.16, jawForward: 0.04 },
        nn: { jaw: 0.13, stretch: 0.08, lowerDown: 0.08, upperUp: 0.04 },
        RR: { jaw: 0.14, funnel: 0.24, pucker: 0.10, lowerDown: 0.08 },
        aa: { jaw: 0.50, lowerDown: 0.36, upperUp: 0.12, stretch: 0.10, funnel: 0.04 },
        E: { jaw: 0.32, stretch: 0.32, smile: 0.14, lowerDown: 0.26, upperUp: 0.16 },
        I: { jaw: 0.14, stretch: 0.44, smile: 0.28, upperUp: 0.16, lowerDown: 0.14 },
        O: { jaw: 0.34, funnel: 0.58, pucker: 0.24, lowerDown: 0.10 },
        U: { jaw: 0.14, pucker: 0.72, funnel: 0.36 }
    };
    const VISEMES = {};
    Object.keys(VISEME_DEFS).forEach(name => {
        const pose = new Float32Array(N_ART);
        const def = VISEME_DEFS[name];
        Object.keys(def).forEach(key => { pose[ART_KEYS.indexOf(key)] = def[key]; });
        VISEMES[name] = pose;
    });

    /**
     * Dominance parameters (Cohen–Massaro): per articulator group magnitude and
     * the anticipatory/carry-over decay constants in seconds.
     */
    const DOMINANCE = {
        vowel: { lips: 0.55, jaw: 1.0, tongue: 0.3, ant: 0.085, carry: 0.07 },
        vowelRound: { lips: 1.0, jaw: 1.0, tongue: 0.3, ant: 0.13, carry: 0.08 },
        bilabial: { lips: 1.4, jaw: 0.8, tongue: 0.1, ant: 0.05, carry: 0.04 },
        labiodental: { lips: 1.3, jaw: 0.7, tongue: 0.1, ant: 0.05, carry: 0.04 },
        dental: { lips: 0.35, jaw: 0.6, tongue: 1.5, ant: 0.05, carry: 0.04 },
        alveolar: { lips: 0.25, jaw: 0.7, tongue: 0.8, ant: 0.05, carry: 0.04 },
        sibilant: { lips: 0.6, jaw: 1.0, tongue: 0.6, ant: 0.05, carry: 0.045 },
        postalveolar: { lips: 1.1, jaw: 0.8, tongue: 0.6, ant: 0.07, carry: 0.05 },
        velar: { lips: 0.12, jaw: 0.55, tongue: 0.4, ant: 0.05, carry: 0.04 },
        glottal: { lips: 0.03, jaw: 0.08, tongue: 0.03, ant: 0.04, carry: 0.03 },
        rhotic: { lips: 0.45, jaw: 0.55, tongue: 0.5, ant: 0.05, carry: 0.04 },
        semiJ: { lips: 0.6, jaw: 0.45, tongue: 0.5, ant: 0.05, carry: 0.04 },
        semiW: { lips: 1.2, jaw: 0.35, tongue: 0.2, ant: 0.08, carry: 0.05 },
        pause: { lips: 0.9, jaw: 1.1, tongue: 0.5, ant: 0.07, carry: 0.06 }
    };

    /**
     * Phone inventory: viseme mix, dominance class, nominal duration (s) at
     * normal TTS speed, and articulatory constraint (seal = bilabial closure,
     * tuck = labiodental contact).
     */
    const PHONE_DEFS = {
        // vowels
        a: { mix: { aa: 1 }, cls: 'vowel', dur: 0.075 },
        aa: { mix: { aa: 1.06 }, cls: 'vowel', dur: 0.125 },
        ae: { mix: { E: 0.5, aa: 0.55 }, cls: 'vowel', dur: 0.08 },
        aee: { mix: { E: 0.5, aa: 0.6 }, cls: 'vowel', dur: 0.13 },
        eh: { mix: { E: 1 }, cls: 'vowel', dur: 0.07 },
        ee: { mix: { E: 0.75, I: 0.3 }, cls: 'vowel', dur: 0.125 },
        i: { mix: { I: 1 }, cls: 'vowel', dur: 0.06 },
        ii: { mix: { I: 1.05 }, cls: 'vowel', dur: 0.115 },
        o: { mix: { O: 1 }, cls: 'vowelRound', dur: 0.115 },
        oh: { mix: { O: 0.6, aa: 0.45 }, cls: 'vowelRound', dur: 0.08 },
        u: { mix: { U: 0.9 }, cls: 'vowelRound', dur: 0.065 },
        uu: { mix: { U: 1.05 }, cls: 'vowelRound', dur: 0.115 },
        ah: { mix: { aa: 0.75, E: 0.15 }, cls: 'vowel', dur: 0.07 },
        er: { mix: { RR: 0.8, E: 0.3 }, cls: 'vowelRound', dur: 0.1 },
        ax: { mix: { E: 0.35, aa: 0.35 }, cls: 'vowel', dur: 0.05 },
        // consonants
        p: { mix: { PP: 1 }, cls: 'bilabial', dur: 0.075, seal: 1 },
        b: { mix: { PP: 1 }, cls: 'bilabial', dur: 0.06, seal: 1 },
        m: { mix: { PP: 0.9 }, cls: 'bilabial', dur: 0.065, seal: 1 },
        f: { mix: { FF: 1 }, cls: 'labiodental', dur: 0.085, tuck: 1 },
        v: { mix: { FF: 0.9 }, cls: 'labiodental', dur: 0.06, tuck: 1 },
        th: { mix: { TH: 1 }, cls: 'dental', dur: 0.08 },
        dh: { mix: { TH: 0.9 }, cls: 'dental', dur: 0.05 },
        t: { mix: { DD: 1 }, cls: 'alveolar', dur: 0.065 },
        d: { mix: { DD: 1 }, cls: 'alveolar', dur: 0.055 },
        n: { mix: { nn: 1 }, cls: 'alveolar', dur: 0.06 },
        l: { mix: { nn: 0.6, DD: 0.4 }, cls: 'alveolar', dur: 0.06 },
        r: { mix: { RR: 1 }, cls: 'rhotic', dur: 0.055 },
        rl: { mix: { RR: 0.55, DD: 0.45 }, cls: 'rhotic', dur: 0.055 },
        s: { mix: { SS: 1 }, cls: 'sibilant', dur: 0.09 },
        z: { mix: { SS: 1 }, cls: 'sibilant', dur: 0.07 },
        ts: { mix: { SS: 0.8, DD: 0.2 }, cls: 'sibilant', dur: 0.09 },
        dz: { mix: { SS: 0.85, DD: 0.15 }, cls: 'sibilant', dur: 0.08 },
        sh: { mix: { CH: 1 }, cls: 'postalveolar', dur: 0.095 },
        zh: { mix: { CH: 1 }, cls: 'postalveolar', dur: 0.075 },
        ch: { mix: { CH: 1 }, cls: 'postalveolar', dur: 0.1 },
        dzh: { mix: { CH: 1 }, cls: 'postalveolar', dur: 0.085 },
        k: { mix: { kk: 1 }, cls: 'velar', dur: 0.07 },
        g: { mix: { kk: 1 }, cls: 'velar', dur: 0.06 },
        x: { mix: { kk: 0.8 }, cls: 'velar', dur: 0.08 },
        h: { mix: { kk: 0.3 }, cls: 'glottal', dur: 0.05 },
        ng: { mix: { nn: 0.4, kk: 0.6 }, cls: 'velar', dur: 0.06 },
        j: { mix: { I: 0.7 }, cls: 'semiJ', dur: 0.05 },
        w: { mix: { U: 0.85 }, cls: 'semiW', dur: 0.05 }
    };
    const PHONES = {};
    function mixPose(mix, out) {
        Object.keys(mix).forEach(vis => {
            const pose = VISEMES[vis];
            for (let c = 0; c < N_ART; c++) out[c] += pose[c] * mix[vis];
        });
        return out;
    }
    Object.keys(PHONE_DEFS).forEach(name => {
        const def = PHONE_DEFS[name];
        const pose = mixPose(def.mix, new Float32Array(N_ART));
        // Palatalised variant (Lithuanian soft consonants): slight lip spread.
        const pal = new Float32Array(pose);
        for (let c = 0; c < N_ART; c++) pal[c] = pal[c] * 0.8 + VISEMES.I[c] * 0.2 * (c === A_JAW ? 0.5 : 1);
        PHONES[name] = {
            name, pose, palPose: pal, dom: DOMINANCE[def.cls], cls: def.cls, dur: def.dur,
            vowel: def.cls === 'vowel' || def.cls === 'vowelRound',
            seal: def.seal || 0, tuck: def.tuck || 0
        };
    });
    const LONG_VOWELS = { aa: 1, aee: 1, ee: 1, ii: 1, o: 1, uu: 1, er: 1 };

    // ------------------------------------------------------------------
    // Text normalisation
    // ------------------------------------------------------------------
    const LT_ONES = ['nulis', 'vienas', 'du', 'trys', 'keturi', 'penki', 'šeši', 'septyni', 'aštuoni', 'devyni'];
    const LT_TEENS = ['dešimt', 'vienuolika', 'dvylika', 'trylika', 'keturiolika', 'penkiolika', 'šešiolika',
        'septyniolika', 'aštuoniolika', 'devyniolika'];
    const LT_TENS = ['', '', 'dvidešimt', 'trisdešimt', 'keturiasdešimt', 'penkiasdešimt', 'šešiasdešimt',
        'septyniasdešimt', 'aštuoniasdešimt', 'devyniasdešimt'];
    const EN_ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
    const EN_TEENS = ['ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen',
        'eighteen', 'nineteen'];
    const EN_TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

    function below1000(n, out, lang) {
        const h = Math.floor(n / 100);
        const r = n % 100;
        const ones = lang === 'lt' ? LT_ONES : EN_ONES;
        if (h) {
            if (lang === 'lt') {
                if (h > 1) out.push(ones[h]);
                out.push(h === 1 ? 'šimtas' : 'šimtai');
            } else {
                out.push(ones[h], 'hundred');
            }
        }
        if (r >= 20) {
            out.push((lang === 'lt' ? LT_TENS : EN_TENS)[Math.floor(r / 10)]);
            if (r % 10) out.push(ones[r % 10]);
        } else if (r >= 10) {
            out.push((lang === 'lt' ? LT_TEENS : EN_TEENS)[r - 10]);
        } else if (r > 0) {
            out.push(ones[r]);
        }
    }

    function ltScaleWord(n, forms) {
        const r100 = n % 100;
        const r10 = n % 10;
        if (r10 === 0 || (r100 >= 11 && r100 <= 19)) return forms[2];
        return r10 === 1 ? forms[0] : forms[1];
    }

    function numberToWords(n, lang) {
        if (!(n >= 0) || n > 999999999) return null;
        if (n === 0) return lang === 'lt' ? 'nulis' : 'zero';
        const out = [];
        const mil = Math.floor(n / 1e6);
        const th = Math.floor(n / 1000) % 1000;
        const rest = n % 1000;
        if (mil) {
            if (lang === 'lt') {
                if (mil > 1) below1000(mil, out, lang);
                out.push(ltScaleWord(mil, ['milijonas', 'milijonai', 'milijonų']));
            } else {
                below1000(mil, out, lang);
                out.push('million');
            }
        }
        if (th) {
            if (lang === 'lt') {
                if (th > 1) below1000(th, out, lang);
                out.push(ltScaleWord(th, ['tūkstantis', 'tūkstančiai', 'tūkstančių']));
            } else {
                below1000(th, out, lang);
                out.push('thousand');
            }
        }
        below1000(rest, out, lang);
        return out.join(' ');
    }

    const LT_LETTER_NAMES = {
        a: 'a', b: 'bė', c: 'cė', č: 'čė', d: 'dė', e: 'e', ę: 'ę', ė: 'ė', f: 'ef', g: 'gė', h: 'ha', i: 'i',
        į: 'į', y: 'y', j: 'jot', k: 'ka', l: 'el', m: 'em', n: 'en', o: 'o', p: 'pė', q: 'ku', r: 'er', s: 'es',
        š: 'eš', t: 'tė', u: 'u', ų: 'ų', ū: 'ū', v: 'vė', w: 'dviguba vė', x: 'iks', z: 'zė', ž: 'žė'
    };
    const EN_LETTER_NAMES = {
        a: 'ay', b: 'bee', c: 'see', d: 'dee', e: 'ee', f: 'ef', g: 'jee', h: 'aych', i: 'eye', j: 'jay',
        k: 'kay', l: 'el', m: 'em', n: 'en', o: 'oh', p: 'pee', q: 'kyoo', r: 'ar', s: 'es', t: 'tee',
        u: 'yoo', v: 'vee', w: 'dubbelyoo', x: 'eks', y: 'why', z: 'zee'
    };
    const ALL_VOWEL_RE = /[aąeęėiįyouųū]/i;

    /**
     * Tokenise into phrases: [{ words: [{ text, emph }], end: punctuation }].
     * Numbers are expanded to words, short all-caps acronyms are spelled out.
     */
    function tokenize(text, lang) {
        const src = String(text || '')
            .replace(/\.\.\./g, '…')
            .replace(/\s[-–—]\s/g, ' – ');
        const re = /[\p{L}\p{M}'’]+|\d+(?:[.,]\d+)?|[.,!?;:…—–()\n%&]/gu;
        const phrases = [];
        let words = [];
        const pushWord = (w, emph) => { if (w) words.push({ text: w, emph: !!emph }); };
        const flush = (end) => {
            if (words.length || end) phrases.push({ words, end: end || '' });
            words = [];
        };
        let m;
        while ((m = re.exec(src)) !== null) {
            const tok = m[0];
            if (/^\d/.test(tok)) {
                const parts = tok.split(/[.,]/);
                parts.forEach((part, idx) => {
                    if (idx > 0) pushWord(lang === 'lt' ? 'kablelis' : 'point', false);
                    const n = parseInt(part, 10);
                    const spoken = part.length > 4 && idx > 0 ? null : numberToWords(n, lang);
                    if (spoken) {
                        spoken.split(' ').forEach(w => pushWord(w, false));
                    } else {
                        part.split('').forEach(d => pushWord((lang === 'lt' ? LT_ONES : EN_ONES)[+d], false));
                    }
                });
                continue;
            }
            if (/^[\p{L}\p{M}'’]+$/u.test(tok)) {
                const lower = tok.toLowerCase();
                const isCaps = tok.length > 1 && tok === tok.toUpperCase() && tok !== lower;
                if (isCaps && (tok.length <= 3 || !ALL_VOWEL_RE.test(tok))) {
                    const names = lang === 'lt' ? LT_LETTER_NAMES : EN_LETTER_NAMES;
                    lower.split('').forEach(ch => {
                        const name = names[ch];
                        if (name) name.split(' ').forEach(w => pushWord(w, false));
                    });
                } else {
                    pushWord(lower.replace(/['’]/g, ''), isCaps && tok.length > 3);
                }
                continue;
            }
            if (tok === '%') { pushWord(lang === 'lt' ? 'procentų' : 'percent', false); continue; }
            if (tok === '&') { pushWord(lang === 'lt' ? 'ir' : 'and', false); continue; }
            flush(tok);
        }
        flush('');
        return phrases.filter(p => p.words.length || p.end);
    }

    // ------------------------------------------------------------------
    // Lithuanian grapheme-to-phoneme (orthography is close to phonemic)
    // ------------------------------------------------------------------
    const LT_VOWEL_LETTERS = 'aąeęėiįyouųū';
    const LT_VOWEL_PHONE = { a: 'a', ą: 'aa', e: 'ae', ę: 'aee', ė: 'ee', i: 'i', į: 'ii', y: 'ii', o: 'o', u: 'u', ų: 'uu', ū: 'uu' };
    const LT_DIPHTHONGS = { ai: ['a', 'i'], au: ['a', 'u'], ei: ['ae', 'i'], ui: ['u', 'i'], uo: ['u', 'o'], ie: ['i', 'ae'] };
    const LT_CONSONANTS = {
        b: ['b'], c: ['ts'], č: ['ch'], d: ['d'], f: ['f'], g: ['g'], h: ['h'], j: ['j'], k: ['k'], l: ['l'],
        m: ['m'], n: ['n'], p: ['p'], q: ['k'], r: ['rl'], s: ['s'], š: ['sh'], t: ['t'], v: ['v'], w: ['v'],
        x: ['k', 's'], z: ['z'], ž: ['zh']
    };
    const LT_PALATALISING_NEXT = 'aąouųū';

    function g2pLt(word) {
        const out = [];
        const w = word;
        const isV = ch => ch !== undefined && LT_VOWEL_LETTERS.indexOf(ch) !== -1;
        let i = 0;
        while (i < w.length) {
            const c = w[i];
            const n = w[i + 1];
            if (c === 'd' && n === 'ž') { out.push({ ph: 'dzh' }); i += 2; continue; }
            if (c === 'd' && n === 'z') { out.push({ ph: 'dz' }); i += 2; continue; }
            if (c === 'c' && n === 'h') { out.push({ ph: 'x' }); i += 2; continue; }
            if (isV(c)) {
                // "i" between a consonant and a back vowel only marks palatalisation.
                if (c === 'i' && i > 0 && !isV(w[i - 1]) && n !== undefined && LT_PALATALISING_NEXT.indexOf(n) !== -1) {
                    if (out.length) out[out.length - 1].pal = true;
                    i += 1;
                    continue;
                }
                const di = LT_DIPHTHONGS[c + (n || '')];
                if (di) {
                    out.push({ ph: di[0], durScale: 0.62, diph: true });
                    out.push({ ph: di[1], durScale: 0.55, diph: true });
                    i += 2;
                    continue;
                }
                out.push({ ph: LT_VOWEL_PHONE[c] });
                i += 1;
                continue;
            }
            const cons = LT_CONSONANTS[c];
            if (cons) {
                // n before a velar is velar [ŋ]; double letters collapse.
                if (c === 'n' && (n === 'k' || n === 'g')) {
                    out.push({ ph: 'ng' });
                } else if (!(out.length && i > 0 && w[i - 1] === c)) {
                    for (let k = 0; k < cons.length; k++) out.push({ ph: cons[k] });
                }
            }
            i += 1;
        }
        return out;
    }

    // ------------------------------------------------------------------
    // English grapheme-to-phoneme (letter-to-sound rules + exceptions)
    // ------------------------------------------------------------------
    const EN_EXCEPTIONS = {
        the: 'dh ax', a: 'ax', an: 'ae n', of: 'ax v', to: 't uu', and: 'ae n d', you: 'j uu', i: 'a ii',
        is: 'i z', was: 'w oh z', are: 'aa r', one: 'w ah n', two: 't uu', four: 'f o r', eight: 'ee t',
        who: 'h uu', what: 'w oh t', where: 'w eh r', there: 'dh eh r', their: 'dh eh r', they: 'dh ee i',
        we: 'w ii', he: 'h ii', she: 'sh ii', be: 'b ii', me: 'm ii', do: 'd uu', does: 'd ah z',
        said: 's eh d', have: 'h ae v', give: 'g i v', live: 'l i v', love: 'l ah v', come: 'k ah m',
        some: 's ah m', done: 'd ah n', our: 'a u er', hour: 'a u er', eye: 'a ii', people: 'p ii p ax l',
        colleagues: 'k oh l ii g z', parliament: 'p aa l ax m ax n t', law: 'l o', vote: 'v o u t',
        yes: 'j eh s', no: 'n o u', mr: 'm i s t er', mrs: 'm i s i z', government: 'g ah v er n m ax n t',
        minister: 'm i n i s t er', budget: 'b ah dzh i t', would: 'w u d', could: 'k u d', should: 'sh u d',
        many: 'm eh n ii', any: 'eh n ii', been: 'b ii n', other: 'ah dh er', mother: 'm ah dh er',
        lithuania: 'l i th uu ee n i ax', lithuanian: 'l i th uu ee n i ax n'
    };
    const EN_VOWELS = 'aeiouy';
    const EN_DIGRAPHS = [
        ['tch', 'ch'], ['tion', 'sh ax n'], ['sion', 'zh ax n'], ['ture', 'ch er'], ['ough', 'o'], ['augh', 'o'],
        ['eigh', 'ee i'], ['igh', 'a ii'], ['dge', 'dzh'], ['ch', 'ch'], ['sh', 'sh'], ['th', 'th'], ['ph', 'f'],
        ['wh', 'w'], ['ck', 'k'], ['ng', 'ng'], ['qu', 'k w'], ['gh', ''], ['ee', 'ii'], ['ea', 'ii'],
        ['oo', 'uu'], ['ou', 'a u'], ['ow', 'o u'], ['oi', 'o ii'], ['oy', 'o ii'], ['ai', 'ee i'],
        ['ay', 'ee i'], ['ey', 'ee i'], ['au', 'o'], ['aw', 'o'], ['oa', 'o u'], ['ie', 'ii'], ['ue', 'uu'],
        ['ew', 'uu'], ['er', 'er'], ['ir', 'er'], ['ur', 'er'], ['ar', 'aa r'], ['or', 'o r']
    ];
    const EN_SINGLE = {
        b: 'b', d: 'd', f: 'f', h: 'h', j: 'dzh', k: 'k', l: 'l', m: 'm', n: 'n', p: 'p', r: 'r', s: 's',
        t: 't', v: 'v', w: 'w', z: 'z', x: 'k s', q: 'k'
    };
    const EN_SHORT = { a: 'ae', e: 'eh', i: 'i', o: 'oh', u: 'ah', y: 'i' };
    const EN_LONG = { a: 'ee i', e: 'ii', i: 'a ii', o: 'o u', u: 'j uu', y: 'a ii' };

    function g2pEn(word) {
        const out = [];
        const push = str => { if (str) str.split(' ').forEach(ph => out.push({ ph })); };
        const exc = EN_EXCEPTIONS[word];
        if (exc) { push(exc); return out; }
        const w = word.replace(/[^a-z]/g, '');
        const len = w.length;
        const isV = ch => ch !== undefined && EN_VOWELS.indexOf(ch) !== -1;
        let i = 0;
        while (i < len) {
            const c = w[i];
            if (i === 0 && (w.startsWith('kn') || w.startsWith('wr'))) { push(w[1] === 'n' ? 'n' : 'r'); i = 2; continue; }
            if (c === 'm' && w[i + 1] === 'b' && i + 2 === len) { push('m'); i = len; continue; }
            let matched = false;
            for (let d = 0; d < EN_DIGRAPHS.length; d++) {
                const pat = EN_DIGRAPHS[d][0];
                if (w.startsWith(pat, i)) {
                    push(EN_DIGRAPHS[d][1]);
                    i += pat.length;
                    matched = true;
                    break;
                }
            }
            if (matched) continue;
            const n = w[i + 1];
            if (isV(c) && !(c === 'y' && i === 0)) {
                if (c === 'e' && i === len - 1 && len > 2) { i += 1; continue; } // silent final e
                if (c === 'y' && i === len - 1) { push(len <= 3 ? 'a ii' : 'ii'); i += 1; continue; }
                const magic = n !== undefined && !isV(n) && w[i + 2] === 'e'
                    && (i + 3 === len || ((w[i + 3] === 's' || w[i + 3] === 'd') && i + 4 === len));
                push(magic ? EN_LONG[c] : (i === len - 1 && c !== 'a' ? EN_LONG[c] : EN_SHORT[c]));
                i += 1;
                continue;
            }
            if (c === 'y') { push('j'); i += 1; continue; }
            if (c === 'c') { push(n === 'e' || n === 'i' || n === 'y' ? 's' : 'k'); i += (n === 'c' ? 2 : 1); continue; }
            if (c === 'g') { push((n === 'e' || n === 'i' || n === 'y') && i > 0 ? 'dzh' : 'g'); i += (n === 'g' ? 2 : 1); continue; }
            if (c === 's' && i > 0 && isV(w[i - 1]) && isV(n)) { push('z'); i += 1; continue; }
            const single = EN_SINGLE[c];
            if (single) push(single);
            i += (n === c) ? 2 : 1; // doubled consonant
        }
        return out;
    }

    const FUNCTION_WORDS = new Set([
        'kad', 'bet', 'arba', 'tačiau', 'nes', 'jog', 'kuris', 'kuri', 'kurie', 'yra', 'buvo', 'bus', 'tai', 'jau',
        'dar', 'tik', 'labai', 'apie', 'prieš', 'tarp', 'per', 'nuo', 'iki', 'prie', 'dėl', 'su', 'už', 'be', 'iš',
        'ir', 'ar', 'kaip', 'kai', 'šis', 'ši', 'tas', 'ta', 'mes', 'jūs', 'jie', 'jos', 'aš', 'tu', 'jis', 'ji',
        'the', 'and', 'that', 'this', 'with', 'from', 'have', 'will', 'would', 'there', 'their', 'about', 'into',
        'which', 'what', 'when', 'where', 'your', 'they', 'been', 'were', 'also', 'for', 'but', 'not', 'are', 'was'
    ]);

    const PAUSES = { ',': 0.22, ';': 0.3, ':': 0.3, '.': 0.42, '!': 0.45, '?': 0.45, '…': 0.5, '–': 0.25, '—': 0.25, '(': 0.15, ')': 0.15, '\n': 0.4 };

    const EV_ACCENT = 1, EV_BEAT = 2, EV_PHRASE_END = 3, EV_PHRASE_START = 4, EV_QUESTION = 5, EV_EXCLAIM = 6;

    function detectLanguage(text, fallback) {
        if (/[ąčęėįšųūž]/i.test(text || '')) return 'lt';
        return fallback;
    }

    /**
     * Build the timed phone track for an utterance.
     * Returns { segs, events, phraseStarts, wordStarts, speechEnd, end }.
     */
    function buildTrack(text, lang, rng) {
        const phrases = tokenize(text, lang);
        const segs = [];
        const events = [];
        const phraseStarts = [];
        const wordStarts = [];
        let t = 0;
        let wordIndex = 0;
        let pendingPause = 0;
        let needPhraseStart = true;

        const addPause = (dur) => {
            if (dur <= 0) return;
            const f = clamp(dur / 0.25, 0.4, 1.5);
            const base = DOMINANCE.pause;
            const dom = { lips: base.lips * f, jaw: base.jaw * f, tongue: base.tongue * f, ant: base.ant, carry: base.carry };
            segs.push({
                phone: 'sil', pose: VISEMES.sil, dom, start: t, end: t + dur, center: t + dur / 2, dur,
                vowel: false, pause: true, seal: 0, tuck: 0, word: -1, stressed: false
            });
            t += dur;
        };

        phrases.forEach((phrase, pIdx) => {
            const words = phrase.words;
            const end = phrase.end;
            const isQuestion = end === '?';
            const isExclaim = end === '!';
            let firstContent = -1;
            let lastContent = -1;
            words.forEach((wd, idx) => {
                if (wd.text.length >= 4 && !FUNCTION_WORDS.has(wd.text)) {
                    if (firstContent < 0) firstContent = idx;
                    lastContent = idx;
                }
            });
            if (firstContent < 0 && words.length) { firstContent = 0; lastContent = words.length - 1; }

            words.forEach((wd, idx) => {
                const phones = lang === 'lt' ? g2pLt(wd.text) : g2pEn(wd.text);
                if (!phones.length) return;
                if (pendingPause > 0) {
                    addPause(pendingPause);
                    needPhraseStart = needPhraseStart || pendingPause >= 0.12;
                    pendingPause = 0;
                }
                // Stress: Lithuanian → first long vowel / diphthong (else 2nd vowel of long
                // words); English → first full vowel (skipping common unstressed prefixes).
                const vIdx = [];
                phones.forEach((p, k) => { if (PHONES[p.ph] && PHONES[p.ph].vowel) vIdx.push(k); });
                let stressK = -1;
                if (vIdx.length) {
                    if (lang === 'lt') {
                        const heavy = vIdx.find(k => LONG_VOWELS[phones[k].ph] || phones[k].diph);
                        stressK = heavy !== undefined ? heavy : (vIdx.length >= 3 ? vIdx[1] : vIdx[0]);
                    } else {
                        const full = vIdx.filter(k => phones[k].ph !== 'ax');
                        stressK = full.length ? full[0] : vIdx[0];
                        if (full.length >= 2 && /^(be|de|re|pre|con|com|ex|in|un)/.test(wd.text)) stressK = full[1];
                    }
                }
                const isContent = wd.text.length >= 4 && !FUNCTION_WORDS.has(wd.text);
                const phraseFinal = idx === words.length - 1 && end !== '';
                const longWord = vIdx.length >= 3;
                const wordStart = t;
                phones.forEach((p, k) => {
                    const def = PHONES[p.ph];
                    if (!def) return;
                    let dur = def.dur * (p.durScale ? p.durScale * 2 : 1);
                    if (def.vowel) {
                        if (k === stressK && isContent) dur *= 1.22;
                        else if (longWord) dur *= 0.9;
                        if (phraseFinal) dur *= 1.25; // pre-pausal lengthening
                    } else if (phraseFinal) {
                        dur *= 1.08;
                    }
                    dur *= rng.range(0.93, 1.07);
                    const seg = {
                        phone: p.ph, pose: p.pal ? def.palPose : def.pose, dom: def.dom,
                        start: t, end: t + dur, center: t + dur / 2, dur,
                        vowel: def.vowel, pause: false, seal: def.seal, tuck: def.tuck,
                        word: wordIndex, stressed: k === stressK
                    };
                    segs.push(seg);
                    if (k === stressK && isContent) {
                        let strength = 0;
                        if (wd.emph) strength = 1;
                        else if (isExclaim && idx === lastContent) strength = 0.95;
                        else if (idx === firstContent) strength = 0.55;
                        else if (wd.text.length >= 8 && rng.chance(0.35)) strength = 0.4;
                        if (strength > 0) events.push({ t, type: EV_ACCENT, strength });
                        else events.push({ t, type: EV_BEAT, strength: 0.3 });
                        if (isQuestion && idx === lastContent) events.push({ t, type: EV_QUESTION, strength: 0.8 });
                    }
                    t += dur;
                });
                if (needPhraseStart) {
                    phraseStarts.push(wordStart);
                    events.push({ t: wordStart, type: EV_PHRASE_START, strength: 1 });
                    needPhraseStart = false;
                }
                wordStarts.push(wordStart);
                wordIndex += 1;
            });

            const pause = PAUSES[end] || 0;
            if (pause > 0 && segs.length) {
                events.push({ t, type: EV_PHRASE_END, strength: pause, isQuestion, isExclaim });
                if (isExclaim) events.push({ t: Math.max(0, t - 0.25), type: EV_EXCLAIM, strength: 1 });
                pendingPause = Math.max(pendingPause, pause);
            } else if (pIdx === phrases.length - 1 && segs.length) {
                events.push({ t, type: EV_PHRASE_END, strength: 0.4, isQuestion: false, isExclaim: false });
            }
        });
        const speechEnd = t;
        addPause(0.35);
        events.sort((a, b) => a.t - b.t);
        return { segs, events, phraseStarts, wordStarts, speechEnd, end: t };
    }

    // ------------------------------------------------------------------
    // Dominance blending (coarticulation)
    // ------------------------------------------------------------------
    const COART_WINDOW = 0.4;
    const REST_DOMINANCE = 0.012;
    const scratchAcc = new Float32Array(N_ART);

    function firstSegEndingAfter(segs, t) {
        let lo = 0;
        let hi = segs.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (segs[mid].end < t) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    }

    // Per-articulator temporal spread: the jaw is coarticulated over a shorter
    // span than lip rounding (which anticipates up to several segments).
    const GROUP_TAU_SCALE = { jaw: 0.72, lips: 1.0, tongue: 0.8 };

    function dominance(seg, t, key) {
        const alpha = seg.dom[key];
        const d = t - seg.center;
        const beyond = (d < 0 ? -d : d) - seg.dur * 0.3;
        if (beyond <= 0) return alpha;
        const tau = (d < 0 ? seg.dom.ant : seg.dom.carry) * GROUP_TAU_SCALE[key];
        return alpha * Math.exp(-Math.pow(beyond / tau, 1.25));
    }

    function evalGroup(track, t, chans, key, out) {
        const segs = track.segs;
        let wsum = REST_DOMINANCE;
        for (let c = 0; c < chans.length; c++) scratchAcc[chans[c]] = 0;
        for (let i = firstSegEndingAfter(segs, t - COART_WINDOW); i < segs.length; i++) {
            const seg = segs[i];
            if (seg.start > t + COART_WINDOW) break;
            const D = dominance(seg, t, key);
            if (D < 1e-4) continue;
            wsum += D;
            const pose = seg.pose;
            for (let c = 0; c < chans.length; c++) scratchAcc[chans[c]] += D * pose[chans[c]];
        }
        for (let c = 0; c < chans.length; c++) out[chans[c]] = scratchAcc[chans[c]] / wsum;
    }

    /** Hard articulatory constraint (lip seal / labiodental tuck) profile at t. */
    function constraintAt(track, t, field) {
        const segs = track.segs;
        let v = 0;
        for (let i = firstSegEndingAfter(segs, t - 0.1); i < segs.length; i++) {
            const seg = segs[i];
            if (seg.start > t + 0.1) break;
            if (!seg[field]) continue;
            const half = Math.max(0.012, seg.dur * 0.35);
            const d = t - seg.center;
            let p;
            if (d < -half) p = smoothstep(-half - 0.045, -half, d);
            else if (d > half) p = 1 - smoothstep(half, half + 0.035, d);
            else p = 1;
            if (p > v) v = p;
        }
        return v;
    }

    function segmentAt(track, t) {
        const segs = track.segs;
        const i = firstSegEndingAfter(segs, t);
        const seg = segs[i];
        return seg && seg.start <= t ? seg : null;
    }

    function lowerBoundEvent(events, t) {
        let lo = 0;
        let hi = events.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (events[mid].t <= t) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    }

    // ------------------------------------------------------------------
    // Web Audio: one shared context, one MediaElementSource per element
    // ------------------------------------------------------------------
    const audioShared = {
        ctx: null,
        cache: typeof WeakMap !== 'undefined' ? new WeakMap() : null,
        unlockBound: false
    };

    function safeResume(ctx) {
        try {
            const p = ctx && typeof ctx.resume === 'function' ? ctx.resume() : null;
            if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch (_) { /* ignore */ }
    }

    function bindUnlock() {
        const doc = root && root.document;
        if (!doc || audioShared.unlockBound || typeof doc.addEventListener !== 'function') return;
        audioShared.unlockBound = true;
        const unlock = () => {
            const ctx = audioShared.ctx;
            if (ctx && ctx.state === 'suspended') safeResume(ctx);
        };
        ['pointerdown', 'keydown', 'touchstart'].forEach(type => {
            try { doc.addEventListener(type, unlock, { capture: true, passive: true }); } catch (_) { /* ignore */ }
        });
    }

    function legacyFace() {
        const rf = root && root.RealisticFace;
        return rf && typeof rf === 'function' ? rf : null;
    }

    function ensureSharedContext() {
        if (audioShared.ctx && audioShared.ctx.state !== 'closed') return audioShared.ctx;
        // Share the legacy 2D face's context when it exists so both can coexist.
        const rf = legacyFace();
        if (rf && rf._audioCtx && rf._audioCtx.state !== 'closed') {
            audioShared.ctx = rf._audioCtx;
            bindUnlock();
            return audioShared.ctx;
        }
        const Ctor = root && (root.AudioContext || root.webkitAudioContext);
        if (!Ctor) return null;
        try {
            audioShared.ctx = new Ctor();
        } catch (_) {
            audioShared.ctx = null;
            return null;
        }
        bindUnlock();
        return audioShared.ctx;
    }

    /**
     * Routing a cross-origin (non-CORS) element through Web Audio silences it,
     * so only same-origin, blob:, data:, MediaStream or CORS-enabled media is wired.
     */
    function mediaIsCorsSafe(el) {
        try {
            if (el.srcObject) return true;
            const src = String(el.currentSrc || el.src || '');
            if (!src) return false;
            if (/^(blob:|data:)/i.test(src)) return true;
            if (el.crossOrigin === 'anonymous' || el.crossOrigin === 'use-credentials') return true;
            const loc = root && root.location;
            if (!loc || !loc.href || typeof URL !== 'function') return false;
            return new URL(src, loc.href).origin === loc.origin;
        } catch (_) {
            return false;
        }
    }

    /**
     * Returns { analyser, ctx } | 'pending' (context suspended — retry later) | null.
     * Never throws; never leaves the element muted.
     */
    function acquireAnalyser(el) {
        const cache = audioShared.cache;
        if (!cache || !el || typeof el !== 'object') return null;
        const cached = cache.get(el);
        if (cached) {
            if (cached.failed) return null;
            if (!cached.ctx || cached.ctx.state !== 'closed') return cached;
        }
        // Element already wired by the legacy 2D face: reuse its analyser.
        const rf = legacyFace();
        if (rf && rf._sources && typeof rf._sources.get === 'function') {
            const node = rf._sources.get(el);
            if (node && node.analyser) {
                const entry = { analyser: node.analyser, ctx: rf._audioCtx || node.analyser.context || null, legacy: true };
                cache.set(el, entry);
                return entry;
            }
        }
        if (!mediaIsCorsSafe(el)) return null;
        const ctx = ensureSharedContext();
        if (!ctx || typeof ctx.createMediaElementSource !== 'function') return null;
        if (ctx.state !== 'running') {
            // Wiring into a suspended context would mute playback; wait for resume.
            safeResume(ctx);
            return 'pending';
        }
        let source;
        try {
            source = ctx.createMediaElementSource(el);
        } catch (_) {
            // Already owned by an unknown graph (InvalidStateError) — leave it alone.
            cache.set(el, { failed: true });
            return null;
        }
        try {
            const analyser = ctx.createAnalyser();
            analyser.fftSize = 1024;
            analyser.smoothingTimeConstant = 0.35;
            try { analyser.minDecibels = -90; analyser.maxDecibels = -10; } catch (_) { /* ignore */ }
            source.connect(analyser);
            analyser.connect(ctx.destination);
            const entry = { analyser, ctx, source };
            cache.set(el, entry);
            if (rf && rf._sources && rf._audioCtx === ctx && typeof rf._sources.set === 'function') {
                try { rf._sources.set(el, { source, analyser }); } catch (_) { /* ignore */ }
            }
            return entry;
        } catch (_) {
            try { source.connect(ctx.destination); } catch (__) { /* ignore */ }
            cache.set(el, { failed: true, source });
            return null;
        }
    }

    // ------------------------------------------------------------------
    // Persona parsing
    // ------------------------------------------------------------------
    const TRAIT_PATTERNS = {
        aggr: /agres|pikt|koving|aršt|kandus|konfront|įnirt|aggress|angry|combat|confront|fierce|hostile|harsh/,
        passion: /aistr|emocing|karšt|energing|temperament|uoling|passion|emotional|fiery|energetic|enthusias|vehement/,
        calm: /(^|[^\p{L}])ram|santūr|nuosaik|kalm|taikus|calm|composed|measured|reserved|steady|serene/u,
        irony: /ironi|sarkast|šaip|humor|sąmoj|ironic|sarcas|witty|wry/,
        warm: /šilt|draugišk|malon|optimist|empat|pozityv|geranoriš|rūpesting|warm|friendly|cheer|kind|empath|positive/,
        analytic: /analit|ekspert|fakt|logišk|dalykišk|tiksl|analytic|technical|precise|factual|expert|logical/,
        nervous: /nerv|nerim|jaudin|įtamp|nervous|anxious|tense|uneasy/,
        author: /autorit|tvirt|princip|ryžting|griežt|užtikrint|lyder|confident|firm|authorit|assertive|decisive|strict|stern/,
        concern: /susirūpin|liūd|rimt|niūr|pesimist|concern|worried|sad|serious|grave|gloomy|somber/
    };

    function buildPersonaParams(persona) {
        const seed = String(persona.seed != null && persona.seed !== '' ? persona.seed : 'default');
        const energy = clamp01(finite(persona.energy, 0.5));
        const text = `${persona.tone || ''} ${persona.personality || ''}`.toLowerCase();
        const tr = {};
        Object.keys(TRAIT_PATTERNS).forEach(key => { tr[key] = TRAIT_PATTERNS[key].test(text) ? 1 : 0; });
        const rng = new Rng(hashString(`${seed}|persona`));
        const arousal = clamp(0.2 + 0.5 * energy + 0.2 * tr.aggr + 0.2 * tr.passion + 0.1 * tr.nervous - 0.22 * tr.calm, 0, 1);
        return {
            seed,
            energy,
            traits: tr,
            arousal,
            gestureAmp: (0.55 + 0.9 * arousal) * rng.range(0.85, 1.15),
            jawScale: (0.88 + 0.24 * arousal) * rng.range(0.95, 1.05),
            lipScale: 0.92 + 0.12 * arousal + 0.05 * tr.analytic,
            blinkMean: clamp(4.0 * rng.range(0.8, 1.25) * (1 + 0.3 * tr.calm + 0.25 * tr.author - 0.3 * tr.nervous - 0.12 * tr.aggr), 2.6, 7.5),
            smileBase: Math.max(0, 0.05 * tr.warm + 0.03 * tr.irony + rng.range(0, 0.03) - 0.03 * (tr.aggr + tr.concern)),
            frownBase: 0.06 * tr.aggr + 0.05 * tr.concern + 0.02 * tr.author,
            browDownBase: 0.1 * tr.aggr + 0.05 * tr.author + 0.04 * tr.analytic + 0.03 * tr.nervous + rng.range(0, 0.03),
            browInnerBase: 0.1 * tr.concern + 0.06 * tr.nervous + 0.03 * tr.warm + rng.range(0, 0.03),
            squintBase: 0.05 * tr.aggr + 0.04 * tr.analytic + 0.04 * tr.irony + rng.range(0, 0.03),
            lidDroop: 0.05 * tr.calm + 0.04 * tr.irony + rng.range(0.0, 0.05),
            pressBase: 0.07 * tr.aggr + 0.05 * tr.author + 0.05 * tr.nervous,
            sneerBase: 0.03 * tr.aggr,
            thinkProb: clamp(0.35 + 0.25 * tr.analytic + 0.12 * tr.calm - 0.15 * tr.aggr, 0.1, 0.8),
            fixationMean: 1.8 * (1 + 0.35 * tr.author + 0.25 * tr.calm - 0.45 * tr.nervous) * rng.range(0.85, 1.2),
            furrowBias: clamp(0.7 * tr.aggr + 0.3 * tr.author + 0.2 * tr.concern, 0, 1),
            nodGain: clamp(0.8 + 0.35 * tr.author + 0.3 * tr.passion - 0.3 * tr.calm, 0.4, 1.5) * rng.range(0.85, 1.15),
            asymSide: rng.sign(),
            asymAmt: rng.range(0.03, 0.1) + 0.1 * tr.irony,
            smirk: tr.irony ? 1 : 0,
            rollBias: rng.range(-0.035, 0.035),
            pitchBias: -0.02 * tr.author + 0.015 * tr.concern + rng.range(-0.015, 0.015),
            glanceSide: rng.sign(),
            microRate: (0.6 + 0.6 * arousal + 0.4 * tr.irony) * rng.range(0.8, 1.2),
            mouthLateral: rng.range(-0.04, 0.04)
        };
    }

    // ------------------------------------------------------------------
    // Frame object
    // ------------------------------------------------------------------
    function createFrame() {
        const blendshapes = {};
        for (let i = 0; i < N_ARKIT; i++) blendshapes[ARKIT_NAMES[i]] = 0;
        return {
            blendshapes,
            head: { pitch: 0, yaw: 0, roll: 0, x: 0, y: 0, z: 0 },
            gaze: { yaw: 0, pitch: 0 },
            speaking: false,
            amplitude: 0
        };
    }

    function normaliseLanguage(lang) {
        return String(lang || '').toLowerCase().startsWith('en') ? 'en' : 'lt';
    }

    // dB lookup for analyser byte bins → linear magnitude (minDecibels -90, maxDecibels -10).
    const BYTE_TO_LIN = new Float32Array(256);
    for (let i = 0; i < 256; i++) BYTE_TO_LIN[i] = i === 0 ? 0 : Math.pow(10, (-90 + (i / 255) * 80) / 20);

    // ------------------------------------------------------------------
    // Engine
    // ------------------------------------------------------------------
    class SeimasFaceAnimationEngine {
        constructor(options) {
            const opts = options && typeof options === 'object' ? options : {};
            this.language = normaliseLanguage(opts.language);
            this.frame = createFrame();
            this._out = new Float32Array(N_ARKIT);
            this._artTarget = new Float32Array(N_ART);
            this._audioPose = new Float32Array(N_ART);
            this._artPos = new Float32Array(N_ART);
            this._artVel = new Float32Array(N_ART);
            this._cons = new Float32Array(2);       // [seal, tuck]
            this._consVel = new Float32Array(2);
            this._misc = new Float32Array(8);       // smoothed: 0 speakW, 1 gate, 2 audioMix, 3 brow, 4 gazeFollowYaw, 5 gazeFollowPitch, 6 inhale, 7 question
            this._miscVel = new Float32Array(8);
            this._destroyed = false;
            this._warned = false;
            this.time = 0;
            this.rate = 1;
            this._onAudioPlay = () => {
                const ctx = audioShared.ctx;
                if (ctx && ctx.state === 'suspended') safeResume(ctx);
            };
            this._resetSpeechState();
            this.setPersona({ seed: opts.seed || 'default', energy: 0.5 });
        }

        // ---------------- public API ----------------

        setPersona(persona) {
            try {
                const p = persona && typeof persona === 'object' ? persona : {};
                this.p = buildPersonaParams(p);
                const seed = this.p.seed;
                this.rngTrack = new Rng(hashString(`${seed}|track`));
                this.rngBlink = new Rng(hashString(`${seed}|blink`));
                this.rngGaze = new Rng(hashString(`${seed}|gaze`));
                this.rngHead = new Rng(hashString(`${seed}|head`));
                this.rngFace = new Rng(hashString(`${seed}|face`));
                this.noise = new Noise1D(new Rng(hashString(`${seed}|noise`)));
                this._resetBehaviour();
            } catch (err) {
                this._warn(err);
            }
        }

        setLanguage(language) { this.language = normaliseLanguage(language); }

        attachAudioElement(audioEl, text, options) {
            try {
                if (this._destroyed) return false;
                const opts = options && typeof options === 'object' ? options : {};
                if (!audioEl || typeof audioEl !== 'object') {
                    if (text) this.speakText(text, this.rate);
                    return false;
                }
                this._detachInternal();
                const lang = opts.language ? normaliseLanguage(opts.language) : detectLanguage(text, this.language);
                this.track = text ? buildTrack(text, lang, this.rngTrack) : null;
                if (this.track && !this.track.segs.length) this.track = null;
                this.mode = 'audio';
                this.audioEl = audioEl;
                const ct = finite(this._readProp(audioEl, 'currentTime'), 0);
                this.mediaClock = ct;
                this.lastCT = ct;
                this.lastDuration = NaN;
                this.align.anchored = false;
                this.align.anchorMedia = 0;
                this.align.anchorText = 0;
                this.align.scale = 1;
                this.align.baseScale = 1;
                this._recomputeBaseScale();
                this._beginUtterance();
                this._bindAnalyser(true);
                if (typeof audioEl.addEventListener === 'function') {
                    try { audioEl.addEventListener('play', this._onAudioPlay); } catch (_) { /* ignore */ }
                }
                return true;
            } catch (err) {
                this._warn(err);
                return false;
            }
        }

        detachAudio() {
            try {
                const wasAudio = this.mode === 'audio';
                this._detachInternal();
                if (wasAudio) this._endUtterance();
            } catch (err) {
                this._warn(err);
            }
        }

        speakText(text, rate) {
            try {
                if (this._destroyed) return 0;
                this._detachInternal();
                if (rate !== undefined) this.setRate(rate);
                const lang = detectLanguage(text, this.language);
                this.track = text ? buildTrack(text, lang, this.rngTrack) : null;
                if (!this.track || !this.track.segs.length) {
                    this.track = null;
                    this._endUtterance();
                    return 0;
                }
                this.mode = 'text';
                this.textClock = 0;
                this._beginUtterance();
                return this.track.speechEnd / this.rate;
            } catch (err) {
                this._warn(err);
                return 0;
            }
        }

        setRate(rate) {
            const r = finite(Number(rate), NaN);
            if (r > 0) this.rate = clamp(r, 0.1, 8);
        }

        stop() {
            try {
                this._detachInternal();
                this._endUtterance();
            } catch (err) {
                this._warn(err);
            }
        }

        destroy() {
            this.stop();
            this._destroyed = true;
        }

        update(dtSeconds) {
            try {
                this._update(dtSeconds);
            } catch (err) {
                this._warn(err);
            }
            this._sanitizeFrame();
            return this.frame;
        }

        /** Introspection for tests/debug overlays (allocates; do not call per frame in production). */
        getDebugState() {
            const seg = this.track && this.textTime >= 0 ? segmentAt(this.track, this.textTime) : null;
            return {
                mode: this.mode,
                speaking: this.speechActive,
                mediaTime: this.mediaClock,
                textTime: this.textTime,
                analysis: this.analysisState,
                phone: seg ? seg.phone : null,
                phoneSeg: seg,
                loudness: this.loudSlow,
                vad: this.vad,
                phraseStarts: this.track ? this.track.phraseStarts.slice() : [],
                speechEnd: this.track ? this.track.speechEnd : 0,
                alignScale: this.align.scale,
                blinkCount: this.blink.count,
                track: this.track
            };
        }

        // ---------------- state management ----------------

        _resetSpeechState() {
            this.mode = 'idle';
            this.track = null;
            this.audioEl = null;
            this.analyser = null;
            this.analysisState = 'none';   // none | pending | probing | live | dead
            this._nextWireAttempt = 0;
            this._td = null;
            this._fd = null;
            this._tdBytes = null;
            this.textClock = 0;
            this.textTime = -1;
            this._lastTextTime = -1;
            this._evCursor = 0;
            this.mediaClock = 0;
            this.lastCT = 0;
            this.lastDuration = NaN;
            this.speechActive = false;
            this.align = { anchored: false, anchorMedia: 0, anchorText: 0, scale: 1, baseScale: 1 };
            this._resetAudioFeatures();
        }

        _resetAudioFeatures() {
            this.loudFast = 0;
            this.loudSlow = 0;
            this.peakDb = -30;
            this.vad = false;
            this.silenceDur = 1;
            this.everNonZero = false;
            this.zeroMediaTime = 0;
            this.audioRound = 0;
            this.audioSpread = 0;
            this.audioFric = 0;
            this._prevSlow = 0;
            this._slopeUp = false;
            this._lastBeatAt = -1;
            this._avgPeak = 0.5;
        }

        _resetBehaviour() {
            const p = this.p;
            const t = this.time;
            this.blink = {
                next: t + 0.6 + this.rngBlink.exp(p.blinkMean * 0.6),
                start: -10, close: 0.08, hold: 0.03, open: 0.2, amp: 1, delayR: 0.004,
                pendingDouble: false, lastEnd: -10, count: 0
            };
            this.gazeState = {
                targetYaw: 0, targetPitch: 0, fromYaw: 0, fromPitch: 0, curYaw: 0, curPitch: 0,
                sacStart: -10, sacDur: 0.03, nextFix: t + 1, nextMicro: t + 0.5, microYaw: 0, microPitch: 0,
                thinking: false, thinkUntil: 0, lastThink: -10
            };
            this.headState = {
                nod: new Float32Array(3), nodVel: new Float32Array(3), // pitch, yaw, roll beat springs
                nextIdleNod: t + this.rngHead.range(5, 12)
            };
            this.browDrive = 0;
            this.browFurrowDrive = 0;
            this.wideDrive = 0;
            this.questionUntil = -1;
            this.breath = { phase: this.rngHead.next(), lung: 0.5, inhaleUntil: -1, rate: this.rngHead.range(0.2, 0.27) };
            this.micro = { next: t + this.rngFace.range(2, 6), start: -10, dur: 0.5, kind: 0, amp: 0 };
        }

        _beginUtterance() {
            this.speechActive = true;
            this.textTime = -1;
            this._lastTextTime = -1;
            this._evCursor = 0;
            this.questionUntil = -1;
            // Speech-initial behaviour: quick inhale, look back to camera, small brow flash.
            this.breath.inhaleUntil = this.time + 0.25;
            this._endThinking();
            this.browDrive += 0.15 * this.p.gestureAmp;
        }

        _endUtterance() {
            if (this.speechActive) {
                this._nodImpulse(0.25);
                if (this.rngBlink.chance(0.5)) this._triggerBlink(0.15);
            }
            this.mode = 'idle';
            this.track = null;
            this.speechActive = false;
            this.textTime = -1;
        }

        _detachInternal() {
            const el = this.audioEl;
            if (el && typeof el.removeEventListener === 'function') {
                try { el.removeEventListener('play', this._onAudioPlay); } catch (_) { /* ignore */ }
            }
            // The MediaElementSource stays connected (cached per element) so the
            // element remains audible if it is played again later.
            this.audioEl = null;
            this.analyser = null;
            this.analysisState = 'none';
            this._resetAudioFeatures();
            if (this.mode === 'audio') this.mode = 'idle';
        }

        _bindAnalyser(first) {
            const el = this.audioEl;
            if (!el) return;
            const res = acquireAnalyser(el);
            if (res === 'pending') {
                this.analysisState = 'pending';
                this._nextWireAttempt = this.time + 0.25;
                return;
            }
            if (!res || !res.analyser) {
                this.analysisState = 'none';
                // src may be assigned later; retry a few times cheaply.
                this._nextWireAttempt = first ? this.time + 0.5 : Infinity;
                return;
            }
            const an = res.analyser;
            this.analyser = an;
            const size = finite(an.fftSize, 1024) | 0;
            const bins = finite(an.frequencyBinCount, size / 2) | 0;
            if (!this._td || this._td.length !== size) {
                this._td = new Float32Array(size);
                this._tdBytes = new Uint8Array(size);
            }
            if (!this._fd || this._fd.length !== bins) this._fd = new Uint8Array(bins);
            this.sampleRate = finite(res.ctx && res.ctx.sampleRate, 48000);
            this.analysisState = 'probing';
            this.zeroMediaTime = 0;
        }

        _readProp(el, key) {
            try { return el[key]; } catch (_) { return undefined; }
        }

        _warn(err) {
            if (this._warned) return;
            this._warned = true;
            if (typeof console !== 'undefined' && console.warn) {
                console.warn('SeimasFaceAnimationEngine: recovered from error', err);
            }
        }

        // ---------------- per-frame update ----------------

        _update(dtIn) {
            let dt = finite(dtIn, 1 / 60);
            if (dt < 0) dt = 0;
            const dtReal = Math.min(dt, 5);
            const dtSim = Math.min(dt, 0.1);
            const spike = dt > 0.25;
            this.time += dtReal;
            if (this._destroyed) {
                this.speechActive = false;
            }

            this._updateSpeechSource(dtReal, dtSim, spike);
            this._updateArticulation(dtSim);
            this._updateEvents(spike);
            this._updateBlink(dtSim, spike);
            this._updateGazeTarget(spike);
            this._updateHead(dtSim);
            this._updateFaceLayers(dtSim);
            this._compose();
        }

        _updateSpeechSource(dtReal, dtSim, spike) {
            if (this.mode === 'text') {
                this.textClock += dtReal * this.rate;
                this.textTime = this.textClock;
                this.mediaClock = this.textClock;
                if (!this.track || this.textClock > this.track.speechEnd + 0.08) {
                    this._endUtterance();
                }
                return;
            }
            if (this.mode !== 'audio' || !this.audioEl) {
                this.textTime = -1;
                return;
            }
            const el = this.audioEl;
            const paused = !!this._readProp(el, 'paused');
            const ended = !!this._readProp(el, 'ended');
            const rate = clamp(finite(this._readProp(el, 'playbackRate'), 1), 0, 16);
            const ct = finite(this._readProp(el, 'currentTime'), this.mediaClock);
            const playing = !paused && !ended;
            const prevMedia = this.mediaClock;

            // Media clock: extrapolate between (possibly coarse) currentTime updates.
            if (playing) this.mediaClock += dtReal * rate;
            // currentTime may be stale by up to ~250 ms of wall time (coarse
            // browser updates), i.e. 250 ms × playbackRate of media time.
            const staleLimit = 0.3 * Math.max(1, rate);
            const err = ct - this.mediaClock;
            let seeked = false;
            if (Math.abs(err) > staleLimit + 0.05 || !playing || spike) {
                if (Math.abs(ct - this.lastCT) > staleLimit + 0.1 && playing && !spike) seeked = true;
                this.mediaClock = ct;
            } else if (ct !== this.lastCT) {
                this.mediaClock += err > 0 ? err : err * 0.5;
            }
            if (this.mediaClock > ct + staleLimit) this.mediaClock = ct + staleLimit;
            this.lastCT = ct;
            const m = this.mediaClock;

            const dur = finite(this._readProp(el, 'duration'), NaN);
            if (dur !== this.lastDuration && !(isNaN(dur) && isNaN(this.lastDuration))) {
                this.lastDuration = dur;
                this._recomputeBaseScale();
            }
            if (seeked || (m < 0.02 && prevMedia > 0.15)) this._onSeek(m);

            // Late wiring (context resumed / src assigned after attach).
            if ((this.analysisState === 'pending' || (this.analysisState === 'none' && this._nextWireAttempt !== Infinity))
                && this.time >= this._nextWireAttempt) {
                this._bindAnalyser(false);
            }
            if (this.analyser && playing && (this.analysisState === 'probing' || this.analysisState === 'live')) {
                this._readAudioFeatures(dtSim, rate, m);
            } else if (!playing) {
                const k = expK(dtSim, 0.08);
                this.loudFast -= this.loudFast * k;
                this.loudSlow -= this.loudSlow * k;
                this.vad = false;
            }

            this.speechActive = playing;
            // Text position from the media clock.
            if (this.track) {
                const gated = this.analysisState === 'probing' || this.analysisState === 'live';
                if (gated && !this.align.anchored) {
                    this.textTime = -0.01; // wait for the first real onset
                } else {
                    this.textTime = this._mediaToText(m);
                }
            } else {
                this.textTime = -1;
            }
        }

        _mediaToText(m) {
            const a = this.align;
            if (!a.anchored) return (m - 0.03) * a.baseScale;
            return a.anchorText + (m - a.anchorMedia) * a.scale;
        }

        _recomputeBaseScale() {
            const a = this.align;
            if (!this.track) { a.baseScale = 1; a.scale = 1; return; }
            const dur = this.lastDuration;
            let s = 1;
            if (dur > 0.3 && isFinite(dur)) {
                const span = Math.max(0.3, dur - 0.03 - 0.12);
                s = clamp(this.track.speechEnd / span, 0.4, 2.5);
                if (this.track.speechEnd / span > 2.5 || this.track.speechEnd / span < 0.4) s = 1; // implausible
            }
            a.baseScale = s;
            if (a.anchored) this._recomputeAnchorScale();
            else a.scale = s;
        }

        _recomputeAnchorScale() {
            const a = this.align;
            const dur = this.lastDuration;
            if (!(dur > 0.3) || !isFinite(dur) || !this.track) { a.scale = a.baseScale; return; }
            const remMedia = dur - 0.12 - a.anchorMedia;
            const remText = this.track.speechEnd - a.anchorText;
            if (remMedia > 0.3 && remText > 0.1) {
                a.scale = clamp(remText / remMedia, a.baseScale * 0.6, a.baseScale * 1.6);
            } else {
                a.scale = a.baseScale;
            }
        }

        _onSeek(m) {
            const a = this.align;
            if (!this.track) return;
            if (m < 0.02) {
                a.anchored = false;
                a.scale = a.baseScale;
            } else {
                a.anchored = true;
                a.anchorMedia = m;
                a.anchorText = (m - 0.03) * a.baseScale;
                this._recomputeAnchorScale();
            }
            this._evCursor = lowerBoundEvent(this.track.events, this._mediaToText(m));
        }

        /** Speech onset after a silence: re-align the text track to the nearest phrase/word start. */
        _onAudioOnset(m) {
            const a = this.align;
            if (!this.track) return;
            if (!a.anchored) {
                a.anchored = true;
                a.anchorMedia = m;
                a.anchorText = 0;
                this._recomputeAnchorScale();
                return;
            }
            const p = this._mediaToText(m);
            let best = -1;
            let bestCost = 0.6;
            const ps = this.track.phraseStarts;
            for (let i = 0; i < ps.length; i++) {
                const cost = Math.abs(ps[i] - p);
                if (cost < bestCost) { bestCost = cost; best = ps[i]; }
            }
            const ws = this.track.wordStarts;
            for (let i = 0; i < ws.length; i++) {
                const cost = Math.abs(ws[i] - p) + 0.15;
                if (cost < bestCost) { bestCost = cost; best = ws[i]; }
            }
            if (best >= 0 && Math.abs(best - p) > 0.03) {
                a.anchorMedia = m;
                a.anchorText = best;
                this._recomputeAnchorScale();
            }
        }

        _readAudioFeatures(dt, rate, m) {
            const an = this.analyser;
            const td = this._td;
            const fd = this._fd;
            let sumSq = 0;
            let zc = 0;
            let nonZero = false;
            try {
                if (typeof an.getFloatTimeDomainData === 'function') {
                    an.getFloatTimeDomainData(td);
                } else {
                    an.getByteTimeDomainData(this._tdBytes);
                    for (let i = 0; i < td.length; i++) td[i] = (this._tdBytes[i] - 128) / 128;
                }
                an.getByteFrequencyData(fd);
            } catch (_) {
                this.analysisState = 'dead';
                return;
            }
            let prev = td[0];
            for (let i = 0; i < td.length; i++) {
                const v = finite(td[i], 0);
                sumSq += v * v;
                if (v !== 0) nonZero = true;
                if ((v >= 0) !== (prev >= 0)) zc += 1;
                prev = v;
            }
            // Taint/suspension detection: a playing element that only ever yields
            // exact zeros is analysed as unavailable → text-timed animation.
            if (!nonZero && !this.everNonZero) {
                this.zeroMediaTime += dt * Math.max(rate, 0.1);
                if (this.zeroMediaTime > 1.2) {
                    this.analysisState = 'dead';
                    this.vad = false;
                    return;
                }
            }
            if (nonZero && !this.everNonZero) {
                this.everNonZero = true;
                this.analysisState = 'live';
            }

            const rms = Math.sqrt(sumSq / td.length);
            const db = Math.max(-100, 20 * Math.log10(rms + 1e-9));
            this.peakDb = Math.max(db, this.peakDb - 3 * dt, -40);
            // Amplitude relative to the running peak with a compressive power law:
            // keeps syllabic modulation visible (a −10 dB dip ≈ halves the jaw).
            const rel = db > this.peakDb - 45 ? Math.pow(10, (db - this.peakDb) / 20) : 0;
            const norm = clamp01(Math.pow(rel, 0.6));
            this.loudFast += (norm - this.loudFast) * expK(dt, norm > this.loudFast ? 0.012 : 0.06);
            this.loudSlow += (norm - this.loudSlow) * expK(dt, norm > this.loudSlow ? 0.03 : 0.12);

            // Voice activity with hysteresis (in dB relative to the running peak).
            const onThr = Math.max(-52, this.peakDb - 30);
            const offThr = onThr - 4;
            const mdt = dt * Math.max(rate, 0.1);
            if (db > (this.vad ? offThr : onThr)) {
                if (!this.vad) {
                    if (this.silenceDur >= 0.14 || !this.align.anchored) this._onAudioOnset(m);
                    this.vad = true;
                }
                this.silenceDur = 0;
            } else {
                this.silenceDur += mdt;
                if (this.silenceDur > 0.04) this.vad = false;
                if (this.silenceDur > 0.3 && this.silenceDur - mdt <= 0.3 && this.align.anchored) this._onAudioPause();
            }

            // Spectral bands (linear magnitude): F1 region, F2 region, fricative region.
            const hzPerBin = this.sampleRate / (2 * fd.length);
            let low = 0;
            let mid = 0;
            let high = 0;
            for (let i = 1; i < fd.length; i++) {
                const hz = i * hzPerBin;
                if (hz > 8000) break;
                const v = BYTE_TO_LIN[fd[i]];
                if (hz < 900) low += v;
                else if (hz < 2600) mid += v;
                else if (hz > 3000) high += v;
            }
            const total = low + mid + high + 1e-6;
            const f2rel = mid / (low + mid + 1e-6);
            const zcr = zc / td.length;
            const voicedness = clamp01(1 - (zcr - 0.06) * 8);
            const kV = expK(dt, 0.04);
            const round = this.vad ? clamp01((0.32 - f2rel) * 3.5) * voicedness : 0;
            const spread = this.vad ? clamp01((f2rel - 0.45) * 3) * voicedness : 0;
            const fric = this.vad ? clamp01((high / total - 0.3) * 3) * clamp01((zcr - 0.05) * 10) : 0;
            this.audioRound += (round - this.audioRound) * kV;
            this.audioSpread += (spread - this.audioSpread) * kV;
            this.audioFric += (fric - this.audioFric) * kV;

            // Syllable nuclei → beat gestures; prominent ones → accents.
            const slope = this.loudSlow - this._prevSlow;
            this._prevSlow = this.loudSlow;
            if (this._slopeUp && slope < 0 && this.loudSlow > 0.35 && this.time - this._lastBeatAt > 0.2) {
                const pk = this.loudSlow;
                const prominence = pk - this._avgPeak;
                this._avgPeak += (pk - this._avgPeak) * 0.15;
                this._lastBeatAt = this.time;
                this._audioBeat(pk, prominence);
            }
            if (slope > 0.002) this._slopeUp = true;
            else if (slope < -0.002) this._slopeUp = false;
        }

        _audioBeat(peak, prominence) {
            if (prominence > 0.12 && peak > 0.55) {
                this._accent(clamp01(0.45 + prominence * 2));
            } else {
                this._nodImpulse(0.18 * peak);
            }
        }

        _onAudioPause() {
            // Mid-utterance silence long enough to be a hesitation/phrase break.
            if (this.rngGaze.chance(this.p.thinkProb * 0.6)) this._startThinking(1.2);
            if (this.rngBlink.chance(0.35)) this._triggerBlink(0.08);
            this.breath.inhaleUntil = this.time + 0.22;
        }

        // ---------------- articulation ----------------

        _updateArticulation(dt) {
            const tgt = this._artTarget;
            tgt.fill(0);
            let seal = 0;
            let tuck = 0;
            const audioGated = this.mode === 'audio' && (this.analysisState === 'probing' || this.analysisState === 'live');
            const track = this.track;
            const t = this.textTime;
            let curSeg = null;
            if (this.speechActive && track && t >= -0.05 && t <= track.end) {
                evalGroup(track, t + LEAD_JAW, GROUP_JAW, 'jaw', tgt);
                evalGroup(track, t + LEAD_LIPS, GROUP_LIPS, 'lips', tgt);
                evalGroup(track, t + LEAD_TONGUE, GROUP_TONGUE, 'tongue', tgt);
                seal = constraintAt(track, t + LEAD_SEAL, 'seal');
                tuck = constraintAt(track, t + LEAD_SEAL, 'tuck');
                curSeg = segmentAt(track, t);
                if (audioGated) {
                    // Loudness modulates jaw; formant bands bias vowel lip shape.
                    const loud = 0.5 * (this.loudFast + this.loudSlow);
                    tgt[A_JAW] *= clamp(0.55 + 0.8 * loud, 0.45, 1.25);
                    tgt[A_LOWER_DOWN] *= clamp(0.7 + 0.5 * loud, 0.6, 1.2);
                    if (curSeg && curSeg.vowel && this.analysisState === 'live') {
                        tgt[A_FUNNEL] += 0.12 * (this.audioRound - 0.25);
                        tgt[A_PUCKER] += 0.08 * (this.audioRound - 0.25);
                        tgt[A_STRETCH] += 0.1 * (this.audioSpread - 0.25);
                    }
                }
            }
            if (this.speechActive && audioGated && this.analysisState === 'live') {
                // Audio says "speech" while the text track is silent (or absent):
                // blend in audio-derived visemes.
                const textSilent = !track || !curSeg || curSeg.pause || t < 0 || t > track.speechEnd;
                const mixTarget = this.vad && textSilent ? 1 : 0;
                springTo(this._misc, this._miscVel, 2, mixTarget, track ? 14 : 40, dt);
                const mix = clamp01(this._misc[2]);
                if (mix > 0.001) {
                    this._computeAudioPose(this._audioPose);
                    for (let c = 0; c < N_ART; c++) tgt[c] += (this._audioPose[c] - tgt[c]) * mix;
                    seal *= 1 - mix;
                    tuck *= 1 - mix;
                }
            } else {
                this._misc[2] = 0;
                this._miscVel[2] = 0;
            }
            // Silence gate: in real audio silence the mouth relaxes closed.
            let gateTarget = 1;
            if (audioGated && this.speechActive) gateTarget = this.vad ? 1 : 0;
            if (!this.speechActive) gateTarget = 0;
            springTo(this._misc, this._miscVel, 1, gateTarget, gateTarget > this._misc[1] ? 70 : 30, dt);
            const gate = clamp01(this._misc[1]);
            if (gate < 0.999) {
                for (let c = 0; c < N_ART; c++) tgt[c] *= (c === A_PRESS ? 1 : gate);
            }

            // Persona articulation range.
            tgt[A_JAW] *= this.p.jawScale;
            for (let i = 0; i < GROUP_LIPS.length; i++) tgt[GROUP_LIPS[i]] *= this.p.lipScale;

            // Inhale before/inside speech: slight mouth opening.
            const inhale = this.time < this.breath.inhaleUntil ? 1 : 0;
            springTo(this._misc, this._miscVel, 6, inhale, 18, dt);
            tgt[A_JAW] += 0.035 * clamp01(this._misc[6]) * (1 - seal);

            for (let c = 0; c < N_ART; c++) springTo(this._artPos, this._artVel, c, tgt[c], ART_OMEGA[c], dt);
            springTo(this._cons, this._consVel, 0, seal * (this.speechActive ? 1 : 0), 85, dt);
            springTo(this._cons, this._consVel, 1, tuck * (this.speechActive ? 1 : 0), 70, dt);
            springTo(this._misc, this._miscVel, 0, this.speechActive ? 1 : 0, this.speechActive ? 7 : 3.5, dt);
        }

        _computeAudioPose(out) {
            const loud = this.loudSlow;
            const r = clamp01(this.audioRound);
            const s = clamp01(this.audioSpread) * (1 - r);
            const f = clamp01(this.audioFric);
            const o = clamp01(1 - r - s);
            const vw = 1 - f;
            const wAa = o * vw;
            const wO = r * 0.6 * vw;
            const wU = r * 0.4 * vw;
            const wE = s * 0.6 * vw;
            const wI = s * 0.4 * vw;
            for (let c = 0; c < N_ART; c++) {
                out[c] = VISEMES.aa[c] * wAa + VISEMES.O[c] * wO + VISEMES.U[c] * wU
                    + VISEMES.E[c] * wE + VISEMES.I[c] * wI + VISEMES.SS[c] * f;
            }
            // Fast envelope dips relative to the syllable envelope ≈ consonants.
            out[A_JAW] = (0.03 + 0.5 * (0.7 * this.loudFast + 0.3 * loud)) * (1 - 0.6 * f);
        }

        // ---------------- prosody events ----------------

        _updateEvents(spike) {
            const track = this.track;
            const t = this.textTime;
            if (!track || !this.speechActive || t < 0) {
                this._lastTextTime = t;
                return;
            }
            const ev = track.events;
            if (t < this._lastTextTime - 0.1 || t > this._lastTextTime + 0.6 || spike) {
                // Jump (seek / realignment / tab switch): reposition without firing a burst.
                this._evCursor = lowerBoundEvent(ev, t);
            }
            const audioLive = this.mode === 'audio' && this.analysisState === 'live';
            while (this._evCursor < ev.length && ev[this._evCursor].t <= t) {
                this._fireEvent(ev[this._evCursor], audioLive);
                this._evCursor += 1;
            }
            this._lastTextTime = t;
        }

        _fireEvent(e, audioLive) {
            switch (e.type) {
                case EV_ACCENT:
                    // With live audio, accents are confirmed by loudness.
                    this._accent(audioLive ? e.strength * clamp(0.4 + this.loudSlow, 0.4, 1.1) : e.strength);
                    break;
                case EV_BEAT:
                    if (!audioLive) this._nodImpulse(e.strength * 0.5);
                    break;
                case EV_QUESTION:
                    this.questionUntil = this.time + 0.9;
                    break;
                case EV_EXCLAIM:
                    this.wideDrive += 0.5 * this.p.gestureAmp;
                    this._nodImpulse(0.6);
                    break;
                case EV_PHRASE_START:
                    this._endThinking();
                    break;
                case EV_PHRASE_END: {
                    this._nodImpulse(e.isQuestion ? -0.2 : 0.3);
                    if (e.isQuestion) this.questionUntil = this.time + 0.9;
                    if (this.rngBlink.chance(0.45)) this._triggerBlink(0.06);
                    if (e.strength >= 0.3) {
                        this.breath.inhaleUntil = this.time + Math.min(0.3, e.strength * 0.6);
                        if (this.rngGaze.chance(this.p.thinkProb)) this._startThinking(e.strength * 2.5);
                    }
                    break;
                }
                default:
                    break;
            }
        }

        _accent(strength) {
            const s = clamp01(strength) * this.p.gestureAmp;
            const furrow = this.p.furrowBias;
            this.browDrive += s * 0.55 * (1 - 0.6 * furrow);
            this.browFurrowDrive += s * 0.35 * furrow;
            this._nodImpulse(0.5 + 0.7 * clamp01(strength));
            if (strength > 0.8) this.wideDrive += 0.25 * s;
            if (this.rngBlink.chance(0.12 * strength)) this._triggerBlink(0.12);
        }

        _nodImpulse(strength) {
            const hs = this.headState;
            const g = this.p.gestureAmp * this.p.nodGain;
            hs.nodVel[0] += strength * 0.32 * g;
            hs.nodVel[1] += this.rngHead.range(-0.12, 0.12) * Math.abs(strength) * g;
            hs.nodVel[2] += this.rngHead.range(-0.08, 0.08) * Math.abs(strength) * g;
        }

        // ---------------- blinks ----------------

        _triggerBlink(delay) {
            const b = this.blink;
            const t = this.time;
            if (t - b.start < b.close + b.hold + b.open + 0.35) return; // refractory
            b.next = t + (delay || 0);
        }

        _updateBlink(dt, spike) {
            const b = this.blink;
            const t = this.time;
            if (spike && b.next < t) b.next = t + this.rngBlink.range(0.2, 1.5);
            if (t >= b.next && t - b.start > b.close + b.hold + b.open) {
                b.start = t;
                b.count += 1;
                b.close = this.rngBlink.range(0.065, 0.095);
                b.hold = this.rngBlink.range(0.015, 0.045);
                b.open = this.rngBlink.range(0.15, 0.25);
                b.amp = this.rngBlink.chance(0.12) ? this.rngBlink.range(0.75, 0.9) : 1;
                b.delayR = this.rngBlink.range(-0.008, 0.008);
                const mean = this.p.blinkMean * (this.speechActive ? 0.72 : 1);
                if (!b.pendingDouble && this.rngBlink.chance(0.1)) {
                    b.pendingDouble = true;
                    b.next = t + b.close + b.hold + b.open + this.rngBlink.range(0.05, 0.15);
                } else {
                    b.pendingDouble = false;
                    b.next = t + Math.min(10, 1.2 + this.rngBlink.exp(Math.max(0.5, mean - 1.2)));
                }
            }
        }

        _blinkValue(offset) {
            const b = this.blink;
            const p = this.time - b.start - offset;
            if (p < 0) return 0;
            if (p < b.close) { const u = p / b.close; return b.amp * u * u; }
            if (p < b.close + b.hold) return b.amp;
            const q = p - b.close - b.hold;
            if (q < b.open) { const u = 1 - q / b.open; return b.amp * u * u * (3 - 2 * u); }
            return 0;
        }

        // ---------------- gaze ----------------

        _startThinking(duration) {
            const g = this.gazeState;
            if (g.thinking || this.time - g.lastThink < 2.5) return;
            g.thinking = true;
            g.lastThink = this.time;
            g.thinkUntil = this.time + clamp(duration, 0.6, 1.8);
            const up = this.rngGaze.chance(0.6);
            const side = this.rngGaze.chance(0.75) ? this.p.glanceSide : -this.p.glanceSide;
            this._setGazeTarget(side * this.rngGaze.range(0.12, 0.28),
                up ? -this.rngGaze.range(0.05, 0.14) : this.rngGaze.range(0.06, 0.14));
            this.browFurrowDrive += 0.1;
        }

        _endThinking() {
            const g = this.gazeState;
            if (!g.thinking) return;
            g.thinking = false;
            this._setGazeTarget(this.rngGaze.range(-0.02, 0.02), this.rngGaze.range(-0.015, 0.015));
            g.nextFix = this.time + this.rngGaze.range(0.8, 2.0);
        }

        _setGazeTarget(yaw, pitch) {
            const g = this.gazeState;
            g.fromYaw = g.curYaw;
            g.fromPitch = g.curPitch;
            g.targetYaw = yaw;
            g.targetPitch = pitch;
            const amp = Math.hypot(yaw - g.fromYaw, pitch - g.fromPitch);
            const ampDeg = amp * 57.2958;
            g.sacStart = this.time;
            g.sacDur = (21 + 2.2 * ampDeg) / 1000; // saccade main sequence
            if (amp > 0.15 && this.rngBlink.chance(0.55)) this._triggerBlink(0);
        }

        _updateGazeTarget(spike) {
            const g = this.gazeState;
            const t = this.time;
            if (g.thinking && t > g.thinkUntil) this._endThinking();
            if (!g.thinking && t >= g.nextFix) {
                const speaking = this.speechActive;
                const r = this.rngGaze.next();
                if (r < (speaking ? 0.72 : 0.6)) {
                    this._setGazeTarget(this.rngGaze.range(-0.03, 0.03), this.rngGaze.range(-0.02, 0.02));
                } else if (r < 0.93) {
                    // Scan the room / audience.
                    this._setGazeTarget(this.rngGaze.range(-0.16, 0.16), this.rngGaze.range(-0.04, 0.05));
                } else if (!speaking) {
                    this._startThinking(this.rngGaze.range(0.8, 1.6));
                }
                const mean = this.p.fixationMean * (speaking ? 1 : 1.3);
                g.nextFix = t + clamp(0.4 + this.rngGaze.exp(mean), 0.5, 6);
            }
            if (t >= g.nextMicro || spike) {
                // Microsaccades: tiny corrective jumps during fixation.
                g.microYaw = this.rngGaze.range(-0.006, 0.006);
                g.microPitch = this.rngGaze.range(-0.005, 0.005);
                g.nextMicro = t + this.rngGaze.range(0.3, 1.1);
            }
            const u = (t - g.sacStart) / g.sacDur;
            const s = minJerk(u);
            g.curYaw = g.fromYaw + (g.targetYaw - g.fromYaw) * s;
            g.curPitch = g.fromPitch + (g.targetPitch - g.fromPitch) * s;
        }

        // ---------------- head ----------------

        _updateHead(dt) {
            const hs = this.headState;
            const p = this.p;
            const t = this.time;
            const nz = this.noise;
            const speakW = clamp01(this._misc[0]);

            // Underdamped beat springs (pitch, yaw, roll), sub-stepped for stability.
            const omega = 10;
            const zeta = 0.55;
            let remaining = dt;
            while (remaining > 1e-6) {
                const h = Math.min(remaining, 1 / 120);
                for (let i = 0; i < 3; i++) {
                    hs.nodVel[i] += (-omega * omega * hs.nod[i] - 2 * zeta * omega * hs.nodVel[i]) * h;
                    hs.nod[i] += hs.nodVel[i] * h;
                }
                remaining -= h;
            }
            // Listener back-channel nods when idle.
            if (!this.speechActive && t >= hs.nextIdleNod) {
                if (this.rngHead.chance(0.5)) this._nodImpulse(0.25);
                hs.nextIdleNod = t + this.rngHead.range(5, 14);
            }
            // Eye–head coordination: head follows large gaze shifts partially and slowly.
            const g = this.gazeState;
            const followYaw = Math.abs(g.targetYaw) > 0.1 ? g.targetYaw * 0.35 : 0;
            const followPitch = Math.abs(g.targetPitch) > 0.08 ? g.targetPitch * 0.25 : 0;
            springTo(this._misc, this._miscVel, 4, followYaw, 5, dt);
            springTo(this._misc, this._miscVel, 5, followPitch, 5, dt);
            const question = t < this.questionUntil ? 1 : 0;
            springTo(this._misc, this._miscVel, 7, question, 6, dt);
            const q = this._misc[7];

            // Breathing (lung volume 0..1): sinusoid when idle, exhale while speaking, quick inhales.
            const br = this.breath;
            if (t < br.inhaleUntil) {
                br.lung += (1 - br.lung) * expK(dt, 0.12);
            } else if (speakW > 0.5) {
                br.lung = Math.max(0.15, br.lung - dt * 0.08);
            } else {
                br.phase += dt * br.rate;
                const target = 0.5 - 0.5 * Math.cos(br.phase * Math.PI * 2);
                br.lung += (target - br.lung) * expK(dt, 0.4);
            }

            const amp = p.gestureAmp;
            const driftAmp = 0.8 + 0.5 * speakW;
            const loud = this.mode === 'audio' && this.analysisState === 'live' ? this.loudSlow : this._pseudoAmp();
            const head = this.frame.head;
            head.pitch = nz.fbm(t * 0.11 + 3.1) * 0.022 * driftAmp
                + hs.nod[0] + this._misc[5] + p.pitchBias
                - 0.012 * loud * speakW * amp - 0.025 * q
                - (br.lung - 0.5) * 0.008;
            head.yaw = nz.fbm(t * 0.09 + 41.7) * 0.045 * driftAmp + hs.nod[1] + this._misc[4];
            head.roll = nz.fbm(t * 0.08 + 87.3) * 0.018 * driftAmp + hs.nod[2] + p.rollBias * (0.6 + 0.4 * speakW)
                + 0.045 * q * (p.rollBias >= 0 ? 1 : -1);
            head.x = nz.at(t * 0.07 + 123.4) * 0.004 * driftAmp;
            head.y = (br.lung - 0.5) * 0.003 + nz.at(t * 0.06 + 222.2) * 0.0015;
            head.z = nz.at(t * 0.05 + 301.9) * 0.004 + 0.004 * speakW * amp;

            // Eye-in-head = world gaze target − head rotation (VOR), plus micro jitter.
            const gaze = this.frame.gaze;
            const drift = nz.at(t * 0.6 + 500) * 0.004;
            gaze.yaw = clamp(g.curYaw + g.microYaw + drift - head.yaw * VOR_GAIN, -0.6, 0.6);
            gaze.pitch = clamp(g.curPitch + g.microPitch + nz.at(t * 0.55 + 600) * 0.003 - head.pitch * VOR_GAIN, -0.45, 0.5);
        }

        _pseudoAmp() {
            return this.speechActive ? clamp01(this._artPos[A_JAW] / 0.42) : 0;
        }

        // ---------------- expression layers ----------------

        _updateFaceLayers(dt) {
            // Brow / wide drives decay; the visible values are spring-smoothed in compose.
            this.browDrive *= Math.exp(-dt / 0.3);
            this.browFurrowDrive *= Math.exp(-dt / 0.45);
            this.wideDrive *= Math.exp(-dt / 0.35);
            springTo(this._misc, this._miscVel, 3, clamp(this.browDrive, 0, 1), 16, dt);
            const mi = this.micro;
            const t = this.time;
            if (t >= mi.next) {
                mi.start = t;
                mi.dur = this.rngFace.range(0.35, 0.9);
                mi.amp = this.rngFace.range(0.06, 0.18);
                const tr = this.p.traits;
                const r = this.rngFace.next();
                // 0 smirk, 1 lip press, 2 nose wrinkle, 3 dimple/soft smile, 4 brow lift, 5 lip roll (swallow-ish)
                if (tr.irony && r < 0.45) mi.kind = 0;
                else if (tr.aggr && r < 0.4) mi.kind = this.rngFace.chance(0.5) ? 1 : 2;
                else if (tr.warm && r < 0.4) mi.kind = 3;
                else mi.kind = Math.floor(this.rngFace.next() * 6);
                mi.next = t + this.rngFace.range(3, 10) / this.p.microRate;
            }
        }

        _microEnvelope() {
            const mi = this.micro;
            const u = (this.time - mi.start) / mi.dur;
            if (u < 0 || u > 1) return 0;
            return mi.amp * Math.sin(u * Math.PI);
        }

        // ---------------- composition ----------------

        _compose() {
            const out = this._out;
            out.fill(0);
            const art = this._artPos;
            const p = this.p;
            const t = this.time;
            const nz = this.noise;
            const speakW = clamp01(this._misc[0]);
            const seal = clamp01(this._cons[0]);
            const tuck = clamp01(this._cons[1]);
            const asym = p.asymAmt * p.asymSide;

            // --- mouth / jaw ---
            const restJaw = 0.012 * (1 - speakW);
            const jaw = clamp01(Math.max(0, art[A_JAW]) + restJaw);
            const closure = Math.max(seal, tuck * 0.55);
            const lipsOpen = 1 - 0.85 * Math.max(seal, tuck * 0.7);
            out[K.jawOpen] = jaw;
            // ARKit convention: mouthClose ≈ jawOpen ⇒ lips touch while the jaw is open.
            out[K.mouthClose] = jaw * Math.max(closure, 0.85 * (1 - speakW));
            out[K.jawForward] = Math.max(0, art[A_JAW_FWD]);
            const jawLat = nz.at(t * 0.9 + 700) * 0.025 * speakW;
            out[K.jawLeft] = Math.max(0, jawLat);
            out[K.jawRight] = Math.max(0, -jawLat);
            out[K.mouthFunnel] = Math.max(0, art[A_FUNNEL]) * lipsOpen;
            out[K.mouthPucker] = Math.max(0, art[A_PUCKER]) * (1 - 0.3 * seal);
            const lat = p.mouthLateral + nz.at(t * 0.3 + 800) * 0.02;
            out[K.mouthLeft] = Math.max(0, lat);
            out[K.mouthRight] = Math.max(0, -lat);

            const mi = this.micro;
            const microV = this._microEnvelope();
            const microSmirk = mi.kind === 0 ? microV : 0;
            const microPress = mi.kind === 1 ? microV : 0;
            const microSneer = mi.kind === 2 ? microV : 0;
            const microSmile = mi.kind === 3 ? microV : 0;
            const microBrow = mi.kind === 4 ? microV : 0;
            const microRoll = mi.kind === 5 ? microV * (1 - speakW) : 0;

            const roundness = clamp01(art[A_PUCKER] + art[A_FUNNEL]);
            const smileBase = (p.smileBase + microSmile) * (1 - 0.45 * speakW) * (1 - 0.7 * roundness);
            const smileArt = Math.max(0, art[A_SMILE]);
            const smirkSide = p.smirk ? 0.06 * (1 - 0.5 * speakW) : 0;
            const smileNoiseL = nz.at(t * 0.21 + 900) * 0.015;
            const smileNoiseR = nz.at(t * 0.19 + 950) * 0.015;
            let smileL = smileArt * (1 + asym * 0.5) + smileBase + smileNoiseL;
            let smileR = smileArt * (1 - asym * 0.5) + smileBase + smileNoiseR;
            if (p.asymSide > 0) smileL += smirkSide + microSmirk; else smileR += smirkSide + microSmirk;
            out[K.mouthSmileLeft] = smileL;
            out[K.mouthSmileRight] = smileR;
            const frown = p.frownBase * (1 - 0.4 * speakW);
            out[K.mouthFrownLeft] = frown * (1 - asym) + nz.at(t * 0.17 + 1000) * 0.01;
            out[K.mouthFrownRight] = frown * (1 + asym) + nz.at(t * 0.16 + 1050) * 0.01;
            out[K.mouthDimpleLeft] = 0.3 * smileL * (1 - speakW * 0.5) + (p.asymSide > 0 ? microSmirk * 0.5 : 0);
            out[K.mouthDimpleRight] = 0.3 * smileR * (1 - speakW * 0.5) + (p.asymSide < 0 ? microSmirk * 0.5 : 0);
            const stretch = Math.max(0, art[A_STRETCH]);
            out[K.mouthStretchLeft] = stretch * (1 + asym * 0.4);
            out[K.mouthStretchRight] = stretch * (1 - asym * 0.4);
            out[K.mouthRollLower] = Math.max(0, art[A_ROLL_LO]) + tuck * 0.35 + microRoll * 0.6;
            out[K.mouthRollUpper] = Math.max(0, art[A_ROLL_UP]) + microRoll * 0.4;
            out[K.mouthShrugLower] = Math.max(0, art[A_SHRUG_LO]) + microPress * 0.5;
            out[K.mouthShrugUpper] = Math.max(0, art[A_SHRUG_UP]);
            const press = Math.max(0, art[A_PRESS]) + seal * 0.2 + (p.pressBase + microPress) * (1 - 0.6 * speakW);
            out[K.mouthPressLeft] = press * (1 + asym * 0.3);
            out[K.mouthPressRight] = press * (1 - asym * 0.3);
            const lowerDown = Math.max(0, art[A_LOWER_DOWN]) * lipsOpen;
            out[K.mouthLowerDownLeft] = lowerDown * (1 + asym * 0.3);
            out[K.mouthLowerDownRight] = lowerDown * (1 - asym * 0.3);
            const upperUp = Math.max(0, art[A_UPPER_UP]) * (1 - 0.6 * seal) + tuck * 0.1;
            out[K.mouthUpperUpLeft] = upperUp * (1 + asym * 0.3) + microSneer * 0.3;
            out[K.mouthUpperUpRight] = upperUp * (1 - asym * 0.3) + microSneer * 0.3;
            out[K.cheekPuff] = Math.max(0, art[A_CHEEK_PUFF]) * seal;
            out[K.tongueOut] = Math.max(0, art[A_TONGUE]) * 0.35 * (1 - seal);

            // --- brows ---
            const brow = clamp01(this._misc[3]);
            const furrow = clamp01(this.browFurrowDrive);
            const q = clamp01(this._misc[7]);
            const browNoiseL = nz.at(t * 0.23 + 1200) * 0.025;
            const browNoiseR = nz.at(t * 0.25 + 1300) * 0.025;
            const raise = brow * 0.6 + q * 0.3 + microBrow;
            out[K.browInnerUp] = p.browInnerBase + raise * 0.8 + 0.04 * speakW;
            const ironicBrow = p.smirk ? 0.08 : 0;
            out[K.browOuterUpLeft] = raise * (1 + asym) + browNoiseL + (p.asymSide > 0 ? ironicBrow : 0);
            out[K.browOuterUpRight] = raise * (1 - asym) + browNoiseR + (p.asymSide < 0 ? ironicBrow : 0);
            const browDown = p.browDownBase * (1 - 0.5 * raise) + furrow * 0.5;
            out[K.browDownLeft] = browDown + browNoiseR * 0.5;
            out[K.browDownRight] = browDown + browNoiseL * 0.5;

            // --- cheeks / nose ---
            out[K.cheekSquintLeft] = 0.5 * Math.max(0, smileL) + p.squintBase * 0.3;
            out[K.cheekSquintRight] = 0.5 * Math.max(0, smileR) + p.squintBase * 0.3;
            const inhale = clamp01(this._misc[6]);
            const sneer = p.sneerBase + microSneer + inhale * 0.04 + furrow * 0.1;
            out[K.noseSneerLeft] = sneer * (1 + asym * 0.5);
            out[K.noseSneerRight] = sneer * (1 - asym * 0.5);

            // --- eyes ---
            const gaze = this.frame.gaze;
            const lookH = gaze.yaw / EYE_LOOK_RANGE.horizontal;           // + = character's left
            const lookV = gaze.pitch >= 0 ? gaze.pitch / EYE_LOOK_RANGE.down : gaze.pitch / EYE_LOOK_RANGE.up; // + = down
            const lookL = clamp01(lookH);
            const lookR = clamp01(-lookH);
            const lookDown = clamp01(lookV);
            const lookUp = clamp01(-lookV);
            out[K.eyeLookOutLeft] = lookL;
            out[K.eyeLookInRight] = lookL;
            out[K.eyeLookInLeft] = lookR;
            out[K.eyeLookOutRight] = lookR;
            out[K.eyeLookDownLeft] = lookDown;
            out[K.eyeLookDownRight] = lookDown;
            out[K.eyeLookUpLeft] = lookUp;
            out[K.eyeLookUpRight] = lookUp;

            const wide = clamp01(this.wideDrive * 0.5 + lookUp * 0.2 + brow * 0.1);
            const squint = p.squintBase + 0.25 * (Math.max(0, smileL) + Math.max(0, smileR)) * 0.5 + furrow * 0.15;
            // Upper lid follows vertical gaze; baseline droop from persona.
            const lidFollow = lookDown * 0.4 + p.lidDroop;
            const blinkL = this._blinkValue(0);
            const blinkR = this._blinkValue(this.blink.delayR);
            const lidL = blinkL + (1 - blinkL) * clamp01(lidFollow + squint * 0.15 + nz.at(t * 0.3 + 1400) * 0.01);
            const lidR = blinkR + (1 - blinkR) * clamp01(lidFollow + squint * 0.15 + nz.at(t * 0.3 + 1500) * 0.01);
            out[K.eyeBlinkLeft] = lidL;
            out[K.eyeBlinkRight] = lidR;
            out[K.eyeSquintLeft] = squint * (1 + asym * 0.4);
            out[K.eyeSquintRight] = squint * (1 - asym * 0.4);
            out[K.eyeWideLeft] = wide * (1 - lidL);
            out[K.eyeWideRight] = wide * (1 - lidR);

            // --- write frame ---
            const bs = this.frame.blendshapes;
            for (let i = 0; i < N_ARKIT; i++) bs[ARKIT_NAMES[i]] = clamp01(out[i]);
            this.frame.speaking = !!this.speechActive;
            this.frame.amplitude = clamp01(this.mode === 'audio' && this.analysisState === 'live'
                ? this.loudSlow : this._pseudoAmp());
        }

        _sanitizeFrame() {
            const f = this.frame;
            const bs = f.blendshapes;
            for (let i = 0; i < N_ARKIT; i++) {
                const name = ARKIT_NAMES[i];
                bs[name] = clamp01(bs[name]);
            }
            const h = f.head;
            h.pitch = clamp(finite(h.pitch, 0), -0.5, 0.5);
            h.yaw = clamp(finite(h.yaw, 0), -0.7, 0.7);
            h.roll = clamp(finite(h.roll, 0), -0.4, 0.4);
            h.x = clamp(finite(h.x, 0), -0.05, 0.05);
            h.y = clamp(finite(h.y, 0), -0.05, 0.05);
            h.z = clamp(finite(h.z, 0), -0.05, 0.05);
            f.gaze.yaw = clamp(finite(f.gaze.yaw, 0), -0.6, 0.6);
            f.gaze.pitch = clamp(finite(f.gaze.pitch, 0), -0.45, 0.5);
            f.amplitude = clamp01(f.amplitude);
            f.speaking = !!f.speaking;
            // Recover internal state if anything became non-finite.
            for (let i = 0; i < N_ART; i++) {
                if (!isFinite(this._artPos[i]) || !isFinite(this._artVel[i])) { this._artPos[i] = 0; this._artVel[i] = 0; }
            }
        }
    }

    SeimasFaceAnimationEngine.ARKIT_NAMES = ARKIT_NAMES.slice();
    SeimasFaceAnimationEngine.EYE_LOOK_RANGE = Object.assign({}, EYE_LOOK_RANGE);
    SeimasFaceAnimationEngine.CONVENTIONS = {
        head: 'three.js Euler for a head facing +Z: pitch=rotation.x (+ chin down), yaw=rotation.y (+ toward character left), roll=rotation.z; x/y/z offsets in metres',
        gaze: 'eye-in-head rotation, same signs as head (+yaw character left, +pitch down). Use either gaze (eye bones) or eyeLook* morphs, not both.'
    };
    /** Exposed for tests/tools (pure functions, no side effects). */
    SeimasFaceAnimationEngine._internals = { buildTrack, tokenize, g2pLt, g2pEn, numberToWords, Rng, hashString, VISEMES, PHONES, audioShared };
    /** Resume the shared AudioContext from a user gesture handler if needed. */
    SeimasFaceAnimationEngine.resumeAudio = function resumeAudio() {
        const ctx = audioShared.ctx;
        if (ctx && ctx.state === 'suspended') safeResume(ctx);
    };

    return SeimasFaceAnimationEngine;
});
