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
            this.nextBlink = 2.2 + Math.random() * 3.8;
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
