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
 *   .setSpeaker({ name, party, title, gender, personality, tone })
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

function hasWebGL2() {
    try {
        return Boolean(document.createElement('canvas').getContext('webgl2'));
    } catch (error) {
        return false;
    }
}

class SeimasTalkingHead {
    constructor(containerId) {
        this.containerId = containerId;
        this.container = typeof containerId === 'string' ? document.getElementById(containerId) : containerId;
        if (!this.container) throw new Error('SeimasTalkingHead: container not found: ' + containerId);
        this.kind = 'loading';          // 'loading' | '3d' | 'fallback' | 'none'
        this.impl = null;
        this.destroyed = false;
        // Recorded state replayed into whichever implementation ends up active.
        this.state = { speaker: null, rate: 1, language: storedLanguage(), audio: null, text: '' };
        if (window.__SEIMAS_FORCE_2D_FACE__ || !hasWebGL2()) {
            this._useFallback(new Error('WebGL2 unavailable'));
        } else {
            this.ready = this._load3d();
        }
    }

    async _load3d() {
        let renderer = null;
        try {
            const { HeadRenderer } = await import('./head_renderer.js');
            if (this.destroyed) return;
            renderer = new HeadRenderer(this.container, { language: this.state.language });
            renderer.onFatal = error => this._useFallback(error);
            if (this.state.speaker) renderer.setSpeaker(this.state.speaker);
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
        this.container.innerHTML = '';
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
        if (error) console.info('Seimas talking head: using 2D fallback (' + (error.message || error) + ').');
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

    setSpeaker(info) {
        this.state.speaker = info ? Object.assign({}, info) : null;
        this._call('setSpeaker', info);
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
        this._call('setLanguage', this.state.language);
    }

    stop() {
        this.state.audio = null;
        this._call('stop');
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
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
