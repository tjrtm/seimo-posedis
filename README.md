# Seimas AI Live Stream Generator

Lietuvos Respublikos Seimo posėdžių simuliatorius su ChatGPT plano, OpenAI API, xAI (Grok) ir lokalia (Ollama + Speaches) integracija. Programa skirta naudoti savo kompiuteryje. Generuoja realistiškus parlamentinius posėdžius su visais 141 Seimo nariu.

![Seimas AI Generator: gyvas posėdžio vaizdas su 3D sintetiniu kalbėtoju](docs/screenshots/ui-live-console.jpg)

### Kas nauja / What's new

- **3D kalbanti galva** – WebGL (three.js) sintetinis avataras kiekvienam kalbėtojui: oda su porų lygio detalėmis, plaukų gijos, akiniai, barzdos, apranga, lūpų sinchronizacija iš TTS garso arba vien iš teksto. / WebGL synthetic talking head per speaker with pore-level skin detail, strand hair, glasses, beards, wardrobe and lip-sync from TTS audio or text timing.
- **Sintetinės tapatybės** – išvaizda deterministiškai generuojama iš vardo ir frakcijos; tikrų Seimo narių atvaizdai nenaudojami. / Looks are generated deterministically from name and party; no likenesses of real members.
- **Transliacijos kadras** – interviu stambus planas, titrai (vardas, frakcija, citata) keičiasi kartu su veidu, kalbėtojai keičiami sklandžiu perėjimu. / Interview close-up framing, a lower third that changes with the face, dissolves between speakers.
- **Prisitaikanti kokybė** – trys plaukų kokybės lygiai ir automatinis raiškos mažinimas silpnesniuose GPU; be WebGL2 rodomas 2D veidas. / Three hair tiers and automatic resolution scaling on weaker GPUs; 2D face fallback without WebGL2.
- **Reali Seimo darbotvarkė** – nustatymuose galima pasirinkti tikrą darbotvarkės klausimą iš Seimo atvirų duomenų kaip posėdžio temą. / Optionally pick a real agenda item from Seimas open data as the session topic.
- **ChatGPT plano režimas** ir atnaujinta šviesi sąsaja. / ChatGPT plan mode and a refreshed light interface.

## 🚀 Greitas startas

```bash
npm install      # įdiegti priklausomybes (vieną kartą)
npm run dev      # paleisti dev serverį
```

Atidarykite naršyklėje adresą, kurį parodo Vite (paprastai **http://localhost:5173**; jei portas užimtas, Vite pasirenka kitą, pvz. `5174`).

## ChatGPT prisijungimas ir posėdžio generavimas

ChatGPT režimu stenogramą galima generuoti su tinkamos paskyros ChatGPT plano limitais, neįvedant OpenAI API rakto.

1. Paleiskite `npm install` ir `npm run dev` **tame pačiame kompiuteryje, kuriame naudojate naršyklę**.
2. Atidarykite `http://localhost:5173` arba Vite parodytą `localhost` adresą.
3. Atidarykite **⚙️ Nustatymai → Generavimo tiekėjas → ChatGPT**.
4. Spauskite **Continue with ChatGPT**. OpenAI lange prisijunkite ir suteikite leidimą naudoti ChatGPT planą.
5. Grįžkite į Seimas programą, palaukite, kol įsikels paskyros modeliai, ir pasirinkite stenogramos modelį.
6. Įveskite temą, pasirinkite kalbą ir spauskite **🚀 Generuoti Seimo posėdį**.

**Balsai:** šis režimas naudoja atskirą vietinį **Speaches** serverį. Jo adresą ir modelį nustatykite **Lokalus** kortelėje, tada grįžkite į **ChatGPT**. Jei balsų nereikia, palikite įgarsinimą išjungtą. ChatGPT prisijungimas nesuteikia prieigos prie OpenAI API įgarsinimo.

**Paleidimas:** veikia per `npm run dev` arba `npm run build` ir `npm run preview`. Vien statinių `dist/` failų nepakanka: prisijungimui ir generavimui reikalingi vietiniai Node maršrutai. Prisijungimo callback veikia per `127.0.0.1` pasirinktame laisvame porte. Šiam vietiniam srautui nereikia iš anksto įvesti client ID ar client secret.

**Paskyra:** prieinami modeliai ir generavimo limitai priklauso nuo paskyros. OAuth duomenys įrašomi į Git ignoruojamą `.chatgpt/` aplanką, o API raktų režimai lieka atskirai. Norėdami pakeisti paskyrą, spauskite **Atsijungti / Sign out**, tada prisijunkite iš naujo.

**Patikrinimo būsena:** build ir sintetiniai stream testai patikrinti; tikras OpenAI prisijungimas ir posėdžio generavimas su vartotojo paskyra dar nepatvirtinti. Žinomi funkcionalumo trūkumai: atsijungimo metu vykstantis tokeno atnaujinimas gali atkurti prisijungimą; paskyrai be el. pašto lauko modelių sąrašas gali neįsikelti.

**English:** Run Seimas and your browser on the same computer, open the app through `localhost`, select **ChatGPT**, and click **Continue with ChatGPT**. Authorize plan usage, return, choose an account-provided model, and generate a session. Speech uses a separate local Speaches server. Live account authorization remains unverified; the sign-out race and missing-email model-loading issue remain unresolved.

Išsamus vadovas: [ChatGPT plan session generation](docs/chatgpt-signin.md).

## Sąsajos ekrano nuotraukos

### Gyvas posėdžio vaizdas

![Gyvas posėdžio transliacijos vaizdas su 3D kalbančia galva, titrais ir įvykių juosta](docs/screenshots/ui-live-console.jpg)

### 3D kalbanti galva iš arti

![Sintetinio kalbėtojo stambus planas su titrais salės fone](docs/screenshots/talking-head-closeup.jpg)

### Sintetinės tapatybės

Dvylika iš 141 deterministiškai sugeneruotų kalbėtojų – skirtingas amžius, šukuosenos, akiniai, barzdos ir apranga. Veidai sintetiniai ir neatkuria tikrų žmonių. / Twelve of the 141 deterministically generated speakers; the faces are synthetic and depict no real person.

![Dvylikos sintetinių kalbėtojų galerija](docs/screenshots/talking-head-identities.jpg)

### Nustatymai ir generavimo tiekėjai

![Nustatymų modalas su tema, realia Seimo darbotvarke ir Lokalaus, OpenAI, ChatGPT bei xAI tiekėjų kortelėmis](docs/screenshots/ui-settings-modal.jpg)

### Mobilus vaizdas

<img src="docs/screenshots/ui-mobile.jpg" alt="Mobilus Seimas AI Generator vaizdas su 3D kalbančia galva" width="375">

## 🔑 Išbandymas be API rakto (offline peržiūra)

**Programą galima visiškai išbandyti be jokio API rakto** – tiesiog importuokite jau sugeneruotą sesiją su garsu. Repozitorijoje yra paruoštas pavyzdys: [`test-import-offline-preview.zip`](test-import-offline-preview.zip) (posėdžio JSON + iš anksto sugeneruoti `.mp3` balsai).

1. Paleiskite programą (`npm run dev`) ir atidarykite ją naršyklėje.
2. Viršutinėje juostoje spauskite **📥 Importuoti**.
3. Failų lange pasirinkite **`test-import-offline-preview.zip`** (galima rinktis ir kelis failus arba aplanką su `*.json` + `audio/`).
4. Sesija įsikels iškart – matysite posėdžio pavadinimą, kalbėtojus ir darbotvarkę. Spauskite **▶️ Paleisti**.
5. Balsai grojami tiesiai iš ZIP archyvo, **API raktas nereikalingas** ir nesiunčiama jokia užklausa į išorę. Garso generavimas (TTS) reikalingas tik tada, kai norite sukurti **naują** posėdį pasirinktu tiekėju.

> 💡 Patarimas: importuotą sesiją galima vėl eksportuoti per **📦 Eksportuoti** – gausite tokį patį `.zip`, tinkamą pakartotinei peržiūrai be papildomų kaštų.

## 🖥️ Platus vaizdo srautas (šoninio skydelio slėpimas)

Po vaizdo grotuvu, valdiklių eilutėje, yra mygtukas **⛶ Platus vaizdas**. Jį paspaudus dešinysis skydelis (būsena / rezultatai / statistika) paslepiamas, o kalbantis veidas išsiplečia per visą plotį – patogu transliacijai ar pristatymui. Pakartotinis paspaudimas (**◀ Rodyti skydelį**) jį grąžina. Pasirinkimas įsimenamas naršyklėje.

## ⚙️ Nustatymai (modalas)

Visi konfigūracijos laukai dabar atidaromi per **⚙️ piktogramą** viršutinėje juostoje (arba mygtuką **✨ Generuoti posėdį**) ir rodomi moderniame modaliniame lange virš posėdžio turinio. Modalas tvarkingai suskirstytas į tris sekcijas: *Tema ir kalba*, *Generavimo tiekėjas* (Lokalus / OpenAI / ChatGPT / xAI) ir *Įgarsinimas*. Uždaroma kryžiuku, paspaudus už lango arba klavišu `Esc`.

## Stakeholder Brief
- **Status (2025-11-15):** Feature-complete beta. Core simulator, bilingual prompt scaffolding, and local text-to-speech now run inside a React + Vite SPA (`src/App.jsx`) backed by the legacy simulation controller.
- **Value Proposition:** Enables communications, policy, and research teams to dry-run plenary debates with controllable topics, factions, and scripted realism before public sessions. Delivers JSON transcripts, live-playback UI, and optional audio for debriefs or press prep.
- **Required Inputs:** 
  - *None for a quick demo* — import `test-import-offline-preview.zip` via **📥 Importuoti** to replay a fully generated session (with audio) without any key.
  - For generating new sessions, one of: an authorized eligible ChatGPT account for plan usage, an OpenAI-compatible API key, an xAI (Grok) API key, or a local Ollama stack. Speech is configured separately.
  - Running Speaches server on the stakeholder device (`http://localhost:8000/v1`) with at least one Kokoro-derived TTS model downloaded (local mode only).
  - (For local simulations) An Ollama instance with the chosen LLM pulled locally (e.g., `ollama pull llama3.1:70b`).
- **UI Highlights:** refreshed light React interface with a dark broadcast stage with a settings modal (⚙️ icon), four provider cards (Local / OpenAI / ChatGPT / xAI Grok), a collapsible sidebar for wide-screen video, bilingual prompts, and contextual status badges improves stakeholder demos without extra configuration.
- **Data Residency & Privacy:** Local mode stays on Ollama + Speaches. Remote mode calls the configured OpenAI-compatible Responses and TTS endpoints. Outputs and settings are stored locally in browser storage or session files. ChatGPT OAuth credentials are stored by the local Node integration in `.chatgpt/`; generation requests are sent to the selected provider.
- **Evaluation Checklist:** 
  1. Run `npm install && npm run dev`, then open `http://localhost:5173`.
  2. Fill topic + choose Lithuanian/English.
  3. Configure Ollama/Speaches or OpenAI-compatible endpoint details, then enable TTS if audio is needed.
  4. Generate a full session and confirm JSON download + optional audio playback.
- **Next Milestones:** (a) plug-in Lithuanian-native TTS voices once a model is integrated into Speaches, (b) add regression tests for bilingual prompts, (c) expose summarized analytics per session for executive dashboards.

## Funkcijos

### 🏛️ Pilnas Seimas
- **141 Seimo narys** su individualiais profiliais
- Tikros frakcijos: LSDP, TS-LKD, Nemuno aušra, DSVL, Liberalai, LVŽS, LLRA-KŠS ir kt.
- Autentiški asmenybės profiliai su tikslais, gebėjimais ir apribojimais

### 🤖 AI Stenogramų generavimas
- **OpenAI-compatible Responses API** integracija su pasirenkamu baziniu URL, stenogramos modeliu ir request options JSON
- Ypač detalūs pasisakymai su argumentais ir statistikomis
- 50-60 įvykių su išsamiais 150-400 žodžių tekstais
- Personalizuotos kalbos pagal kiekvieno nario ideologiją
- Realūs ekonominiai duomenys ir tarptautiniai pavyzdžiai
- Gilios diskusijos su tarpusavio klausimais ir atsakymais

### 💾 Sesijų archyvavimas
- `npm run dev` ir `npm run preview` paleidžia Node API (`POST /api/sessions`), kuris automatiškai išsaugo sugeneruotas stenogramas į `sessions/` katalogą (poaplankyje pagal sesijos datą).
- Naršyklėje stenogramos atsisiunčiamos JSON formatu arba įrašomos pasirinktame aplanke naudojant Failų sistemos API, jeigu nenaudojate Node API.
- `sessions/` kataloge kaupiama chronologinė posėdžių istorija JSON formatu ir garso išklotinėms paruoštuose aplankuose.

### 🗓️ Reali Seimo darbotvarkė (pasirinktinai)
- Nustatymų skiltyje **Reali Seimo darbotvarkė** pasirinkite sesiją ir posėdį – darbotvarkės klausimai įkeliami iš Seimo atvirų duomenų (`apps.lrs.lt/sip`, CC BY 4.0) tiesiai naršyklėje.
- Pasirinktas klausimas tik užpildo temos lauką – jį galima redaguoti prieš generuojant; numatytoji tema lieka laisvai įvedama.
- Duomenys kaupiami naršyklėje 6 val.; šaltiniui nepasiekiant naudojama paskutinė išsaugota kopija.

### 🌐 Dvikalbė generacija
- Vienu jungikliu pasirinkite lietuvių (numatytoji) arba anglų kalbą
- Parinktis veikia tiek GPT stenogramoms, tiek tiesioginiams atnaujinimams
- Kalbos pasirinkimas įsimenamas naršyklėje, tad nereikia keisti kiekvieną kartą

### ⚙️ Keturi generavimo režimai
- **🔒 Lokalus režimas:** stenogramos kuriamos per jūsų Ollama serverį, balsai – per Speaches TTS. Galima nurodyti Ollama modelį, temperatūrą, `num_predict` ir papildomą `options` JSON.
- **ChatGPT režimas:** prisijunkite per **Continue with ChatGPT**, pasirinkite paskyrai prieinamą modelį ir generuokite stenogramą su ChatGPT plano limitais. Balsams naudojamas vietinis Speaches; OpenAI API raktas stenogramai nereikalingas.
- **☁️ OpenAI režimas:** naudoja pasirinktą OpenAI arba OpenAI-compatible Responses endpointą stenogramoms ir atskirą `/audio/speech` TTS endpointą balsams.
- **🚀 xAI (Grok) režimas:** stenogramos kuriamos per OpenAI-suderinamą Grok `/chat/completions` endpointą (`grok-4`, `grok-4-fast`, `grok-3-mini` ir kt.), o balsai – per xAI Grok `/v1/tts` (balsai *Eve, Ara, Leo, Rex, Sal* priskiriami automatiškai pagal kalbėtojo lytį).
- Visais režimais galima pasirinkti kalbą ir stenogramos modelį. API adresai, papildomi JSON ir audio nustatymai priklauso nuo tiekėjo; ChatGPT režimas naudoja fiksuotą OpenAI Responses adresą ir paskyros modelių sąrašą. Tiekėjas perjungiamas kortelėmis nustatymų modale.

### 🌿 Moderni šviesi sąsaja
- Šviesi, rami darbo erdvė su tamsiu transliacijos kadru kalbėtojui.
- Aiškios kortelės, segmentuotas režimų perjungimas, fokusas į skaitomumą ir prieinamumą.
- Patogūs statusiniai pranešimai (per Speaches/OpenAI) leidžia greitai diagnozuoti būseną.

### 📺 Gyvas transliavimas
- Tikras LRT stiliaus dizainas
- Real-time posėdžio eigos simuliacija
- Interaktyvus timeline su žymekliais
- Keičiami atkūrimo greičiai (0.25x-10x) su slow motion

### 🗣️ 3D kalbanti galva (sintetinis avataras)
- WebGL (three.js) galva su 52 ARKit blendshape'ais, akimis, dantimis ir liežuviu; lūpų sinchronizacija valdoma `public/legacy/face_animation_engine.js` (`window.SeimasFaceAnimationEngine`) – iš TTS audio (Speaches, OpenAI ar xAI) arba vien iš teksto, kai įgarsinimas išjungtas.
- Kiekvienam kalbėtojui deterministiškai sugeneruojama **sintetinė** išvaizda (veido forma, odos tonas, amžius, šukuosena, akiniai, barzda, apranga partijos spalvomis) – niekada nebandoma atkurti tikro žmogaus ir nenaudojamos Seimo narių nuotraukos. Smulkiai odos tekstūrai (poros, kapiliarai) naudojami bendri CC0 MakeHuman odos žemėlapiai, perprojektuoti į galvos atlasą (`skin_photo_*.jpg`); odos tonas visada skaičiuojamas šeideryje.
- Visi failai lokalūs (`public/legacy/face_assets/`, licencijos – `CREDITS.md`); jokių papildomų tinklo užklausų.
- Jei WebGL2 nepasiekiamas, nepavyksta įkelti failų ar prarandamas WebGL kontekstas, automatiškai naudojamas 2D `RealisticFace`, o po jo – senasis `AnimatedFace`.
- Lūpų sinchronizacijos testai: `npm run test:face`. Kūrėjo stendas: `npm run dev` ir `http://localhost:5173/dev/face_lab.html` (į build neįtraukiamas).
- *EN:* Synthetic WebGL talking head driven by the face animation engine (audio from any TTS provider, or text-only timing). Identities are generated from the speaker's name/party seed and never depict the real person; fine skin texture comes from generic CC0 MakeHuman skin maps re-projected onto the head atlas (`skin_photo_*.jpg`, lazy-loaded, procedural fallback), while skin tone is always computed in the shader. Falls back to the 2D face when WebGL2 or the assets are unavailable, or the WebGL context is lost.

**Architektūra / Architecture (`src/face3d/`)**

| Failas / File | Paskirtis / Purpose |
|---|---|
| `register.js` | Fasadas `window.SeimasTalkingHead` (importuojamas `src/main.jsx`): tingiai įkelia rendererį, rodo įkėlimo vietos rezervavimą ir dvikalbę 2D atsarginio režimo žinutę, perduoda `setSpeaker(info, { onShown })` ir `prepareSpeaker(info)`. / Facade: lazy-loads the renderer, bilingual loading placeholder and 2D-fallback note, forwards `setSpeaker(info, { onShown })` and `prepareSpeaker(info)`. |
| `head_renderer.js` | Scena, kamera (~85 mm; plačiame kadre interviu stambus planas ~0,44 m aukščio, akys viršutiniame trečdalyje; siauri/aukšti kadrai atitraukiami, kad tilptų pečiai ir titrai), kadrų ciklas, kalbėtojo keitimas. / Scene, camera (~85 mm; interview close-up ~0.44 m tall in wide frames with the eyes on the upper third; narrow/tall frames dolly back to keep the shoulders and room for the lower third), frame loop, speaker changes. |
| `head_asset.js`, `sculpt.js`, `persona.js` | Galvos tinklelis ir blendshape'ai (įkeliant papildomai padalijamos lūpos, šnervės ir vokų kraštai; originalios viršūnės lieka pradžioje), sintetinės tapatybės skulptūra (galvos dydis, lyties bruožai, veido pilnumas, jaunatviška minkštųjų audinių struktūra ir amžiaus raukšlės), deterministinė persona iš vardo/partijos. / Head mesh + blendshapes (lips, nostrils and lid margins are subdivided at load time; the original vertices stay as a prefix), synthetic identity sculpting (head size, sex cues, facial fullness, youthful soft-tissue structure and age folds), deterministic persona from name/party. |
| `skin_material.js`, `photo_skin.js`, `eye_mouth_materials.js`, `shader_lib.js` | Odos (ir krūtinės odos), akių, burnos medžiagos; `photo_skin.js` tingiai įkelia du CC0 odos detalių žemėlapius kalbėtojui (LRU talpykla – 4, nepavykus – procedūrinė oda, vienas įspėjimas); `shader_lib.js` – bendras deformacijos kodas ir burnos ertmės matomumo modelis (vidinės lūpos, dantenos, liežuvis, dantys šviečiami vienodai); oda ir drabužiai minkštą pagrindinės šviesos šešėlį filtruoja 16 taškų. / Skin (incl. chest skin), eye and mouth materials; `photo_skin.js` lazy-loads two CC0 skin-detail maps per speaker (LRU cache of 4, procedural skin and a single warning on failure); `shader_lib.js` holds the shared deform code and the mouth-cavity view-factor model shared by inner lips, gums, tongue and teeth; skin and clothing filter the soft key-light shadow with 16 taps. |
| `hair.js` | Plaukų, antakių, blakstienų, barzdų gijos (`buildStaged` – etapais); plaukų linijos ir pavienės gijos (`hair-fine`), antakiai ir blakstienos maišomi su tikru sub-pikseliniu padengimu (be gylio įrašymo). / Strand grooms (`buildStaged` for staged builds); hairline and flyaway strands (`hair-fine`), brows and lashes blend with true sub-pixel coverage (no depth write). |
| `wardrobe.js` | Liemuo, marškiniai/palaidinė, kaklaraištis, švarkas, akiniai, papuošalai (`buildWardrobeSteps` – etapais); apykaklės pritaikomos pagal išmatuotą kaklo profilį (`measureNeck`). / Torso, shirts/blouses, ties, jackets, glasses, jewellery (`buildWardrobeSteps` for staged builds); collars are fitted to the measured neck profile (`measureNeck`). |
| `studio.js`, `post.js`, `idle_driver.js` | Apšvietimas ir fonas (salė), transliacijos post-procesas, atsarginis judesių šaltinis be animacijos variklio (`IdleFaceDriver`). / Lights + chamber backdrop, broadcast post chain, idle motion when the engine is missing (`IdleFaceDriver`). |

- **Kalbėtojo keitimas / Speaker change:** nauja tapatybė kuriama etapais per kelis kadrus (sena galva toliau animuojama), šeideriai ir buferiai „pašildomi“ ne ekrane, tada keičiama po 450 ms perėjimu. Laimi tik paskutinė užklausa; `onShown` iškviečiamas perėjimo viduryje, todėl titrai (vardas, partija, citata) keičiasi kartu su veidu. Valdiklis iš anksto paruošia kitą kalbėtoją (`prepareSpeaker`). / The new identity is built in slices across frames while the old head keeps animating, programs and buffers are warmed offscreen, then swapped under a 450 ms dissolve. Only the latest request wins; `onShown` fires at the dissolve midpoint so the lower third changes with the face. The controller pre-builds the next speaker.
- **Vardas ir veidas / Name and face:** titrai (vardas, partija, citata) keičiami per `onShown`, todėl kartu su veidu; galioja tik paskutinė užklausa. Jei `onShown` neateina per 10 s, vardas parodomas vis tiek (atsarginis laikmatis `seimas_stream_enhanced.js`). / The lower third is applied from `onShown`, so it changes with the face; only the latest request applies. If `onShown` has not arrived after 10 s, a safety timeout applies the name anyway.
- **Plaukų kokybės lygiai / Hair quality tiers:** `high` / `medium` (~58 % gijų) / `low` (~33 %), perjungiami be perstatymo (sumaišyta gijų tvarka + `setDrawRange`, platesnės gijos kompensuoja tankį). Pradinis lygis parenkamas pagal GPU (programinis / integruotas / mobilus – žemesnis); `_adaptQuality` pirmiausia mažina raišką iki 0,85, tada plaukų lygį, tada likusią raišką, ir atstato su histereze. Priverstinai: `window.__SEIMAS_HEAD3D_HAIR_TIER__`, stende `?hair=medium` arba `lab.hairTier('low')`. / Switched without a rebuild (shuffled strand order + `setDrawRange`, wider ribbons keep the hair full). The initial tier comes from a GPU guess (software / integrated / mobile start lower); `_adaptQuality` lowers resolution to 0.85, then the hair tier, then the rest of the resolution, and steps back up with hysteresis. Force one with `window.__SEIMAS_HEAD3D_HAIR_TIER__`, or `?hair=medium` / `lab.hairTier('low')` in the lab (which defaults to `high`); the current tier is in `stats.hairTier` and `lastSwitch.hairTier`.
- **Ištekliai / Assets:** `public/legacy/face_assets/` (`ict_head.bin/json`, `skin_*.png`, `skin_photo_*.jpg`, `backdrop.jpg`, `CREDITS.md`); generatoriai `tools/face_assets/` (`build_head_mesh.py` + `ict_mesh.py`, `build_skin_textures.py`, `patch_lip_mask.py`, `transfer_photo_skin.py`, `build_backdrop.py`; `build_hair_cards.py` – tik vertinimo įrankis / evaluation tool only).
- **Kūrėjo stendas / Dev harness:** `dev/face_lab.html` + `src/face3d/dev/face_lab.js` (`window.lab`: `setSpeaker`, `pose`, `speakAt`, `framing`, `hairTier`, `skinDebug`, `stats`) – tik `npm run dev`.
- **Testai / Tests:** `npm run test:face` (lūpų sinchronizacijos variklis / lip-sync engine).
- **Žinomi apribojimai / Known limitations:** kadrų dažnis priklauso nuo GPU – silpnesniuose įrenginiuose automatiškai mažinama raiška ir plaukų lygis, o programinis atvaizdavimas (be GPU) gerokai lėtesnis; be garso įrašo lūpos judinamos tik pagal teksto laiką, todėl sinchronizacija apytikslė; be WebGL2 rodomas paprastesnis 2D veidas. / Frame rate depends on the GPU – weaker devices automatically drop resolution and hair tier, and software rendering (no GPU) is much slower; without an audio clip the mouth follows text timing only, so sync is approximate; without WebGL2 the simpler 2D face is shown.

### 🔊 Speaches lokali teksto į kalbą
- Integruota su [speaches.ai](https://speaches.ai) TTS serveriu veikiančiu lokaliai
- Numatytasis modelis – `speaches-ai/Kokoro-82M-v1.0-ONNX`, prieinamas ir per `tts-1` alias
- Kiekvienam nariui parenkamas unikalus Kokoro balsas (pvz., `af_heart`, `am_echo`, `bf_emma`)
- Galite rinktis audio formatą (`mp3`, `wav`, `ogg`) ir įrašyti generuojamus failus greta sesijos
- Speaches serverio URL, modelio ID ir formatas kontroliuojami tiesiai programos UI ir saugomi naršyklėje

### 👥 Narių duomenų bazė
- Išsami visų 141 narių informacija iš viešai prieinamų šaltinių (wikipedia.lt)
- Modal dialogas su profiliais
- Paieška pagal partijas
- Detali biografinė informacija

## Naudojimas

1. **Diegimas:** paleiskite `npm install` projekto šaknyje.
2. **Dev serveris:** vykdykite `npm run dev` ir atidarykite Vite parodytą adresą (paprastai `http://localhost:5173`).
3. **Greita peržiūra be rakto:** norėdami tik pamatyti rezultatą, spauskite **📥 Importuoti** ir įkelkite `test-import-offline-preview.zip` (žr. „Išbandymas be API rakto" aukščiau). Toliau einantys žingsniai skirti **naujo** posėdžio generavimui.
4. **Nustatymai:** spauskite **⚙️** (arba **✨ Generuoti posėdį**) viršutinėje juostoje – atsidarys nustatymų modalas.
5. **Tema:** įveskite klausimą (pvz. „Ar turėtų būti įvesta 4 dienų darbo savaitė?“) ir pasirinkite kalbą (lt/en).
6. **Tiekėjas:** pasirinkite kortelę:
   - *🔒 Lokalus:* nurodykite Ollama API (`http://localhost:11434`), modelį (`llama3.1:70b`), temperatūrą/`num_predict` jei reikia, Speaches URL ir modelį bei pasirinktą audio formatą.
   - *ChatGPT:* spauskite **Continue with ChatGPT**, suteikite leidimą naudoti planą, grįžkite ir pasirinkite paskyros modelį. Balsams naudojami vietinio Speaches nustatymai.
   - *☁️ OpenAI:* pateikite API raktą/tokeną, Responses bazinį URL, stenogramos modelį, TTS bazinį URL, TTS modelį ir papildomą JSON, jei endpointui reikia nestandartinių parametrų.
   - *🚀 xAI (Grok):* pateikite xAI API raktą (`xai-...` iš `console.x.ai`), bazinį URL (`https://api.x.ai/v1`), Grok modelį (pvz. `grok-4`), TTS kalbą (`auto` arba BCP-47 kodą) ir audio formatą.
7. **Generavimas:** spauskite "🚀 Generuoti Seimo posėdį" ir, jei norite automatinio įrašymo, pasirinkite `sessions` aplanką per File System Access.
8. **Transliacija:** stebėkite gyvą simuliaciją, naudokite TTS, sesijos archyvų įrašymą ar atsisiuntimus JSON formatu. Norėdami pilno ekrano vaizdo – spauskite **⛶ Platus vaizdas**.

## Failų struktūra

```
├── index.html                          # Vite įkrovos failas + legacy skriptai
├── package.json / vite.config.js       # React build įrankiai
├── src/
│   ├── App.jsx                         # React UI (kortelės, valdikliai)
│   ├── App.css                         # Modernus tamsus stilius
│   ├── chatgpt_signin.jsx              # ChatGPT prisijungimas + modelių pasirinkimas
│   ├── face3d/                         # 3D kalbanti galva (three.js), register.js – fasadas, dev/face_lab.js
│   └── main.jsx                        # React įkrova
├── public/
│   ├── favicon.ico
│   └── legacy/
│       ├── seimas_stream_enhanced.js   # Branduolio logika + Node sesijų archyvai
│       ├── seimas_members_data.js      # 141 nario duomenys (globalus Array)
│       ├── face_animation_engine.js    # Lūpų sinchronizacija (ARKit blendshape kadrai)
│       ├── realistic_face.js           # 2D atsarginis kalbantis veidas
│       ├── animated_face.js            # Senasis veido animacijos variantas
│       └── face_assets/                # 3D galvos tinklelis, tekstūros, CREDITS.md
├── dev/face_lab.html                   # 3D galvos kūrėjo stendas (tik dev serveryje)
├── tools/face_assets/                  # Galvos tinklelio, odos tekstūrų ir fono generatoriai (Python)
├── server/
│   ├── chatgpt_auth.js                 # Vietinis OAuth, tokenų atnaujinimas ir generavimas
│   └── chatgpt_auth.test.js            # Sintetiniai stream ir užklausų testai
├── docs/chatgpt-signin.md              # ChatGPT režimo vadovas
├── seimas/                             # 141 parlamentaro profilis (Markdown)
├── sessions/                           # Sugeneruotų sesijų JSON išrašai
├── seimas_session_transcript.md        # Pavyzdinis posėdis
├── seimas_event_setup.md               # Posėdžio organizacija
└── seimas_members_assignment.md        # Narių išdėstymas salėje
```

## API Requirements

- **ChatGPT plano režimas**
  - Reikalinga tinkama ChatGPT paskyra ir leidimas naudoti plano limitus; API rakto įvesti nereikia.
  - Programa ir naršyklė paleidžiamos tame pačiame kompiuteryje per `localhost`.
  - Paskyros modeliai gaunami per `/v1/models`, stenograma – per `/v1/responses` su `store: false` ir `stream: true`.
  - Papildomi OpenAI API režimo JSON ir max output tokens nustatymai šiam režimui netaikomi.
  - Balsams atskirai paleiskite Speaches arba išjunkite įgarsinimą.
  - Plačiau: [ChatGPT prisijungimo vadovas](docs/chatgpt-signin.md).

- **Lokalus režimas (Ollama + Speaches)**
  - *Ollama:* įdiekite Ollama, paleiskite `ollama serve`, atsisiųskite pasirinktą modelį (`ollama run llama3.1:70b --system ...`). Programoje nurodykite API adresą (dažniausiai `http://localhost:11434`), modelio pavadinimą, temperatūrą, `num_predict` ir papildomą `options` JSON pagal poreikį.
  - *Speaches:* `cd speaches && docker compose -f compose.cpu.yaml up speaches`, užtikrinkite `ALLOW_ORIGINS` reikšmę (pvz., `["http://127.0.0.1:5500","http://localhost:8000"]`). Atsisiųskite Kokoro modelį ar aliasą (`uvx speaches-cli model download speaches-ai/Kokoro-82M-v1.0-ONNX`) ir UI laukuose nurodykite URL/modelį bei audio formatą.
- **Debesų režimas (OpenAI)**
  - Reikalingas OpenAI arba suderinamo endpointo API raktas/tokenas.
  - Numatytieji endpointai yra `https://api.openai.com/v1/responses` ir `https://api.openai.com/v1/audio/speech`, bet UI leidžia keisti bazinius URL ir modelius atskirai stenogramoms bei TTS.
  - Papildomas Responses JSON sujungiamas į stenogramos užklausą; reikšmė `null` pašalina pasirinktinį numatytąjį lauką, pvz. `{"reasoning": null}`.
  - Raktas saugomas lokaliai naršyklėje; kainodara priklauso nuo pasirinkto tiekėjo ir modelio.
  - Grąžinami JSON atsakymai su visa stenogramos struktūra
- **xAI (Grok) režimas**
  - Reikalingas xAI API raktas (`xai-...`) iš [console.x.ai](https://console.x.ai).
  - Stenogramos: OpenAI-suderinamas `POST https://api.x.ai/v1/chat/completions` su `model`, `messages`, `max_tokens`, `temperature` (papildomas Chat JSON sujungiamas į užklausą).
  - Balsai: `POST https://api.x.ai/v1/tts` su `text`, `voice_id`, `language` ir `output_format.codec` (`mp3` / `wav` / `pcm`). Balsai `eve`, `ara`, `leo`, `rex`, `sal` priskiriami kiekvienam kalbėtojui automatiškai pagal lytį.
  - Raktas saugomas lokaliai naršyklėje (`localStorage`); kainodara pagal xAI modelį ir TTS simbolių kiekį.
  - Be šio režimo galima naudoti ir vien importuotą `.zip` peržiūrą – jokio rakto.

## Technologijos

- **React + Vite** - SPA sąsaja (`src/App.jsx`) virš legacy simuliacijos valdiklio
- **Keturi generavimo režimai** - ChatGPT plano Responses API, OpenAI API, xAI Grok ir lokalus Ollama + Speaches
- **CSS Grid/Flexbox** - responsive dizainas, slepiamas šoninis skydelis, modalinis nustatymų langas
- **Local Storage** - API raktų ir nustatymų saugojimas naršyklėje
- **Embedded Data** - 141 narių profiliai kode (jokių HTTP užklausų)
- **three.js (WebGL2)** - sintetinė 3D kalbanti galva su PBR oda, plaukų gijomis ir kino stiliaus post-procesu
- **Store-only ZIP import/export** - offline sesijų peržiūra su garsu, be API rakto

## Pavyzdžiai

### Galimos temos:
- "Ar Lietuva turėtų įvesti 4 dienų darbo savaitę?"
- "Dirbtinio intelekto reguliavimas Lietuvoje"
- "Klimato kaitos sprendimo priemonės"
- "Mokesčių sistemos reforma"
- "Švietimo finansavimo didinimas"

### Galimi balsavimo rezultatai:
- **Už**: 89 nariai
- **Prieš**: 31 narys  
- **Susilaikė**: 18 narių

## Demonstracija

Sistemoje yra pavyzdinis posėdis temu "Dirbtinio intelekto poveikis darbo rinkai iki 2035 metų" su pilna 3 valandų stenograma.

## Saugumo pastabos

- Programa skirta vienam vartotojui savo kompiuteryje; naudokite `localhost` adresą.
- OpenAI ir xAI API raktai saugomi naršyklėje ir siunčiami pasirinktam API tiekėjui užklausoms autentifikuoti.
- ChatGPT OAuth duomenys saugomi vietiniame `.chatgpt/` aplanke; neįtraukite šio aplanko į Git ar dalijamus projekto archyvus.
- Stenogramos užklausa siunčiama pasirinktam Ollama, OpenAI, ChatGPT plano arba xAI endpointui.

## Licencija

Sukurta mokymosi ir demonstracijos tikslais. Naudoja tikrus Lietuvos Seimo narių vardus edukaciniais tikslais.
