# Repository Guidelines

## Project Structure & Module Organization
- `src/` (React) – primary UI, layout, and controls (`App.jsx`, hooks, styles).
- `public/legacy/seimas_stream_enhanced.js` – core simulation, AI integration, timeline, storage (shared by React + Node archyvas API).
- `public/legacy/animated_face.js` – optional speaking face animation (attached globally).
- `src/face3d/` – WebGL (three.js) synthetic talking head. `register.js` is imported by `src/main.jsx` and exposes `window.SeimasTalkingHead` (same API as `RealisticFace`: `setSpeaker`, `syncWithAudioElement`, `speak`, `setRate`, `setLanguage`, `stop`, `detachExternalAudio`, `destroy`, plus `setSpeaker(info, { onShown })`, `prepareSpeaker(info)`, `concealPendingFace()` and `supportsSpeakerSync`); the renderer is lazy-loaded (bilingual loading placeholder) and falls back to `RealisticFace` → `AnimatedFace` without WebGL2, assets or after a lost context (bilingual note).
  - `head_renderer.js` scene/camera/loop and speaker changes: builds run as generators in per-frame slices (`_buildSpeaker`, using `buildWardrobeSteps` and `hair.buildStaged`), never mutate state the live head uses until `_swapIn`, warm programs/buffers offscreen, then dissolve (450 ms); only the latest request wins. `lastSwitch` records timings and the hair tier.
  - Framing: interview close-up on a fixed ~85 mm lens (16° vertical); wide frames show ~0.44 m with the eyes on the upper third, narrow/tall frames dolly back (up to 0.66 m) to keep the shoulders and room for the lower third.
  - Quality: hair tiers `high`/`medium`/`low` (`HAIR_TIERS`) are prefixes of a shuffled strand order, switched with `setDrawRange` (no rebuild). The start tier comes from a GPU guess; `_adaptQuality` lowers resolution to 0.85, then the hair tier, then the remaining resolution, and steps back up with hysteresis. `window.__SEIMAS_HEAD3D_HAIR_TIER__` forces a tier.
  - Other modules: `persona.js` (deterministic synthetic persona: structural feature amounts, resting expression, incisor show and idle style on their own random stream), `head_asset.js` (mesh, identity modes; load-time 1:4 subdivision of lips/inner lip edge, nose tip/nostrils and lid margins – original vertices stay a prefix so source indices remain valid), `sculpt.js` (identity sculpting: age folds, per-persona eyes/nose/lips/chin/cheekbones/brows within normal adult ranges, level mouth corners, resting lip seal), `skin_material.js`/`photo_skin.js`/`eye_mouth_materials.js`/`shader_lib.js` (materials), `hair.js` (strand grooms), `wardrobe.js` (clothing, glasses, jewellery), `studio.js`/`post.js` (lights, backdrop, post), `idle_driver.js` (`IdleFaceDriver` when the engine is missing; `IdleStyle` per-persona mannerisms layered over either driver).
  - `shader_lib.js` holds shared shading: a 16-tap Vogel soft key-light shadow (`softenKeyShadow`/`SOFT_SHADOW_PARS`, used by skin, eye and mouth materials) and the mouth-cavity view-factor model (`mouthCavityView`/`Ambient`/`Bounce`) shared by inner lips, gums, tongue and teeth so they match across material borders.
  - `photo_skin.js` lazy-loads two same-sex `skin_photo_*.jpg` detail maps per persona (LRU of 4) plus `skin_photo_smear.png`; tone still comes from the shader's chromophore model, and procedural skin is the fallback.
  - Hair shadow pass draws only the sparse `shadow` strand prefix with wider ribbons. `measureNeck` returns `profile` (raw max), `smooth` and `mean`; collars hug the neck via `mean` (never inside the raw radius).
  - Name and face must never disagree: the legacy controller applies the lower third from `onShown` (same frame as the face); `armSpeakerStrapGuard` is a last resort (`SPEAKER_STRAP_GUARD_MS`, 150 s) that calls `concealPendingFace()` before applying the new name. Keep both when touching `displayEvent`.
- `dev/face_lab.html` + `src/face3d/dev/face_lab.js` – dev-only harness (`window.lab`: `setSpeaker`, `pose`, `speakAt`, `framing`, `hairTier`, `skinDebug`, `stats`; `?hair=`, `?q=`, `?w=`/`?h=`; fixed quality, `high` hair by default).
- `tools/face_assets/*.py` – asset generators: `build_head_mesh.py` (+ `ict_mesh.py`), `build_skin_textures.py`, `patch_lip_mask.py` (rebuilds only the lip channel of `skin_maps.png`), `transfer_photo_skin.py`, `build_photo_smear.py`, `build_backdrop.py`; `build_hair_cards.py` is an evaluation tool (its output is not shipped).
- `public/legacy/face_animation_engine.js` – lip-sync/expression engine (`window.SeimasFaceAnimationEngine`, owns the Web Audio graph); test with `npm run test:face`.
- `public/legacy/realistic_face.js` – 2D canvas fallback face.
- `public/legacy/face_assets/` – head mesh (derived from ICT-FaceKit, MIT), procedural skin masks/normals and backdrop, plus photo-derived fine skin detail (`skin_photo_*.jpg`, `skin_photo_smear.png`) re-projected from anonymous CC0 MakeHuman system skins: only pores, capillaries and fine lines, no facial shape or colouring, so identities stay synthetic. Every third-party asset must be listed in `CREDITS.md`. Regenerate with `tools/face_assets/*.py`.
- `public/legacy/seimas_members_data.js` – embedded member metadata for offline use.
- `seimas/` – 141 member profiles as Markdown (`First_Lastname-####.md`).
- `sessions/` – generated transcripts (JSON); kept empty by default (`.gitkeep`).
- `README.md` and other docs – product overview and usage.

## Runtime Services & Build Commands
- **Web assets**: run `npm install && npm run dev` (Vite) and open `http://localhost:5173`. Production preview via `npm run preview`. Legacy HTML serving is no longer supported.
- **Local TTS**: start Speaches (`cd speaches && docker compose -f compose.cpu.yaml up speaches`). Configure `ALLOW_ORIGINS=["http://127.0.0.1:5500","http://localhost:8000"]` when serving via dev servers to avoid CORS blocks.
- **Model preparation**: download the Kokoro TTS model once (`uvx speaches-cli model download speaches-ai/Kokoro-82M-v1.0-ONNX`) or add aliases in `speaches/model_aliases.json`.
- Quick data check: load the React UI and open the member modal; `window.SEIMAS_MEMBERS_DATA` is injected via `public/legacy/seimas_members_data.js`.

- React/JSX: functional components with hooks, 4‑space indentation, single quotes, semicolons. Legacy controllers remain ES6 classes.
- Keep legacy modules dependency‑free (vanilla JS) but feel free to use React ecosystem inside `src/`.
- Filenames: snake_case for JS/HTML; member profiles keep Lithuanian diacritics and use `First_Lastname-####.md`.
- Prefer small, focused methods; document non‑obvious logic with brief comments.

## Localization Rules
- Session language toggle lives in the setup panel (`#sessionLanguageSelect`). Default is Lithuanian (`lt`); English (`en`) is optional.
- Language choice informs prompt scaffolding, OpenAI system instructions, live updates, and persists in `localStorage` (`seimas_session_language`).
- When adding content, ensure strings exist for both languages or clearly document if a feature remains Lithuanian-only.

## Generation Modes
- The UI exposes a two-option toggle (`#generationModeToggle`). `local` mode routes transcripts to Ollama (`http://localhost:11434/api/chat`) and uses Speaches for TTS. `remote` mode uses OpenAI GPT-5-mini + gpt-4o-mini-tts.
- Keep `this.generationMode` in sync with the toggle, persist via `seimas_generation_mode`, and update `this.currentTTSOptions` whenever the mode or TTS settings change.
- Local mode validation requires both `localOllamaBaseUrlInput` and `localOllamaModelInput`. Remote mode requires an OpenAI API key starting with `sk-`.
- When extending functionality, always add provider-aware copy (statuses, logs, docs) so we never assume Speaches or OpenAI is the only pipeline.

- Manual verification in modern Chromium/Firefox:
  - Playback controls, timeline updates, and speaker info update correctly.
  - Transcript generation flow works with an API key and saves to `sessions/` when permitted.
  - No errors in DevTools console.
- Use the React modal to validate member data loads and ensure `SEIMAS_MEMBERS_DATA` is attached before initialization.
- Talking head: speaker changes swap to a new synthetic identity with the lower third changing in the same frame (never a name over another speaker's face), the mouth follows TTS audio from any provider (or text timing when TTS is off), and the console shows no WebGL errors. Use `http://localhost:5173/dev/face_lab.html` (dev only) to inspect identities and poses. Identities must stay synthetic – never add photos, scans or likeness tuning of real members.
- Local TTS smoke test: with Speaches running, enable the TTS checkbox, confirm POST `http://localhost:8000/v1/audio/speech` returns 200 and that generated audio plays in the timeline.

## Commit & Pull Request Guidelines
- Commits: imperative present; concise subject (<72 chars). Use type prefixes when helpful (e.g., `feat:`, `fix:`, `docs:`). Example: `fix: handle missing Three.js dependency`.
- PRs: clear description, scope, testing steps, and before/after notes. Link related issues. Include screenshots/GIFs for UI changes.
- Do not commit large generated session JSON by default; include small, representative samples only when necessary.

## Security & Configuration Tips
- Never commit API keys. Enter keys via the UI; storage remains local.
- Keep assets local; avoid adding external network calls.
- If adding new data files, prefer JSON/MD under `seimas/` or `sessions/` with clear naming.
- For Speaches deployments, keep `.env` out of source control. When exposing dev servers, prefer explicit `ALLOW_ORIGINS` rather than `"*"`, and document any additional ports stakeholders might hit.
