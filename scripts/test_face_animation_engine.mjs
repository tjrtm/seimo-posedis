#!/usr/bin/env node
/**
 * Dependency-free tests for public/legacy/face_animation_engine.js.
 * Run: node scripts/test_face_animation_engine.mjs
 *
 * The engine is loaded into a fresh vm context per scenario so that the
 * module-level shared AudioContext / WeakMap cache does not leak between tests.
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_PATH = path.resolve(here, '../public/legacy/face_animation_engine.js');
const SOURCE = fs.readFileSync(ENGINE_PATH, 'utf8');

let failures = 0;
let passes = 0;
function check(cond, label, detail = '') {
    if (cond) {
        passes += 1;
    } else {
        failures += 1;
        console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
    }
}
function section(name) { console.log(`\n# ${name}`); }

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------
class MockAnalyser {
    constructor(ctx) {
        this.context = ctx;
        this._fft = 2048;
        this.frequencyBinCount = 1024;
        this.smoothingTimeConstant = 0.8;
        this.element = null;
    }
    get fftSize() { return this._fft; }
    set fftSize(v) { this._fft = v; this.frequencyBinCount = v / 2; }
    connect() {}
    disconnect() {}
    getFloatTimeDomainData(arr) {
        const el = this.element;
        const s = el && this.context.tainted !== true && el.signal ? el.signal(el.trueTime) : null;
        for (let i = 0; i < arr.length; i++) {
            if (!s || s.amp === 0) { arr[i] = 0; continue; }
            const ph = i / this.context.sampleRate;
            const noise = Math.sin(i * 12.9898 + el.trueTime * 78.233) * 43758.5453 % 1;
            arr[i] = s.fric
                ? s.amp * noise
                : s.amp * (Math.sin(2 * Math.PI * 160 * ph) * 0.7 + Math.sin(2 * Math.PI * 700 * ph) * 0.3);
        }
    }
    getByteFrequencyData(arr) {
        const el = this.element;
        const s = el && this.context.tainted !== true && el.signal ? el.signal(el.trueTime) : null;
        const hzPerBin = this.context.sampleRate / (2 * arr.length);
        for (let i = 0; i < arr.length; i++) {
            if (!s || s.amp === 0) { arr[i] = 0; continue; }
            const hz = i * hzPerBin;
            const lvl = 120 + 120 * Math.min(1, s.amp * 3);
            if (s.fric) arr[i] = hz > 3000 ? lvl : lvl * 0.4;
            else arr[i] = hz < 900 ? lvl : hz < 2600 ? lvl * 0.85 : lvl * 0.35;
        }
    }
}

function makeAudioContextClass(state, opts = {}) {
    return class MockAudioContext {
        constructor() {
            this.state = state.initialState || 'running';
            this.sampleRate = 48000;
            this.destination = { connect() {} };
            this.tainted = opts.tainted || false;
            state.instances.push(this);
        }
        resume() {
            state.resumeCalls += 1;
            return new Promise(resolve => {
                setTimeout(() => {
                    if (state.allowResume !== false) this.state = 'running';
                    resolve();
                }, 0);
            });
        }
        createMediaElementSource(el) {
            state.sourceCalls += 1;
            if (el.wired || opts.throwOnSource) {
                const err = new Error('HTMLMediaElement already connected previously to a different MediaElementSourceNode');
                err.name = 'InvalidStateError';
                throw err;
            }
            el.wired = true;
            return { connect: (node) => { if (node instanceof MockAnalyser) node.element = el; }, disconnect() {} };
        }
        createAnalyser() { return new MockAnalyser(this); }
    };
}

/** Mock <audio>: `trueTime` advances continuously, `currentTime` is updated coarsely. */
class MockAudioElement {
    constructor({ src = 'blob:http://localhost:5173/abc', duration = NaN, quantum = 0, signal = null } = {}) {
        this.src = src;
        this.currentSrc = src;
        this.crossOrigin = null;
        this.paused = true;
        this.ended = false;
        this.playbackRate = 1;
        this.duration = duration;
        this.trueTime = 0;
        this.currentTime = 0;
        this.quantum = quantum;
        this._sinceUpdate = 0;
        this.signal = signal;
        this.listeners = {};
        this.readyState = 4;
    }
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
    removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter(f => f !== fn); }
    play() { this.paused = false; (this.listeners.play || []).forEach(fn => fn()); return Promise.resolve(); }
    pause() { this.paused = true; }
    tick(dt) {
        if (this.paused || this.ended) return;
        this.trueTime += dt * this.playbackRate;
        if (isFinite(this.duration) && this.trueTime >= this.duration) {
            this.trueTime = this.duration;
            this.currentTime = this.duration;
            this.ended = true;
            this.paused = true;
            return;
        }
        this._sinceUpdate += dt;
        if (!this.quantum || this._sinceUpdate >= this.quantum) {
            this._sinceUpdate = 0;
            this.currentTime = this.trueTime;
        }
    }
}

function loadEngine({ audio = null, location = 'http://localhost:5173/', legacy = null } = {}) {
    const sandbox = { module: { exports: {} }, console, setTimeout, clearTimeout, Promise, URL };
    sandbox.window = sandbox;
    sandbox.location = { href: location, origin: new URL(location).origin };
    sandbox.document = { addEventListener() {}, removeEventListener() {} };
    if (audio) sandbox.AudioContext = audio;
    if (legacy) sandbox.RealisticFace = legacy;
    vm.createContext(sandbox);
    vm.runInContext(SOURCE, sandbox, { filename: ENGINE_PATH });
    return { Engine: sandbox.module.exports, sandbox };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const ARKIT_COUNT = 52;
let rangeViolations = [];
function validateFrame(frame, label) {
    const keys = Object.keys(frame.blendshapes);
    if (keys.length !== ARKIT_COUNT) rangeViolations.push(`${label}: ${keys.length} keys`);
    for (const k of keys) {
        const v = frame.blendshapes[k];
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
            rangeViolations.push(`${label}: ${k}=${v}`);
        }
    }
    for (const k of ['pitch', 'yaw', 'roll', 'x', 'y', 'z']) {
        if (!Number.isFinite(frame.head[k])) rangeViolations.push(`${label}: head.${k}=${frame.head[k]}`);
    }
    for (const k of ['yaw', 'pitch']) {
        if (!Number.isFinite(frame.gaze[k])) rangeViolations.push(`${label}: gaze.${k}=${frame.gaze[k]}`);
    }
    if (!Number.isFinite(frame.amplitude) || frame.amplitude < 0 || frame.amplitude > 1) {
        rangeViolations.push(`${label}: amplitude=${frame.amplitude}`);
    }
    if (typeof frame.speaking !== 'boolean') rangeViolations.push(`${label}: speaking not boolean`);
}

function lcg(seed) {
    let s = seed >>> 0;
    return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

const LT_TEXT = 'Gerbiami kolegos, siūlau balsuoti už šį įstatymo projektą! Ar pritariate? '
    + 'Biudžetas 2025 metams numato 3,5 % augimą; tačiau TS-LKD frakcija tam nepritaria… Dėkoju.';
const EN_TEXT = 'Dear colleagues, I propose that we vote for this bill today! Do you agree? '
    + 'The budget for 2025 foresees growth of 3.5 percent; however, the opposition objects. Thank you.';
const bilabialGap = bs => Math.max(0, bs.jawOpen - bs.mouthClose)
    + 0.5 * (bs.mouthLowerDownLeft + bs.mouthUpperUpLeft) * 0.5 + 0.4 * bs.mouthFunnel;

// ---------------------------------------------------------------------------
// 1. Ranges in every mode, dt robustness
// ---------------------------------------------------------------------------
section('Output completeness and ranges');
{
    const { Engine } = loadEngine();
    check(Engine.ARKIT_NAMES.length === ARKIT_COUNT && new Set(Engine.ARKIT_NAMES).size === ARKIT_COUNT, '52 unique ARKit names');
    const rnd = lcg(7);
    const runMode = (label, setup, seconds) => {
        const e = new Engine({ language: label.includes('EN') ? 'en' : 'lt' });
        e.setPersona({ seed: label, energy: 0.8, personality: 'agresyvus, aistringas', tone: 'ironiškas' });
        setup(e);
        let t = 0;
        let f = null;
        let n = 0;
        while (t < seconds) {
            let dt = 1 / 144 + rnd() * (1 / 20 - 1 / 144);
            if (rnd() < 0.002) dt = 0.5 + rnd() * 3; // tab switch spikes
            f = e.update(dt);
            validateFrame(f, label);
            t += dt;
            n += 1;
            if (e.getDebugState().mode === 'idle' && label !== 'idle') setup(e);
        }
        return { e, f, n };
    };
    rangeViolations = [];
    runMode('text LT', e => e.speakText(LT_TEXT, 1), 90);
    runMode('text EN', e => e.speakText(EN_TEXT, 1.3), 90);
    runMode('idle', () => {}, 120);
    check(rangeViolations.length === 0, 'all values finite and in range (text LT/EN, idle)', rangeViolations.slice(0, 5).join('; '));

    const e = new Engine({ language: 'lt' });
    const f0 = e.update(1 / 60);
    for (const dt of [NaN, -1, 0, Infinity, 1e9, undefined, '0.016', null]) {
        const f = e.update(dt);
        validateFrame(f, `dt=${dt}`);
    }
    e.speakText(LT_TEXT, 1);
    for (const dt of [NaN, 3, 0, 1e-9]) validateFrame(e.update(dt), `speaking dt=${dt}`);
    check(rangeViolations.length === 0, 'weird dt values never produce NaN/out-of-range', rangeViolations.slice(0, 5).join('; '));
    check(e.update(1 / 60) === f0, 'frame object is reused (no per-frame allocation of the result)');
}

// ---------------------------------------------------------------------------
// 2. Lip closure on bilabials, rounding on o/u
// ---------------------------------------------------------------------------
section('Articulation: bilabial closure, labiodental tuck, rounding');
function articulationStats(text, language, rate = 1) {
    const { Engine } = loadEngine();
    const e = new Engine({ language });
    e.setPersona({ seed: 'articulation', energy: 0.5 });
    e.speakText(text, rate);
    const segs = e.getDebugState().track.segs;
    const per = segs.map(() => ({ minGap: Infinity, maxRound: 0, maxJaw: 0, maxPress: 0, maxRollLower: 0 }));
    for (let i = 0; i < 60 * 12; i++) {
        const f = e.update(1 / 60);
        const st = e.getDebugState();
        if (st.mode === 'idle') break;
        const tt = st.textTime;
        const bs = f.blendshapes;
        segs.forEach((s, k) => {
            if (tt >= s.start && tt <= s.end + 0.02) {
                const p = per[k];
                p.minGap = Math.min(p.minGap, bilabialGap(bs));
                p.maxRound = Math.max(p.maxRound, bs.mouthFunnel + bs.mouthPucker);
                p.maxJaw = Math.max(p.maxJaw, bs.jawOpen);
                p.maxPress = Math.max(p.maxPress, (bs.mouthPressLeft + bs.mouthPressRight) / 2);
                p.maxRollLower = Math.max(p.maxRollLower, bs.mouthRollLower);
            }
        });
    }
    return { segs, per };
}
for (const [text, lang] of [['Mama, papa, bomba ir pupa. Prašome balsuoti!', 'lt'], ['Bob may move a pub map, maybe.', 'en']]) {
    const { segs, per } = articulationStats(text, lang);
    const bil = segs.map((s, i) => [s, per[i]]).filter(([s]) => s.seal);
    const worst = Math.max(...bil.map(([, p]) => p.minGap));
    check(bil.length >= 6, `${lang}: found bilabial segments (${bil.length})`);
    check(worst < 0.05, `${lang}: lips close on every p/b/m (worst min lip gap ${worst.toFixed(3)} < 0.05)`);
    check(Math.min(...bil.map(([, p]) => p.maxPress)) > 0.15, `${lang}: lips press on bilabials`);
    const aa = segs.map((s, i) => [s, per[i]]).filter(([s]) => s.phone === 'a' || s.phone === 'aa' || s.phone === 'ae');
    const meanOpen = aa.reduce((acc, [, p]) => acc + p.maxJaw, 0) / Math.max(1, aa.length);
    check(meanOpen > 0.25, `${lang}: open vowels open the jaw (mean peak jawOpen ${meanOpen.toFixed(2)})`);
}
{
    const { segs, per } = articulationStats('Oho, kur tu buvai? Uodas ūžia, o mūsų ūkis auga. Vėl fiksuojame.', 'lt');
    const rounded = segs.map((s, i) => [s, per[i]]).filter(([s]) => ['o', 'u', 'uu'].includes(s.phone));
    const minRound = Math.min(...rounded.map(([, p]) => p.maxRound));
    check(rounded.length >= 8, `rounded vowel segments found (${rounded.length})`);
    check(minRound > 0.4, `lips round on every o/u/ū (min peak funnel+pucker ${minRound.toFixed(2)} > 0.4)`);
    const spread = segs.map((s, i) => [s, per[i]]).filter(([s]) => s.phone === 'ii' || s.phone === 'ee');
    const meanSpreadRound = spread.reduce((a, [, p]) => a + p.maxRound, 0) / Math.max(1, spread.length);
    check(meanSpreadRound < minRound, `spread vowels are less rounded than o/u (${meanSpreadRound.toFixed(2)})`);
    const ff = segs.map((s, i) => [s, per[i]]).filter(([s]) => s.tuck);
    check(ff.length >= 2 && Math.min(...ff.map(([, p]) => p.maxRollLower)) > 0.25, 'f/v tuck the lower lip (mouthRollLower)');
}

// ---------------------------------------------------------------------------
// 3. Determinism per seed
// ---------------------------------------------------------------------------
section('Determinism');
{
    const { Engine } = loadEngine();
    const run = (seed) => {
        const e = new Engine({ language: 'lt' });
        e.setPersona({ seed, energy: 0.6, personality: 'ramus, analitiškas' });
        const frames = [];
        for (let i = 0; i < 600; i++) {
            if (i === 120) e.speakText(LT_TEXT, 1);
            const f = e.update(1 / 60);
            frames.push(JSON.stringify(f));
        }
        return frames;
    };
    const a = run('Vardenis Pavardenis');
    const b = run('Vardenis Pavardenis');
    const c = run('Kita Narė');
    check(a.every((s, i) => s === b[i]), 'same seed ⇒ identical frames');
    const differing = a.filter((s, i) => s !== c[i]).length;
    check(differing > 500, `different seed ⇒ different output (${differing}/600 frames differ)`);
}

// ---------------------------------------------------------------------------
// 4. Blink statistics
// ---------------------------------------------------------------------------
section('Blink statistics');
for (const [label, persona] of [['neutral', { seed: 'blink-a', energy: 0.5 }],
    ['nervous', { seed: 'blink-b', energy: 0.8, personality: 'nervingas' }],
    ['calm', { seed: 'blink-c', energy: 0.2, personality: 'ramus, santūrus' }]]) {
    const { Engine } = loadEngine();
    const e = new Engine({ language: 'lt' });
    e.setPersona(persona);
    const dt = 1 / 60;
    let prev = 0;
    const onsets = [];
    let closedFrames = 0;
    let doubles = 0;
    const seconds = 600;
    for (let i = 0; i < seconds * 60; i++) {
        const v = e.update(dt).blendshapes.eyeBlinkLeft;
        const t = i * dt;
        if (v > 0.7 && prev <= 0.7) {
            if (onsets.length && t - onsets[onsets.length - 1] < 0.6) doubles += 1;
            onsets.push(t);
        }
        if (v > 0.7) closedFrames += 1;
        prev = v;
    }
    const perMin = onsets.length / (seconds / 60);
    const intervals = onsets.slice(1).map((t, i) => t - onsets[i]);
    const minInt = Math.min(...intervals);
    const meanClosedMs = closedFrames / Math.max(1, onsets.length) * dt * 1000;
    console.log(`  ${label}: ${perMin.toFixed(1)} blinks/min, min interval ${minInt.toFixed(2)} s, `
        + `max interval ${Math.max(...intervals).toFixed(1)} s, lid >70% closed ${meanClosedMs.toFixed(0)} ms/blink, doubles ${doubles}`);
    check(perMin >= 6 && perMin <= 30, `${label}: blink rate plausible (6..30/min)`);
    check(minInt >= 0.2, `${label}: no overlapping blinks`);
    check(meanClosedMs > 40 && meanClosedMs < 220, `${label}: blink closure duration plausible`);
    check(Math.max(...intervals) <= 12.5, `${label}: no gap longer than ~10 s`);
}

// ---------------------------------------------------------------------------
// 5. Audio sync: playbackRate changes, coarse currentTime, onset realignment
// ---------------------------------------------------------------------------
section('Audio-attached: clock tracking, realignment, gating');
{
    const state = { instances: [], sourceCalls: 0, resumeCalls: 0 };
    const { Engine } = loadEngine({ audio: makeAudioContextClass(state) });
    const e = new Engine({ language: 'lt' });
    e.setPersona({ seed: 'audio', energy: 0.6 });
    const text = 'Siūlau balsuoti už šį įstatymo projektą. Prašau pritarti šiam svarbiam pasiūlymui.';
    const el = new MockAudioElement({ quantum: 0.25 });
    e.attachAudioElement(el, text, { language: 'lt' });
    const track = e.getDebugState().track;
    const pe1 = track.events.find(ev => ev.type === 3).t;
    const ps2 = track.phraseStarts[1];
    const stretch = 1.15;
    const lead = 0.15;
    const m1End = lead + pe1 * stretch;
    const m2 = m1End + 0.7; // audio pause much longer than the text's nominal 0.42 s
    const mEnd = m2 + (track.speechEnd - ps2) * stretch;
    el.signal = (t) => {
        const inP1 = t >= lead && t < m1End;
        const inP2 = t >= m2 && t < mEnd;
        if (!inP1 && !inP2) return { amp: 0 };
        const env = 0.35 + 0.65 * Math.max(0, Math.sin(2 * Math.PI * 4.5 * t));
        return { amp: 0.25 * env, fric: Math.sin(t * 37) > 0.85 };
    };
    el.play();
    const dt = 1 / 60;
    let real = 0;
    let maxClockErr = 0;
    let checkedP2 = false;
    let p2Err = NaN;
    let silenceJaw = 0;
    let speechJaw = 0;
    let checkedHalfway = false;
    let durationSet = false;
    while (!el.ended && real < 30) {
        real += dt;
        el.playbackRate = real < 2 ? 1 : real < 4 ? 1.5 : 0.75;
        if (!durationSet && real > 0.5) { el.duration = mEnd + 0.25; durationSet = true; } // metadata arrives late
        el.tick(dt);
        const f = e.update(dt);
        validateFrame(f, 'audio');
        const st = e.getDebugState();
        if (real > 0.3) maxClockErr = Math.max(maxClockErr, Math.abs(st.mediaTime - el.trueTime));
        const tm = el.trueTime;
        if (!checkedP2 && tm >= m2 + 0.12) {
            checkedP2 = true;
            p2Err = st.textTime - (ps2 + (tm - m2) / stretch);
        }
        // window starts 0.2 s of wall time after the silence begins (media time runs at playbackRate)
        if (tm > m1End + 0.2 * el.playbackRate && tm < m2 - 0.05) silenceJaw = Math.max(silenceJaw, f.blendshapes.jawOpen);
        if ((tm > lead + 0.3 && tm < m1End - 0.1) || (tm > m2 + 0.2 && tm < mEnd - 0.1)) speechJaw = Math.max(speechJaw, f.blendshapes.jawOpen);
        if (!checkedHalfway && tm > lead + pe1 * stretch * 0.5) {
            checkedHalfway = true;
            const expected = (tm - lead) / stretch;
            check(Math.abs(st.textTime - expected) < 0.12, `text track follows audio mid-phrase 1 (err ${(st.textTime - expected).toFixed(3)} s)`);
        }
    }
    const st = e.getDebugState();
    check(state.sourceCalls === 1, 'MediaElementSource created exactly once');
    check(st.analysis === 'live', `analysis state live (${st.analysis})`);
    check(maxClockErr < 0.06, `media clock tracks currentTime under playbackRate changes + 250 ms quantised updates (max err ${maxClockErr.toFixed(3)} s)`);
    check(Math.abs(p2Err) < 0.08, `onset after pause re-aligns text track to phrase 2 (err ${p2Err.toFixed(3)} s)`);
    check(silenceJaw < 0.06, `mouth closes during real audio silence (max jawOpen ${silenceJaw.toFixed(3)})`);
    check(speechJaw > 0.2, `jaw moves during audio speech (max jawOpen ${speechJaw.toFixed(3)})`);
    check(el.ended && !e.update(dt).speaking, 'speaking=false after audio ended');
    // Replay the same element (cached source must be reused).
    el.ended = false; el.trueTime = 0; el.currentTime = 0;
    e.attachAudioElement(el, text, { language: 'lt' });
    el.play();
    for (let i = 0; i < 60; i++) { el.tick(dt); e.update(dt); }
    const e2 = new Engine({ language: 'lt' });
    e2.attachAudioElement(el, text);
    for (let i = 0; i < 30; i++) { el.tick(dt); validateFrame(e2.update(dt), 'second engine'); }
    check(state.sourceCalls === 1, 'cached source reused across re-attach and across engines (WeakMap)');
}

// Audio-only (no text): visemes from analysis.
{
    const state = { instances: [], sourceCalls: 0, resumeCalls: 0 };
    const { Engine } = loadEngine({ audio: makeAudioContextClass(state) });
    const e = new Engine();
    const el = new MockAudioElement({ duration: 4, signal: t => (t > 0.2 && t < 3.5)
        ? { amp: 0.2 * (0.3 + 0.7 * Math.max(0, Math.sin(2 * Math.PI * 4 * t))) } : { amp: 0 } });
    e.attachAudioElement(el, '', {});
    el.play();
    let maxJaw = 0;
    let minJawSpeech = 1;
    for (let i = 0; i < 60 * 4; i++) {
        el.tick(1 / 60);
        const f = e.update(1 / 60);
        validateFrame(f, 'audio-only');
        if (el.trueTime > 0.5 && el.trueTime < 3.3) {
            maxJaw = Math.max(maxJaw, f.blendshapes.jawOpen);
            minJawSpeech = Math.min(minJawSpeech, f.blendshapes.jawOpen);
        }
    }
    check(maxJaw > 0.15 && maxJaw - minJawSpeech > 0.08, `audio-only mode produces syllabic jaw motion (${minJawSpeech.toFixed(2)}..${maxJaw.toFixed(2)})`);
}

// ---------------------------------------------------------------------------
// 6. Web Audio edge cases: taint, already wired, suspended, cross-origin, legacy
// ---------------------------------------------------------------------------
section('Web Audio edge cases');
async function edgeCases() {
    const text = 'Gerbiami kolegos, siūlau balsuoti už šį įstatymo projektą!';
    // CORS-tainted / dead analyser → text-only animation.
    {
        const state = { instances: [], sourceCalls: 0, resumeCalls: 0 };
        const { Engine } = loadEngine({ audio: makeAudioContextClass(state, { tainted: true }) });
        const e = new Engine();
        const el = new MockAudioElement({ duration: 4.5, signal: () => ({ amp: 0.2 }) });
        e.attachAudioElement(el, text, { language: 'lt' });
        el.play();
        let jawLate = 0;
        for (let i = 0; i < 60 * 4; i++) {
            el.tick(1 / 60);
            const f = e.update(1 / 60);
            validateFrame(f, 'tainted');
            if (el.trueTime > 1.5 && el.trueTime < 3.8) jawLate = Math.max(jawLate, f.blendshapes.jawOpen);
        }
        check(e.getDebugState().analysis === 'dead', 'all-zero analyser detected as unavailable');
        check(jawLate > 0.15, `falls back to text+currentTime animation (max jaw ${jawLate.toFixed(2)})`);
    }
    // Element already wired elsewhere → createMediaElementSource throws.
    {
        const state = { instances: [], sourceCalls: 0, resumeCalls: 0 };
        const { Engine } = loadEngine({ audio: makeAudioContextClass(state, { throwOnSource: true }) });
        const e = new Engine();
        const el = new MockAudioElement({ duration: 4 });
        let threw = false;
        try {
            e.attachAudioElement(el, text);
            el.play();
            let jaw = 0;
            for (let i = 0; i < 180; i++) { el.tick(1 / 60); jaw = Math.max(jaw, e.update(1 / 60).blendshapes.jawOpen); }
            check(jaw > 0.15, 'already-wired element still animates from text');
        } catch (err) { threw = true; }
        check(!threw, 'InvalidStateError from createMediaElementSource never reaches caller');
        e.attachAudioElement(el, text);
        check(state.sourceCalls === 1, 'failed element is not retried on re-attach');
    }
    // Suspended context: never wire while suspended (would mute audio); wire after resume.
    {
        const state = { instances: [], sourceCalls: 0, resumeCalls: 0, initialState: 'suspended' };
        const { Engine } = loadEngine({ audio: makeAudioContextClass(state) });
        const e = new Engine();
        const el = new MockAudioElement({ duration: 4, signal: () => ({ amp: 0.2 }) });
        e.attachAudioElement(el, text);
        check(state.sourceCalls === 0, 'no MediaElementSource while AudioContext is suspended');
        check(state.resumeCalls >= 1, 'resume() requested');
        await new Promise(r => setTimeout(r, 5));
        el.play();
        for (let i = 0; i < 60; i++) { el.tick(1 / 60); e.update(1 / 60); }
        check(state.sourceCalls === 1, 'wired after the context resumed');
        check(['probing', 'live'].includes(e.getDebugState().analysis), 'analysis active after late wiring');
    }
    // Context that never resumes → stays text-timed, no wiring.
    {
        const state = { instances: [], sourceCalls: 0, resumeCalls: 0, initialState: 'suspended', allowResume: false };
        const { Engine } = loadEngine({ audio: makeAudioContextClass(state) });
        const e = new Engine();
        const el = new MockAudioElement({ duration: 4 });
        e.attachAudioElement(el, text);
        el.play();
        let jaw = 0;
        for (let i = 0; i < 180; i++) { el.tick(1 / 60); jaw = Math.max(jaw, e.update(1 / 60).blendshapes.jawOpen); }
        await new Promise(r => setTimeout(r, 5));
        check(state.sourceCalls === 0 && jaw > 0.15, 'never-resumed context: element left untouched, text-timed animation');
    }
    // Cross-origin src without CORS → do not wire (would output silence).
    {
        const state = { instances: [], sourceCalls: 0, resumeCalls: 0 };
        const { Engine } = loadEngine({ audio: makeAudioContextClass(state) });
        const e = new Engine();
        const el = new MockAudioElement({ src: 'https://cdn.example.org/a.mp3', duration: 3 });
        e.attachAudioElement(el, text);
        el.play();
        for (let i = 0; i < 60; i++) { el.tick(1 / 60); e.update(1 / 60); }
        check(state.sourceCalls === 0, 'cross-origin media without crossOrigin is not routed through Web Audio');
        const el2 = new MockAudioElement({ src: 'https://cdn.example.org/b.mp3', duration: 3 });
        el2.crossOrigin = 'anonymous';
        e.attachAudioElement(el2, text);
        check(state.sourceCalls === 1, 'CORS-enabled cross-origin media is wired');
    }
    // Element already wired by the legacy RealisticFace → reuse its analyser.
    {
        const state = { instances: [], sourceCalls: 0, resumeCalls: 0 };
        const Ctx = makeAudioContextClass(state);
        const legacyCtx = new Ctx();
        const el = new MockAudioElement({ duration: 3, signal: () => ({ amp: 0.2 }) });
        const analyser = legacyCtx.createAnalyser();
        analyser.element = el;
        analyser.fftSize = 1024;
        function RealisticFace() {}
        RealisticFace._audioCtx = legacyCtx;
        RealisticFace._sources = new WeakMap([[el, { source: {}, analyser }]]);
        const { Engine } = loadEngine({ audio: Ctx, legacy: RealisticFace });
        const e = new Engine();
        e.attachAudioElement(el, text);
        el.play();
        for (let i = 0; i < 60; i++) { el.tick(1 / 60); e.update(1 / 60); }
        check(state.sourceCalls === 0 && e.getDebugState().analysis === 'live', 'reuses legacy RealisticFace analyser for pre-wired element');
    }
    // No Web Audio at all (Node / very old browsers).
    {
        const { Engine } = loadEngine();
        const e = new Engine();
        const el = new MockAudioElement({ duration: 3 });
        e.attachAudioElement(el, text);
        el.play();
        let jaw = 0;
        for (let i = 0; i < 120; i++) { el.tick(1 / 60); jaw = Math.max(jaw, e.update(1 / 60).blendshapes.jawOpen); }
        check(jaw > 0.15, 'no AudioContext available → text+currentTime animation');
        check(e.attachAudioElement(null, text) === false && e.getDebugState().mode === 'text', 'null element falls back to speakText');
    }
}
await edgeCases();

// ---------------------------------------------------------------------------
// 7. stop() / detach / repeated attach
// ---------------------------------------------------------------------------
section('Lifecycle');
{
    const state = { instances: [], sourceCalls: 0, resumeCalls: 0 };
    const { Engine } = loadEngine({ audio: makeAudioContextClass(state) });
    const e = new Engine();
    e.speakText(LT_TEXT, 1);
    let maxJaw = 0;
    for (let i = 0; i < 90; i++) maxJaw = Math.max(maxJaw, e.update(1 / 60).blendshapes.jawOpen);
    e.stop();
    const f1 = e.update(1 / 60);
    const jumpOk = f1.blendshapes.jawOpen <= maxJaw + 0.01;
    let f = f1;
    for (let i = 0; i < 60; i++) f = e.update(1 / 60);
    check(jumpOk && !f.speaking, 'stop() ends speech without a jump');
    check(f.blendshapes.jawOpen < 0.03 && f.blendshapes.mouthFunnel < 0.02 && f.blendshapes.mouthPucker < 0.02,
        `returns to neutral mouth within 1 s (jaw ${f.blendshapes.jawOpen.toFixed(3)})`);

    rangeViolations = [];
    const els = [0, 1, 2].map(() => new MockAudioElement({ duration: 2, signal: () => ({ amp: 0.15 }) }));
    let threw = false;
    try {
        for (let r = 0; r < 60; r++) {
            const el = els[r % 3];
            el.ended = false; el.trueTime = 0; el.currentTime = 0;
            e.attachAudioElement(el, r % 2 ? LT_TEXT : '', { language: 'lt' });
            el.play();
            for (let i = 0; i < 7; i++) { el.tick(1 / 60); validateFrame(e.update(1 / 60), 'reattach'); }
            if (r % 4 === 0) e.detachAudio();
            if (r % 5 === 0) e.stop();
            if (r % 7 === 0) e.speakText('Ačiū.', 2);
        }
    } catch (err) { threw = err; }
    check(!threw, 'repeated attach/detach/stop/speak never throws', String(threw));
    check(rangeViolations.length === 0, 'repeated attach/detach keeps outputs valid', rangeViolations.slice(0, 3).join('; '));
    check(state.sourceCalls === 3, `one source per element (${state.sourceCalls})`);
    e.destroy();
    validateFrame(e.update(1 / 60), 'destroyed');
    check(rangeViolations.length === 0, 'update after destroy still valid');

    // Text-mode rate scaling.
    const e2 = new Engine();
    const d1 = e2.speakText(LT_TEXT, 1);
    const d2 = e2.speakText(LT_TEXT, 2);
    let tEnd = 0;
    for (let i = 0; i < 60 * 20; i++) { e2.update(1 / 60); if (!e2.getDebugState().speaking) { tEnd = i / 60; break; } }
    check(Math.abs(d2 - d1 / 2) < 0.6 && Math.abs(tEnd - d2) < 0.2, `speakText rate scales timing (${d1.toFixed(2)} s → ${d2.toFixed(2)} s, ended at ${tEnd.toFixed(2)} s)`);
}

// ---------------------------------------------------------------------------
// 8. Persona modulation & performance
// ---------------------------------------------------------------------------
section('Persona and performance');
{
    const { Engine } = loadEngine();
    const measure = (persona) => {
        const e = new Engine();
        e.setPersona(persona);
        let headMotion = 0;
        let brow = 0;
        let smile = 0;
        let prevPitch = 0;
        let n = 0;
        for (let rep = 0; rep < 3; rep++) {
            e.speakText(LT_TEXT, 1);
            for (let i = 0; i < 60 * 12; i++) {
                const f = e.update(1 / 60);
                headMotion += Math.abs(f.head.pitch - prevPitch);
                prevPitch = f.head.pitch;
                brow += f.blendshapes.browDownLeft;
                smile += f.blendshapes.mouthSmileLeft + f.blendshapes.mouthSmileRight;
                n += 1;
            }
        }
        return { headMotion, brow: brow / n, smile: smile / n };
    };
    const calm = measure({ seed: 'p', energy: 0.15, personality: 'ramus, santūrus' });
    const hot = measure({ seed: 'p', energy: 0.95, personality: 'agresyvus, aistringas' });
    const warm = measure({ seed: 'p', energy: 0.5, personality: 'šiltas, draugiškas' });
    console.log(`  head pitch path calm ${calm.headMotion.toFixed(2)} vs passionate ${hot.headMotion.toFixed(2)}; browDown ${calm.brow.toFixed(3)} vs ${hot.brow.toFixed(3)}; smile warm ${warm.smile.toFixed(3)} vs aggressive ${hot.smile.toFixed(3)}`);
    check(hot.headMotion > calm.headMotion * 1.3, 'energetic/aggressive persona gestures more');
    check(hot.brow > calm.brow, 'aggressive persona has lower brows');
    check(warm.smile > hot.smile, 'warm persona smiles more than aggressive');

    const e = new Engine();
    e.speakText(LT_TEXT.repeat(4), 1);
    const N = 20000;
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < N; i++) e.update(1 / 60);
    const us = Number(process.hrtime.bigint() - t0) / 1000 / N;
    console.log(`  update(): ${us.toFixed(1)} µs/frame (text mode)`);
    check(us < 200, 'update() is cheap (< 200 µs/frame in Node)');
}

console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
