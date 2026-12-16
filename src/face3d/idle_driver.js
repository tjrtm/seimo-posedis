// Minimal internal animation driver used only when the shared
// SeimasFaceAnimationEngine global is unavailable. It produces frames with
// the same shape as the engine's update() output: blinks, saccades, gentle
// head motion and text-timed visemes (no Web Audio graph is created here, so
// it never competes with other consumers of the <audio> element).
import { ARKIT_NAMES } from './head_asset.js';

const VOWELS = {
    a: { jawOpen: 0.42, mouthFunnel: 0.05, mouthStretchLeft: 0.1, mouthStretchRight: 0.1 },
    ą: { jawOpen: 0.42, mouthFunnel: 0.05 },
    e: { jawOpen: 0.26, mouthStretchLeft: 0.28, mouthStretchRight: 0.28, mouthSmileLeft: 0.1, mouthSmileRight: 0.1 },
    ę: { jawOpen: 0.28, mouthStretchLeft: 0.25, mouthStretchRight: 0.25 },
    ė: { jawOpen: 0.22, mouthStretchLeft: 0.3, mouthStretchRight: 0.3 },
    i: { jawOpen: 0.14, mouthStretchLeft: 0.35, mouthStretchRight: 0.35, mouthSmileLeft: 0.15, mouthSmileRight: 0.15 },
    į: { jawOpen: 0.14, mouthStretchLeft: 0.35, mouthStretchRight: 0.35 },
    y: { jawOpen: 0.14, mouthStretchLeft: 0.35, mouthStretchRight: 0.35 },
    o: { jawOpen: 0.32, mouthFunnel: 0.45, mouthPucker: 0.2 },
    u: { jawOpen: 0.16, mouthPucker: 0.55, mouthFunnel: 0.25 },
    ų: { jawOpen: 0.16, mouthPucker: 0.55, mouthFunnel: 0.25 },
    ū: { jawOpen: 0.16, mouthPucker: 0.6, mouthFunnel: 0.25 }
};
const CONSONANTS = {
    p: { mouthClose: 0.5, mouthPressLeft: 0.4, mouthPressRight: 0.4 },
    b: { mouthClose: 0.5, mouthPressLeft: 0.35, mouthPressRight: 0.35 },
    m: { mouthClose: 0.5, mouthPressLeft: 0.3, mouthPressRight: 0.3 },
    f: { jawOpen: 0.06, mouthRollLower: 0.45, mouthUpperUpLeft: 0.15, mouthUpperUpRight: 0.15 },
    v: { jawOpen: 0.06, mouthRollLower: 0.4, mouthUpperUpLeft: 0.12, mouthUpperUpRight: 0.12 },
    š: { jawOpen: 0.1, mouthFunnel: 0.35, mouthPucker: 0.15 },
    ž: { jawOpen: 0.1, mouthFunnel: 0.35 },
    č: { jawOpen: 0.1, mouthFunnel: 0.3 },
    l: { jawOpen: 0.16, tongueOut: 0.05 },
    t: { jawOpen: 0.1 },
    d: { jawOpen: 0.12 },
    n: { jawOpen: 0.1 },
    s: { jawOpen: 0.06, mouthStretchLeft: 0.2, mouthStretchRight: 0.2 },
    z: { jawOpen: 0.06, mouthStretchLeft: 0.2, mouthStretchRight: 0.2 },
    r: { jawOpen: 0.14 },
    k: { jawOpen: 0.16 },
    g: { jawOpen: 0.16 },
    j: { jawOpen: 0.12, mouthStretchLeft: 0.15, mouthStretchRight: 0.15 }
};

// Deterministic per-speaker random stream for the idle style.
function seededRandom(seed) {
    let a = (seed >>> 0) || 1;
    return () => {
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * Per-persona idle mannerisms layered over whichever driver produced the
 * frame (the shared animation engine or IdleFaceDriver): habitual head
 * tilt, micro sway with the speaker's own rhythm, slow weight shifts,
 * occasional double blinks, gaze drifts and small brow/mouth movements while
 * listening, and a per-person scale of head and eye motion. Everything is
 * additive and small, and the mouth layer fades out while the speaker talks
 * so lip-sync always wins. `style` = persona.idle (see persona.js).
 */
export class IdleStyle {
    constructor(style, seed = 1) {
        this.s = style || {};
        this.rng = seededRandom(seed ^ 0x51ed27);
        this.t = (this.s.phase || 0) % 97;
        this.speakMix = 0;
        this.pulses = [];             // { name, amp, start, dur }
        this.nextMicro = 1.5 + this.rng() * 3;
        this.nextAvert = 3 + this.rng() * 6;
        this.avert = { yaw: 0, pitch: 0, ty: 0, tp: 0, until: 0 };
        this.prevBlink = 0;
        this.extraBlink = -1;
        this.blinkArmed = true;
    }

    _pulse(name, amp, dur) {
        this.pulses.push({ name, amp, start: this.t, dur });
    }

    /** Returns { shapes, head: {pitch,yaw,roll,x,y}, gazeScale, gaze: {yaw,pitch}, headScale, blink }. */
    update(dt, frame) {
        const s = this.s, r = this.rng;
        dt = Math.min(0.1, Math.max(0, dt));
        this.t += dt;
        const t = this.t;
        const speaking = !!(frame && frame.speaking);
        this.speakMix += ((speaking ? 1 : 0) - this.speakMix) * (1 - Math.exp(-dt * 3));
        const listen = 1 - this.speakMix;
        const shapes = {};
        const add = (k, v) => { shapes[k] = (shapes[k] || 0) + v; };

        // Micro sway: three incommensurate sines at the speaker's own rate.
        const f = s.swayFreq || 1, a = (s.sway || 1);
        const sway = (p, q) => Math.sin(t * 0.23 * f * p + q) * 0.6 + Math.sin(t * 0.61 * f * p + q * 1.7) * 0.3 + Math.sin(t * 1.37 * f + q * 2.3) * 0.1;
        // Slow weight shift (period 9-20 s) carries a little roll and drift.
        const shift = Math.sin(t * (2 * Math.PI) / (9 + 11 * ((s.weightShift || 1) % 1)) + (s.phase || 0)) * (s.weightShift || 1);
        const head = {
            yaw: 0.006 * a * sway(1, 0.3),
            pitch: 0.004 * a * sway(1.3, 2.1),
            roll: (s.tilt || 0) + 0.003 * a * sway(0.8, 4.2) + 0.006 * shift,
            x: 0.0025 * shift,
            y: 0
        };

        // Gaze drifts away while listening (down or aside), then returns.
        if (t > this.nextAvert && listen > 0.5) {
            const k = s.gazeAversion || 0;
            if (r() < 0.3 + k) {
                this.avert.ty = (r() - 0.5) * 0.16 * (0.5 + k);
                this.avert.tp = (0.03 + r() * 0.07) * (0.4 + k);
                this.avert.until = t + 0.8 + r() * 1.6;
            }
            this.nextAvert = t + 3 + r() * 7;
        }
        if (t > this.avert.until) { this.avert.ty = 0; this.avert.tp = 0; }
        const ak = 1 - Math.exp(-dt * 12);
        this.avert.yaw += (this.avert.ty * listen - this.avert.yaw) * ak;
        this.avert.pitch += (this.avert.tp * listen - this.avert.pitch) * ak;

        // Listening micro-expressions: brow flicks, lip presses, a faint
        // smile, lip moistening.
        if (t > this.nextMicro) {
            if (listen > 0.6) {
                const pick = r();
                const bm = s.browMicro || 0.5, mm = s.mouthMicro || 0.5;
                if (pick < 0.35 * bm + 0.1) this._pulse('browInnerUp', 0.08 + 0.12 * r(), 0.9 + r() * 0.8);
                else if (pick < 0.5) this._pulse('browOuter', 0.05 + 0.08 * r(), 1.0 + r());
                else if (pick < 0.5 + 0.25 * mm) this._pulse('press', 0.1 + 0.15 * r(), 0.6 + r() * 0.8);
                else if (pick < 0.75 + 0.1 * mm) this._pulse('smile', 0.05 + 0.08 * r(), 1.5 + r() * 2);
                else this._pulse('roll', 0.08 + 0.1 * r(), 0.5 + r() * 0.4);
            }
            this.nextMicro = t + 2 + r() * 5;
        }
        this.pulses = this.pulses.filter(p => t - p.start < p.dur);
        for (const p of this.pulses) {
            const u = (t - p.start) / p.dur;
            const env = Math.sin(Math.PI * u) ** 2 * p.amp * listen;
            if (p.name === 'browInnerUp') add('browInnerUp', env);
            else if (p.name === 'browOuter') { add('browOuterUpLeft', env); add('browOuterUpRight', env * 0.8); }
            else if (p.name === 'press') { add('mouthPressLeft', env); add('mouthPressRight', env); }
            else if (p.name === 'smile') { add('mouthSmileLeft', env); add('mouthSmileRight', env * 0.85); }
            else if (p.name === 'roll') { add('mouthRollLower', env); add('mouthRollUpper', env * 0.4); }
        }

        // Double blinks: sometimes a second blink follows the driver's own.
        const bl = frame && frame.blendshapes ? ((+frame.blendshapes.eyeBlinkLeft || 0) + (+frame.blendshapes.eyeBlinkRight || 0)) * 0.5 : 0;
        if (bl > 0.8) this.blinkArmed = true;
        if (this.blinkArmed && this.prevBlink > 0.3 && bl <= 0.3) {
            this.blinkArmed = false;
            if (r() < (s.doubleBlink || 0.1)) this.extraBlink = 0;
        }
        this.prevBlink = bl;
        let blink = 0;
        if (this.extraBlink >= 0) {
            this.extraBlink += dt * (s.blinkSpeed || 1);
            const e = this.extraBlink - 0.1;
            const d = 0.15;
            if (e > 0) blink = e < d * 0.4 ? e / (d * 0.4) : Math.max(0, 1 - (e - d * 0.4) / (d * 0.6));
            if (e > d) this.extraBlink = -1;
        }
        return {
            shapes,
            head,
            headScale: 0.75 + 0.5 * Math.min(1.4, (s.nod || 1)) * 0.71,
            gazeScale: 0.7 + 0.3 * (s.saccade || 1),
            gaze: { yaw: this.avert.yaw, pitch: this.avert.pitch },
            blink
        };
    }
}

function emptyShapes() {
    const shapes = {};
    for (const name of ARKIT_NAMES) shapes[name] = 0;
    return shapes;
}

export class IdleFaceDriver {
    constructor(options = {}) {
        this.language = options.language || 'lt';
        this.rate = 1;
        this.energy = 0.5;
        this.shapes = emptyShapes();
        this.target = emptyShapes();
        this.time = 0;
        this.nextBlink = 2 + Math.random() * 3;
        this.blinkT = -1;
        this.gaze = { yaw: 0, pitch: 0, ty: 0, tp: 0, next: 1 };
        this.head = { pitch: 0, yaw: 0, roll: 0, tp: 0, ty: 0, tr: 0, next: 0.5 };
        this.speech = null;
        this.audio = null;
    }

    setPersona(persona) {
        this.energy = typeof persona?.energy === 'number' ? persona.energy : 0.5;
        this.blinkInterval = persona?.idle?.blinkInterval || 4.1;
    }

    setLanguage(language) {
        this.language = language === 'en' ? 'en' : 'lt';
    }

    attachAudioElement(audio, text) {
        this.audio = audio;
        this.speech = { text: this._normalise(text), started: this.time, charSec: 0.075 };
    }

    detachAudio() {
        this.audio = null;
    }

    speakText(text, rate) {
        this.audio = null;
        const normalised = this._normalise(text);
        this.rate = rate || this.rate || 1;
        this.speech = { text: normalised, started: this.time, charSec: 0.072 / Math.max(0.25, this.rate) };
    }

    setRate(rate) {
        this.rate = rate || 1;
    }

    stop() {
        this.speech = null;
        this.audio = null;
    }

    destroy() {
        this.stop();
    }

    _normalise(text) {
        return (text || '').toLocaleLowerCase(this.language === 'en' ? 'en-US' : 'lt-LT').replace(/[^a-ząčęėįšųūž ]+/gi, ' ');
    }

    _speechProgress() {
        const s = this.speech;
        if (!s || !s.text.trim()) return null;
        if (this.audio) {
            const a = this.audio;
            if (a.paused || a.ended || !Number.isFinite(a.duration) || a.duration <= 0) return null;
            return Math.min(0.9999, a.currentTime / a.duration);
        }
        const elapsed = this.time - s.started;
        const total = s.text.length * s.charSec;
        if (elapsed > total) {
            this.speech = null;
            return null;
        }
        return elapsed / total;
    }

    update(dt) {
        dt = Math.min(0.1, Math.max(0, dt));
        this.time += dt;
        const t = this.target;
        for (const k in t) t[k] = 0;

        const progress = this._speechProgress();
        let speaking = false;
        let amplitude = 0;
        if (progress !== null) {
            speaking = true;
            const text = this.speech.text;
            const idx = Math.floor(progress * text.length);
            const ch = text[idx];
            const shape = VOWELS[ch] || CONSONANTS[ch];
            if (shape) {
                for (const k in shape) t[k] = shape[k] * (0.8 + 0.4 * this.energy);
                amplitude = shape.jawOpen || 0.2;
            }
            t.browInnerUp = 0.08 + 0.12 * this.energy * (0.5 + 0.5 * Math.sin(this.time * 1.7));
        }

        // Blinks.
        this.nextBlink -= dt;
        if (this.nextBlink <= 0 && this.blinkT < 0) {
            this.blinkT = 0;
            this.nextBlink = (this.blinkInterval || 4.1) * (0.5 + Math.random());
        }
        if (this.blinkT >= 0) {
            this.blinkT += dt;
            const d = 0.16;
            const b = this.blinkT < d * 0.4 ? this.blinkT / (d * 0.4) : Math.max(0, 1 - (this.blinkT - d * 0.4) / (d * 0.6));
            t.eyeBlinkLeft = t.eyeBlinkRight = b;
            if (this.blinkT > d) this.blinkT = -1;
        }

        // Saccades.
        this.gaze.next -= dt;
        if (this.gaze.next <= 0) {
            this.gaze.ty = (Math.random() - 0.5) * (speaking ? 0.12 : 0.2);
            this.gaze.tp = (Math.random() - 0.5) * 0.06;
            this.gaze.next = 0.6 + Math.random() * 2.2;
        }
        const gk = 1 - Math.exp(-dt * 30);
        this.gaze.yaw += (this.gaze.ty - this.gaze.yaw) * gk;
        this.gaze.pitch += (this.gaze.tp - this.gaze.pitch) * gk;

        // Head motion.
        this.head.next -= dt;
        if (this.head.next <= 0) {
            const s = speaking ? 0.6 + this.energy * 0.8 : 0.35;
            this.head.tp = (Math.random() - 0.5) * 0.06 * s;
            this.head.ty = (Math.random() - 0.5) * 0.1 * s;
            this.head.tr = (Math.random() - 0.5) * 0.04 * s;
            this.head.next = 0.9 + Math.random() * 1.8;
        }
        const hk = 1 - Math.exp(-dt * 2.2);
        this.head.pitch += (this.head.tp - this.head.pitch) * hk;
        this.head.yaw += (this.head.ty - this.head.yaw) * hk;
        this.head.roll += (this.head.tr - this.head.roll) * hk;

        const k = 1 - Math.exp(-dt * 18);
        for (const name of ARKIT_NAMES) {
            const blinkName = name === 'eyeBlinkLeft' || name === 'eyeBlinkRight';
            this.shapes[name] = blinkName ? t[name] : this.shapes[name] + (t[name] - this.shapes[name]) * k;
        }
        return {
            blendshapes: this.shapes,
            head: { pitch: this.head.pitch, yaw: this.head.yaw, roll: this.head.roll, x: 0, y: 0, z: 0 },
            gaze: { yaw: this.gaze.yaw, pitch: this.gaze.pitch },
            speaking,
            amplitude
        };
    }
}
