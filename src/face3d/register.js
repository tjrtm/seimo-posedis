/*
 * SeimasTalkingHead – synchronous facade for the WebGL talking head.
 *
 * Imported statically by src/main.jsx so `window.SeimasTalkingHead` exists
 * before React mounts and before the legacy controller
 * (public/legacy/seimas_stream_enhanced.js) is initialised.  The heavy
 * renderer (three.js, ~12 MB head asset) is loaded lazily with a dynamic
 * import; every call made in the meantime is recorded and replayed.
 *
 * Fallback order if WebGL2 is unavailable, the assets fail to load or the
 * GPU context is lost: RealisticFace (2D canvas) → AnimatedFace (legacy).
 *
 * Public API (same as RealisticFace):
 *   new SeimasTalkingHead('chambersView')
 *   .setSpeaker({ name, party, title, gender, personality, tone }, { onShown })
 *        onShown(info) fires when the new face is on screen (mid-dissolve in
 *        3D, immediately for the 2D faces) so the lower third can follow.
 *   .prepareSpeaker(info)                  (hint: pre-build the next speaker)
 *   .concealPendingFace()                  (last resort: hide the old face
 *        while a requested one is still being built; shown again with the
 *        next delivered onShown, a 2D fallback or destroy)
 *   .syncWithAudioElement(audioEl, text)   .detachExternalAudio()
 *   .speak(text, rate) → Promise            .setRate(rate)
 *   .setLanguage('lt' | 'en')              .stop()   .destroy()
 *   SeimasTalkingHead.resumeAudio()        (call from a user gesture)
 */

const LANGUAGE_KEY = 'seimas_session_language';

function storedLanguage() {
    try {
        return localStorage.getItem(LANGUAGE_KEY) === 'en' ? 'en' : 'lt';
    } catch (error) {
        return 'lt';
    }
}

const COPY = {
    lt: {
        loading: 'Ruošiamas transliacijos vaizdas…',
        fallback: 'Supaprastintas 2D vaizdas: 3D grafika šiame įrenginyje nepasiekiama.'
    },
    en: {
        loading: 'Preparing the broadcast picture…',
        fallback: 'Simplified 2D view: 3D graphics are unavailable on this device.'
    }
};

function hasWebGL2() {
    try {
        return Boolean(document.createElement('canvas').getContext('webgl2'));
    } catch (error) {
        return false;
    }
}

function ensureConcealStyle() {
    if (document.getElementById('seimas-head-conceal-style')) return;
    const style = document.createElement('style');
    style.id = 'seimas-head-conceal-style';
    style.textContent = '.seimas-head-concealed canvas { visibility: hidden !important; }';
    document.head.appendChild(style);
}

class SeimasTalkingHead {
    constructor(containerId) {
        this.containerId = containerId;
        this.container = typeof containerId === 'string' ? document.getElementById(containerId) : containerId;
        if (!this.container) throw new Error('SeimasTalkingHead: container not found: ' + containerId);
        this.kind = 'loading';          // 'loading' | '3d' | 'fallback' | 'none'
        this.supportsSpeakerSync = true;  // setSpeaker(info, { onShown }) is honoured
        this._shown = null;             // latest onShown not yet delivered
        this._concealEl = null;         // placeholder over a hidden stale face
        this.impl = null;
        this.destroyed = false;
        // Recorded state replayed into whichever implementation ends up active.
        this.state = { speaker: null, rate: 1, language: storedLanguage(), audio: null, text: '' };
        if (window.__SEIMAS_FORCE_2D_FACE__ || !hasWebGL2()) {
            this._useFallback(new Error('WebGL2 unavailable'));
        } else {
            this._showLoading();
            this.ready = this._load3d();
        }
    }

    // Placeholder shown while the 3D chunk and assets load; the renderer
    // clears the container when its canvas is attached.
    _showLoading() {
        const el = document.createElement('div');
        el.className = 'seimas-head-loading';
        el.setAttribute('role', 'status');
        el.innerHTML = '<div class="seimas-head-loading__silhouette"></div><div class="seimas-head-loading__bar"><i></i></div><span></span>';
        el.querySelector('span').textContent = COPY[this.state.language].loading;
        this.loadingEl = el;
        this.container.appendChild(el);
    }

    _clearLoading() {
        if (this.loadingEl && this.loadingEl.parentNode) this.loadingEl.parentNode.removeChild(this.loadingEl);
        this.loadingEl = null;
    }

    _showFallbackNote() {
        const note = document.createElement('div');
        note.className = 'seimas-head-note';
        note.textContent = COPY[this.state.language].fallback;
        this.container.appendChild(note);
        setTimeout(() => note.classList.add('is-hidden'), 7000);
        setTimeout(() => { if (note.parentNode) note.parentNode.removeChild(note); }, 7800);
    }

    async _load3d() {
        let renderer = null;
        try {
            const { HeadRenderer } = await import('./head_renderer.js');
            if (this.destroyed) return;
            renderer = new HeadRenderer(this.container, { language: this.state.language });
            renderer.onFatal = error => this._useFallback(error);
            if (this.state.speaker) renderer.setSpeaker(this.state.speaker, { onShown: this._takeShown() });
            renderer.setRate(this.state.rate);
            await renderer.init();
            if (this.destroyed) {
                renderer.destroy();
                return;
            }
            if (this.kind !== 'loading') {   // a fatal error already switched us over
                renderer.destroy();
                return;
            }
            this._clearLoading();
            this.impl = renderer;
            this.kind = '3d';
            this._replay({ speaker: false });
            window.dispatchEvent(new CustomEvent('seimas:talking-head', { detail: { kind: '3d' } }));
        } catch (error) {
            console.warn('Seimas 3D head unavailable, using 2D face:', error);
            if (renderer && renderer !== this.impl) {
                try { renderer.destroy(); } catch (e) { /* ignore */ }   // release the GL context
            }
            this._useFallback(error);
        }
    }

    _useFallback(error) {
        if (this.destroyed || this.kind === 'fallback' || this.kind === 'none') return;
        const previous = this.impl;
        this.impl = null;
        if (previous) {
            try { previous.destroy(); } catch (e) { /* ignore */ }
        }
        this._clearLoading();
        this._reveal();
        this.container.innerHTML = '';
        this._flushShown();
        const candidates = [window.RealisticFace, window.AnimatedFace].filter(c => typeof c === 'function');
        for (const Face of candidates) {
            try {
                this.impl = new Face(this.container.id || this.containerId);
                this.kind = 'fallback';
                break;
            } catch (e) {
                console.error('Seimas face fallback failed:', e);
            }
        }
        if (!this.impl) {
            this.kind = 'none';
            return;
        }
        if (error) {
            console.info('Seimas talking head: using 2D fallback (' + (error.message || error) + ').');
            if (!window.__SEIMAS_FORCE_2D_FACE__) this._showFallbackNote();
        }
        // An audio element already bound to the engine's Web Audio graph cannot be
        // rebound by the 2D face (one MediaElementSource per element), so only
        // replay speaker and rate after a mid-session switch.
        this._replay({ audio: !previous });
        window.dispatchEvent(new CustomEvent('seimas:talking-head', { detail: { kind: 'fallback' } }));
    }

    _replay({ speaker = true, audio = true } = {}) {
        const impl = this.impl;
        if (!impl) return;
        const s = this.state;
        if (typeof impl.setLanguage === 'function') impl.setLanguage(s.language);
        if (typeof impl.setRate === 'function') impl.setRate(s.rate);
        if (speaker && s.speaker && typeof impl.setSpeaker === 'function') impl.setSpeaker(s.speaker);
        if (audio && s.audio && !s.audio.paused && !s.audio.ended && typeof impl.syncWithAudioElement === 'function') {
            impl.syncWithAudioElement(s.audio, s.text);
        }
    }

    _call(method, ...args) {
        const impl = this.impl;
        if (impl && typeof impl[method] === 'function') return impl[method](...args);
        return undefined;
    }

    setSpeaker(info, { onShown = null } = {}) {
        this.state.speaker = info ? Object.assign({}, info) : null;
        this._shown = onShown ? { cb: onShown, info } : null;
        if (!onShown) this._reveal();
        if (this.kind === '3d' && this.impl) {
            this.impl.setSpeaker(info, { onShown: this._takeShown() });
            return;
        }
        this._call('setSpeaker', info);
        // 2D faces switch instantly; while the 3D renderer is still loading the
        // placeholder shows no face, so the caption need not wait either.
        this._flushShown();
    }

    prepareSpeaker(info) {
        if (this.kind === '3d' && this.impl && typeof this.impl.prepareSpeaker === 'function') this.impl.prepareSpeaker(info);
    }

    // Wraps the pending onShown so only the latest request is ever delivered.
    _takeShown() {
        const entry = this._shown;
        if (!entry) return null;
        return () => {
            if (this._shown !== entry) return;
            this._shown = null;
            this._reveal();
            try { entry.cb(entry.info); } catch (error) { console.warn('Seimas talking head: onShown failed', error); }
        };
    }

    // Hides the face on screen while a requested speaker is still pending (the
    // caller is about to label the picture with the new name), behind the
    // bilingual loading placeholder. No-op when nothing is pending.
    concealPendingFace() {
        if (!this._shown || this.kind !== '3d' || this._concealEl) return false;
        ensureConcealStyle();
        // (A class, so a dissolve snapshot of the old face that the renderer
        // adds meanwhile stays hidden too.)
        this.container.classList.add('seimas-head-concealed');
        const el = document.createElement('div');
        el.className = 'seimas-head-loading';
        el.setAttribute('role', 'status');
        el.innerHTML = '<div class="seimas-head-loading__silhouette"></div><div class="seimas-head-loading__bar"><i></i></div><span></span>';
        el.querySelector('span').textContent = COPY[this.state.language].loading;
        this._concealEl = el;
        this.container.appendChild(el);
        return true;
    }

    _reveal() {
        if (!this._concealEl) return;
        if (this._concealEl.parentNode) this._concealEl.parentNode.removeChild(this._concealEl);
        this._concealEl = null;
        // The dissolve snapshot still shows the old face: drop it.
        for (const el of this.container.querySelectorAll('.seimas-head3d-dissolve')) el.parentNode.removeChild(el);
        this.container.classList.remove('seimas-head-concealed');
    }

    _flushShown() {
        const deliver = this._takeShown();
        if (deliver) deliver();
    }

    syncWithAudioElement(audioElement, text) {
        this.state.audio = audioElement || null;
        this.state.text = text || '';
        this._call('syncWithAudioElement', audioElement, text);
    }

    detachExternalAudio() {
        this.state.audio = null;
        this._call('detachExternalAudio');
    }

    speak(text, rate) {
        const result = this._call('speak', text, rate);
        return result && typeof result.then === 'function' ? result : Promise.resolve();
    }

    setRate(rate) {
        this.state.rate = rate || 1;
        this._call('setRate', this.state.rate);
    }

    setLanguage(language) {
        this.state.language = language === 'en' ? 'en' : 'lt';
        for (const holder of [this.loadingEl, this._concealEl]) {
            const label = holder && holder.querySelector('span');
            if (label) label.textContent = COPY[this.state.language].loading;
        }
        this._call('setLanguage', this.state.language);
    }

    stop() {
        this.state.audio = null;
        this._call('stop');
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this._reveal();
        this._flushShown();
        this._clearLoading();
        this._call('destroy');
        this.impl = null;
    }

    static resumeAudio() {
        const Engine = window.SeimasFaceAnimationEngine;
        if (Engine && typeof Engine.resumeAudio === 'function') {
            try { Engine.resumeAudio(); } catch (error) { /* ignore */ }
        }
    }
}

if (typeof window !== 'undefined') {
    window.SeimasTalkingHead = SeimasTalkingHead;
    window.dispatchEvent(new CustomEvent('seimas:talking-head-registered'));
}

export default SeimasTalkingHead;
