// Deterministic synthetic identity for each speaker.
//
// Every visual trait is derived from a hash of the speaker's name, party and
// persona text. The result is a plausible but entirely synthetic person: the
// face comes from random coefficients of a statistical head model, never from
// photographs, and nothing tries to resemble the real politician.

export function hashString(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}

export function mulberry32(seed) {
    let a = seed >>> 0;
    return function next() {
        a |= 0;
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function gaussian(rng) {
    const u = Math.max(1e-9, rng());
    const v = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// Same heuristics as the stream controller (Lithuanian name endings).
export function inferFemale(name) {
    const n = (name || '').trim().toLowerCase();
    if (!n) return false;
    const parts = n.split(/\s+/);
    const first = parts[0];
    const last = parts[parts.length - 1];
    if (/(ienė|aitė|ytė|utė|ūtė|iūtė)$/.test(last)) return true;
    if (/(as|is|us|ius|ys|jus)$/.test(first)) return false;
    if (/(a|ė)$/.test(first)) return true;
    return /(a|ė)$/.test(last);
}

function srgbToLinear(c) {
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function hexToLinear(hex) {
    const v = parseInt(hex.replace('#', ''), 16);
    return [srgbToLinear(((v >> 16) & 255) / 255), srgbToLinear(((v >> 8) & 255) / 255), srgbToLinear((v & 255) / 255)];
}

function mixRgb(a, b, t) {
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function pickWeighted(rng, entries) {
    const total = entries.reduce((s, e) => s + e[1], 0);
    let r = rng() * total;
    for (const [value, weight] of entries) {
        r -= weight;
        if (r <= 0) return value;
    }
    return entries[entries.length - 1][0];
}

// ---- Face identity and skin (statistical model + chromophore skin tone).

// Per-mode "masculinity" loading of the first identity modes of the head
// model, measured from landmark distances (jaw/face height/brow ridge/nose
// up, lip height down). Used to keep shape cues consistent with gender.
const IDENTITY_DIMORPHISM = [-3.7, 0.9, -0.2, 0.9, 1.4, -0.7, -1.1, -0.3, 0.6, 0, -0.1, 0.2];
const IDENTITY_SIGMA = [0.72, 0.82, 0.86, 0.86, 0.9, 0.9, 0.9, 0.9];
// Modes of the head model that are purely left/right antisymmetric (measured
// by mirroring the neutral mesh). At full weight they give lopsided eyes and
// lids, so only a trace of natural asymmetry is kept.
const IDENTITY_ANTISYMMETRIC = new Set([9, 20, 25, 28]);

// Draws plausible adult faces: shrunken variance (tails produce caricatures),
// a bounded overall distance from the mean face, and a sex-consistent shift
// along the dimorphism direction.
//
// `character` (0..1) widens the local feature modes (4+: nose, lid, lip and
// chin shape) and the natural asymmetry. Ageing supplies individuality to
// older faces; without it young and female faces collapse towards the
// averaged, over-symmetric mean face, which reads as a doll.
function constrainIdentity(raw, female, rng, character = 0) {
    const id = raw.map((g, i) => {
        // Local feature modes (4+) at close to their full statistical
        // spread: shrunk further, every face collapsed towards the mean.
        const sigma = IDENTITY_ANTISYMMETRIC.has(i) ? 0.22 + 0.08 * character
            : (i < IDENTITY_SIGMA.length ? IDENTITY_SIGMA[i] : 0.95) * (i >= 4 ? 1.12 + 0.15 * character : 1);
        return Math.max(-2.0, Math.min(2.0, g * sigma));
    });
    let norm = Math.hypot(...id);
    const maxNorm = 5.6 + 0.4 * character;
    if (norm > maxNorm) {
        for (let i = 0; i < id.length; i++) id[i] *= maxNorm / norm;
    }
    const dm = Math.hypot(...IDENTITY_DIMORPHISM);
    // Project out the current dimorphism component and set a sex-typical one.
    let along = 0;
    for (let i = 0; i < IDENTITY_DIMORPHISM.length; i++) along += id[i] * IDENTITY_DIMORPHISM[i] / dm;
    const target = (female ? -0.75 : 0.55) + (rng() - 0.5) * 0.5;
    for (let i = 0; i < IDENTITY_DIMORPHISM.length; i++) id[i] += (target - along) * IDENTITY_DIMORPHISM[i] / dm;
    if (female) constrainFemaleProportions(id);
    return id;
}

// Linear response of face proportions to each identity mode (per unit
// coefficient, measured on the neutral mesh from landmarks: n-gn over
// cheekbone width, gonial and chin width over cheekbone width, sn-gn over
// n-gn, crown height over n-gn) with the band adult women fall in. The
// dimorphism shift alone gives narrow jaws and chins, tall crania and a tail
// of long faces; this keeps each proportion inside the band (values outside
// are pulled most of the way in, so variety inside the band is kept).
const FEMALE_PROPORTIONS = [
    // facial index (n-gn / cheekbone width): no long faces
    { base: 0.7686, lo: 0.72, hi: 0.78, j: [-0.0160, -0.0089, -0.0137, 0.0061, -0.0053, -0.0085, 0.0240, 0.0151, 0.0003, 0, 0.0026, -0.0027, -0.0007, -0.0002, -0.0051, 0.0020, 0.0009, -0.0023, -0.0048, -0.0004, 0, 0.0041, -0.0038, 0.0011, -0.0057, 0, -0.0019, -0.0044, 0, 0.0040, -0.0029, -0.0033] },
    // jaw (gonial) width / cheekbone width
    { base: 0.7778, lo: 0.77, hi: 0.81, j: [-0.0110, 0.0053, -0.0075, 0.0107, 0.0003, -0.0107, 0.0054, -0.0016, 0.0057, 0, -0.0022, 0.0041, 0.0029, 0.0068, -0.0058, -0.0006, 0.0005, -0.0069, -0.0020, 0, 0, 0.0030, -0.0003, 0.0007, -0.0062, 0, -0.0022, -0.0017, 0, -0.0012, -0.0028, -0.0003] },
    // chin width / cheekbone width
    { base: 0.2088, lo: 0.2, hi: 0.228, j: [-0.0043, -0.0025, -0.0022, 0.0050, 0.0014, -0.0072, 0.0059, -0.0009, 0.0018, 0, 0.0003, -0.0034, -0.0026, 0.0019, -0.0008, -0.0014, 0.0012, -0.0022, -0.0006, -0.0011, 0, 0.0053, -0.0030, 0.0003, -0.0051, 0, -0.0005, -0.0018, 0, 0.0029, -0.0027, -0.0009] },
    // lower face share (sn-gn / n-gn)
    { base: 0.5714, lo: 0.55, hi: 0.58, j: [0.0009, -0.0041, -0.0105, 0.0036, -0.0029, -0.0018, 0.0034, 0.0022, -0.0007, 0, 0.0044, 0.0051, 0.0042, 0.0018, -0.0042, 0.0039, -0.0012, 0.0024, 0.0037, 0.0004, 0, 0.0021, -0.0002, -0.0017, -0.0003, 0, -0.0008, -0.0006, 0, 0.0002, -0.0005, -0.0001] },
    // cranial height above the nasion / n-gn (tall foreheads)
    { base: 0.9515, lo: 0.88, hi: 0.96, j: [0.0156, -0.0152, -0.0120, 0.0032, 0.0239, 0.0158, -0.0066, 0.0018, -0.0084, 0, -0.0101, -0.0074, 0.0016, 0.0161, -0.0114, -0.0081, -0.0012, 0.0080, 0.0042, 0.0147, 0, -0.0050, 0.0018, -0.0062, 0.0039, 0, 0.0047, 0.0051, 0, -0.0019, 0.0064, 0.0026] }
];
let femaleRows = null;

// Each proportion's response with the dimorphism direction removed, so the
// corrections leave the sex-typical component untouched.
function femaleProportionRows() {
    if (femaleRows) return femaleRows;
    const dm = Math.hypot(...IDENTITY_DIMORPHISM);
    femaleRows = FEMALE_PROPORTIONS.map(({ j }) => {
        const r = j.slice();
        let dot = 0;
        for (let i = 0; i < IDENTITY_DIMORPHISM.length; i++) dot += r[i] * IDENTITY_DIMORPHISM[i] / dm;
        for (let i = 0; i < IDENTITY_DIMORPHISM.length; i++) r[i] -= dot * IDENTITY_DIMORPHISM[i] / dm;
        let n2 = 0;
        for (const v of r) n2 += v * v;
        return { r, n2 };
    });
    return femaleRows;
}

// Cyclic projections (minimum-norm steps) onto each proportion band.
function constrainFemaleProportions(id) {
    const rows = femaleProportionRows();
    for (let pass = 0; pass < 4; pass++) {
        FEMALE_PROPORTIONS.forEach((p, k) => {
            let v = p.base;
            for (let i = 0; i < id.length && i < p.j.length; i++) v += p.j[i] * id[i];
            const excess = v > p.hi ? v - p.hi : v < p.lo ? v - p.lo : 0;
            if (!excess) return;
            const { r, n2 } = rows[k];
            const step = -excess * 0.8 / n2;
            for (let i = 0; i < id.length && i < r.length; i++) id[i] += step * r[i];
        });
    }
    for (let i = 0; i < id.length; i++) id[i] = Math.max(-2.3, Math.min(2.3, id[i]));
}

// Two-layer chromophore reflectance (same model as the skin shader), used for
// a representative linear-RGB skin colour (necklines, fallbacks).
export function chromophoreRgb(mel, hb, car) {
    const dermis = [0.88, 0.8, 0.72];
    const sMel = [0.32, 0.53, 0.82];
    const sHb = [0.05, 1.0, 0.7];
    const sCar = [0.0, 0.1, 1.0];
    const sDense = [0.46, 0.58, 0.72];
    const t = Math.min(1, Math.max(0, (mel - 0.65) / 0.85));
    const k = t * t * (3 - 2 * t) * 0.7;
    return dermis.map((d, i) => d * Math.exp(-(mel * (sMel[i] + (sDense[i] - sMel[i]) * k)
        + hb * 0.95 * sHb[i] + 0.04 * 0.6 + car * sCar[i])));
}

// Natural skin tone for the regional population: mostly fair, with neutral
// to slightly warm or olive undertones; no tinting of a single colour.
function deriveSkinTone(rng, female, ageT) {
    const g = () => {
        const u = Math.max(1e-9, rng());
        return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
    };
    let melanin = 0.58 * Math.exp(0.2 * g());
    if (rng() < 0.05) melanin = 0.9 + rng() * 0.6;                 // olive / tanned minority
    melanin = Math.max(0.32, Math.min(1.6, melanin * (female ? 0.95 : 1.0)));
    // Darker (olive) skin reads less red and less yellow than the pure melanin
    // curve suggests, so damp haemoglobin and carotene as melanin rises.
    const olive = Math.max(0, Math.min(0.6, (melanin - 0.7) * 0.8));
    const hemoglobin = Math.max(0.18, Math.min(0.42, (0.29 + 0.03 * g() + ageT * 0.03 + (female ? -0.012 : 0.015)) * (1 - olive * 0.35)));
    const carotene = Math.max(0.0, Math.min(0.12, (0.045 + Math.abs(g()) * 0.03) * (1 - olive)));
    const freckled = rng() < 0.12 && melanin < 0.6;
    const spots = Math.min(0.95, (freckled ? 0.5 + rng() * 0.4 : 0.1 + rng() * 0.15) + ageT * 0.3);
    return { melanin, hemoglobin, carotene, spots, spotOffset: [rng(), rng()] };
}

// Party accent colours (ties, scarves, pins); sRGB hex.
const PARTY_ACCENTS = {
    'LSDP': '#9e2a2b', 'TS-LKD': '#24508f', 'Nemuno aušra': '#5c2a7a', 'DSVL': '#2f6e4f',
    'Liberalų sąjūdis': '#c08a1e', 'LVŽS': '#2f6b33', 'LLRA-KŠS': '#6a4a3a',
    'Demokratų frakcija': '#1f6f6a', 'Mišri': '#4c5a66', 'Nepriklausomas': '#55606a'
};

function partyAccent(party) {
    if (!party) return '#4a5661';
    if (PARTY_ACCENTS[party]) return PARTY_ACCENTS[party];
    const key = Object.keys(PARTY_ACCENTS).find(k => party.includes(k));
    return key ? PARTY_ACCENTS[key] : '#4a5661';
}

// Skin albedo palette (sRGB), weighted towards the regional population.
const SKIN_TONES = [
    ['#e9c6ad', 4], ['#e2b99d', 5], ['#d8ab8c', 4], ['#efcfb9', 3], ['#cf9f80', 2], ['#c39272', 1], ['#b7845f', 0.5]
];
const HAIR_COLORS = [
    // Dark to ash-blond browns (Baltic population: mostly ashy, few warm/red).
    ['#2a1d14', 3], ['#3b2a1c', 4], ['#4f3a2b', 4], ['#65503d', 3], ['#7f6a52', 2], ['#97815f', 1.5], ['#ab9776', 1], ['#5a2f1d', 0.6], ['#151210', 1]
];
const EYE_COLORS = [
    // [inner (near pupil), outer] sRGB. Baltic population: mostly light
    // (blue-grey, grey, green-grey), with hazel and brown minorities; muted,
    // since real irises are far less saturated than they are remembered.
    [['#7a7464', '#6b7477'], 2.2],   // blue-grey
    [['#78756a', '#73746f'], 2.4],   // grey
    [['#80704c', '#5c7186'], 1.1],   // light blue, amber collarette
    [['#7d7442', '#5f6e55'], 2.0],   // green-grey
    [['#7a5228', '#6a6640'], 1.9],   // hazel
    [['#6b4524', '#5a4026'], 1.6],   // light brown
    [['#3e2614', '#2f1e12'], 1.1]    // dark brown
];

// Grooming detail: hairline shape, flow, texture, brow/lash/beard trims.
function deriveHairDetail(rng, { female, ageT, hairStyle, facialHair, finalGrey }) {
    const r = () => rng();
    let hairline = { front: 0, temple: 0, crown: 0, diffuse: 0 };
    if (!female) {
        // Mature male hairline: temples recede a little with age even in full heads.
        hairline.temple = Math.min(1, 0.15 + ageT * 0.45 * r());
        if (hairStyle === 'receding') {
            const pattern = pickWeighted(rng, [['temples', 3], ['frontal', 2], ['crown', 2], ['diffuse', 1.2]]);
            hairline = {
                temples: { front: 0.35, temple: 1.0, crown: 0.25, diffuse: 0.1 },
                frontal: { front: 0.85, temple: 0.75, crown: 0.35, diffuse: 0.15 },
                crown: { front: 0.25, temple: 0.6, crown: 0.95, diffuse: 0.2 },
                diffuse: { front: 0.5, temple: 0.6, crown: 0.6, diffuse: 0.55 }
            }[pattern];
            hairline.pattern = pattern;
        }
    } else {
        hairline.temple = r() * 0.2;
    }
    hairline.peak = r() < 0.22 ? 0.4 + r() * 0.6 : 0;           // widow's peak
    hairline.irregular = 0.5 + r() * 0.5;
    const menPattern = {
        short_side: r() < 0.7 ? 'side' : 'back', side_part: 'side', swept: 'back', medium: 'side',
        crew: 'crew', buzz: 'whorl', receding: r() < 0.55 ? 'side' : 'back', bald_fringe: 'back', bald: 'whorl'
    };
    const centrePart = female && r() < 0.4;
    const hair = {
        pattern: female ? 'part' : menPattern[hairStyle] || 'side',
        hairline,
        partOffset: centrePart ? 0.2 * (r() - 0.5) : (female ? 1.6 + r() * 1.6 : 2.6 + r() * 0.9),
        partGap: female ? 0.5 + r() * 0.5 : (hairStyle === 'side_part' ? 0.7 + r() * 0.3 : r() * 0.6),
        fringe: female && (hairStyle === 'bob' || hairStyle === 'pixie') && r() < 0.35,
        wave: r() < 0.25 ? 0.4 + r() * 0.6 : r() * 0.15,
        frizz: (0.15 + r() * 0.45) * (0.6 + ageT * 0.6),
        flyaway: 0.3 + r() * 0.7,
        thickness: (0.85 + r() * 0.3) * (1 + finalGrey * 0.15),
        topThin: female ? r() * ageT * 0.2 : r() * ageT * 0.45,
        sideburn: 0.4 + r() * 0.6,
        whorl: [0.6 + r() * 1.0, (r() - 0.5) * 1.5],
        lighten: r() * 0.25                                      // sun-bleached / lighter outer layer
    };
    const brows = {
        length: 0.85 + r() * 0.3,
        bushy: female ? r() * 0.25 : r() * 0.7 + ageT * 0.3,
        unruly: female ? 0 : ageT * r(),                          // long wiry hairs with age
        tail: 0.6 + r() * 0.4
    };
    // Lashes render as strands at least a pixel wide, so they read heavier
    // than real ones: long lashes (and mascara) fan out into a painted
    // doll-eye fringe. Kept short but dense, so they merge into a lash line.
    const lashes = {
        length: female ? 0.8 + r() * 0.14 : 0.66 + r() * 0.14,
        density: female ? 0.9 + r() * 0.15 : 0.72 + r() * 0.18,
        mascara: female && r() < 0.25
    };
    const facialHairDetail = {
        trimLength: facialHair === 'full_beard' ? 1.0 + r() * 1.2 : facialHair === 'short_beard' ? 0.35 + r() * 0.4
            : facialHair === 'goatee' ? 0.5 + r() * 0.7 : facialHair === 'mustache' ? 0.7 + r() * 0.4 : 0.12 + r() * 0.18,
        cheekLine: (r() - 0.5) * 1.2,                             // cm, + = higher cheek line
        redTint: r() * 0.6,
        goateeWidth: 2.0 + r() * 1.0,
        connected: r() < 0.6                                      // goatee joins the moustache
    };
    return { hair, brows, lashes, facialHair: facialHairDetail };
}

// Facial structure families, resting expression and idle mannerisms, on
// their own random stream (every other trait stays as it was). All values
// are synthetic draws shaped only by sex and age; nothing is fitted to a
// real person.
function deriveFaceStyle(seed, { female, ageT, energy }) {
    const rng = mulberry32(seed ^ 0x3d5f9a17);
    const g = () => Math.max(-2.2, Math.min(2.2, gaussian(rng)));
    const u = () => rng();
    const sex = female ? -1 : 1;
    // Structure: unitless, ~N(0, 1) with sex/age shifts; sculpt.js maps
    // each to millimetres inside anatomically plausible ranges.
    const structure = {
        eyeSpacing: g() * 0.9,
        eyeTilt: g() * 0.8 + (female ? 0.25 : 0) - ageT * 0.35,     // + = outer canthus up
        eyeDepth: g() * 0.8 + ageT * 0.3 + sex * 0.15,              // + = deeper set
        noseLength: g() * 0.9 + sex * 0.25 + ageT * 0.25,
        noseBridge: g() * 0.9 + sex * 0.3,
        noseWidth: g() * 0.85 + sex * 0.35 + ageT * 0.2,
        noseTip: g() * 0.85,                                         // + = upturned
        noseHump: Math.max(0, g() * 0.9 + sex * 0.3),
        chinProjection: g() * 0.9 + sex * 0.25,
        chinHeight: g() * 0.85 + sex * 0.3,
        chinWidth: g() * 0.85 + sex * 0.45,
        cheekbones: g() * 0.9,
        lipFullness: g() * 0.8 + (female ? 0.2 : -0.15) - ageT * 0.45,
        mouthWidth: g() * 0.85,
        philtrum: g() * 0.8 + ageT * 0.4 + sex * 0.2,               // + = longer upper lip
        faceWidth: g() * 0.85,
        lowerFace: g() * 0.85 + sex * 0.2,                           // + = longer lower face
        browHeight: g() * 0.8 - sex * 0.25 - ageT * 0.2,
        asymmetry: g()                                               // signed, mild
    };
    // Resting expression (ARKit weights under the animation): habitual
    // muscle tone. A few traits per person, mostly small.
    const pick = (p, lo, hi) => (u() < p ? lo + u() * (hi - lo) : 0);
    const rest = {
        browInnerUp: pick(0.35, 0.05, 0.22),
        browOuterUp: pick(0.25, 0.04, 0.16),
        browDown: pick(0.3, 0.05, 0.2 + ageT * 0.1),
        smile: pick(0.55, 0.04, 0.2) + (female ? 0.03 : 0),
        frown: pick(0.2 + ageT * 0.25, 0.04, 0.14),
        press: pick(0.35, 0.06, 0.25),
        squint: pick(0.4, 0.06, 0.28),
        wide: pick(0.2, 0.04, 0.16),
        lidDroop: (u() - 0.5) * 0.09,                                // +/- on top of the age droop
        cheekSquint: pick(0.25, 0.04, 0.16),
        dimple: pick(0.25, 0.04, 0.18),
        jawForward: pick(0.2, 0.03, 0.12),
        lipRoll: pick(0.2, 0.04, 0.14),
        sneer: pick(0.15, 0.03, 0.1),
        side: g() * 0.5                                              // one-sided habit (smile/brow), signed
    };
    // Upper incisor display when the mouth opens (mm): younger and female
    // faces show more, older men barely any.
    const incisorShow = Math.max(0, 1.6 + (female ? 0.8 : 0) - ageT * 1.6 + g() * 0.5);
    // Idle mannerisms (listening and between phrases).
    const idle = {
        blinkInterval: 2.6 + u() * 3.2,                             // mean seconds between blinks
        doubleBlink: 0.05 + u() * 0.2,
        blinkSpeed: 0.85 + u() * 0.35,
        saccade: 0.6 + u() * 0.8,                                   // amplitude scale
        saccadeRate: 0.6 + u() * 0.9,
        gazeAversion: u() * 0.7,                                    // drifts of gaze down/aside
        sway: 0.5 + u() * 0.9 + energy * 0.4,                      // micro head sway scale
        swayFreq: 0.7 + u() * 0.6,
        tilt: g() * 0.025,                                          // habitual head tilt (rad)
        nod: 0.6 + u() * 0.8,
        breath: 0.8 + u() * 0.5,                                    // depth scale
        breathRate: 0.21 + u() * 0.08,                              // Hz (~13-17 per minute)
        browMicro: u(),
        mouthMicro: u(),
        weightShift: 0.4 + u() * 0.9,
        phase: u() * 1000
    };
    return { structure, rest, incisorShow, idle };
}

// Extra tailoring details on their own random stream (keeps other traits stable).
function wardrobeExtras(seed, tiePattern, tieColor, accent) {
    const r = mulberry32(seed ^ 0x7e11a5);
    const plain = tiePattern === 0;
    return {
        // 0 plain, 1 repp stripes, 2 neat dots, 3 woven micro-check
        tiePattern: plain && r() < 0.35 ? 3 : tiePattern,
        tieAccent: tieColor === accent
            ? mixRgb(tieColor, [0.75, 0.72, 0.66], 0.55)
            : mixRgb(accent, [0.8, 0.78, 0.72], 0.25),
        pocketSquare: r() < 0.22,
        pinStyle: r() < 0.45 ? 'flag' : 'party'
    };
}

export function derivePersona(info = {}) {
    const name = (info.name || '').trim();
    const party = (info.party || '').trim();
    const seedKey = `${name || 'default'}|${party}`;
    const seed = hashString(seedKey);
    const rng = mulberry32(seed);
    const female = info.gender === 'f' ? true : info.gender === 'm' ? false : inferFemale(name);
    const personaText = `${info.personality || ''} ${info.tone || ''} ${info.title || ''}`
        .toLocaleLowerCase('lt-LT').normalize('NFD').replace(/[̀-ͯ]/g, '');

    // Parliament skews 40-70 (median ~56); a few younger members remain.
    const age = Math.round(31 + Math.pow(rng(), 0.62) * 42);          // 31..73
    const ageT = Math.min(1, Math.max(0, (age - 28) / 46));

    // Statistical head model coefficients (synthetic identity).
    const identity = [];
    for (let i = 0; i < 32; i++) {
        const falloff = i < 4 ? 1.05 : i < 12 ? 1.0 : 0.9;
        identity.push(gaussian(rng) * falloff);
    }
    // Skin and face-shape constraints use their own stream (main sequence unchanged).
    const faceRng = mulberry32(seed ^ 0x2c1b3c6d);
    // Character weight: women at every age, men until ageing takes over.
    const character = female ? 1 : Math.max(0, Math.min(1, (0.62 - ageT) / 0.3));
    const plausibleIdentity = constrainIdentity(identity, female, faceRng, character);

    const skinHex = pickWeighted(rng, SKIN_TONES);
    const tone = deriveSkinTone(faceRng, female, ageT);
    const skin = chromophoreRgb(tone.melanin, tone.hemoglobin, tone.carotene);
    void skinHex;   // legacy palette draw kept so later traits stay stable
    const redness = Math.min(1, 0.35 + rng() * 0.35 + (female ? -0.05 : 0.1) + ageT * 0.2);

    // Hair.
    let hairColor = hexToLinear(pickWeighted(rng, HAIR_COLORS));
    const greyOnset = 0.25 + rng() * 0.5;
    const grey = Math.max(0, Math.min(1, (ageT - greyOnset) * 2.2 + (rng() > 0.92 ? 0.35 : 0)));
    const greyColor = hexToLinear(rng() > 0.5 ? '#948f88' : '#aaa59e');
    const coloured = female && grey > 0.2 && rng() > 0.35;           // many women colour their hair
    const finalGrey = coloured ? grey * 0.15 : grey;
    if (coloured && rng() > 0.5) hairColor = hexToLinear(pickWeighted(rng, [['#7a5534', 2], ['#9b7650', 2], ['#4a3022', 1], ['#b89566', 1]]));

    let hairStyle;
    if (female) {
        // Older women favour shorter, set styles; one draw either way.
        hairStyle = pickWeighted(rng, [
            ['bob', 3 + ageT * 1.5], ['long', 2.5 * (1 - ageT * 0.6)], ['shoulder', 3], ['pixie', 1.5 + ageT * 1.5],
            ['updo', 2], ['ponytail', 1 * (1 - ageT * 0.5)]
        ]);
    } else {
        const baldness = ageT * 0.7 + rng() * 0.5;
        hairStyle = baldness > 0.92 ? pickWeighted(rng, [['bald_fringe', 3], ['bald', 1.2], ['buzz', 1]])
            : baldness > 0.65 ? pickWeighted(rng, [['receding', 3], ['short_side', 1], ['buzz', 1]])
                : pickWeighted(rng, [['short_side', 4], ['crew', 3], ['side_part', 3], ['swept', 1.5], ['buzz', 0.6], ['medium', 0.6]]);
    }
    const hairLength = female
        ? ({ pixie: 0.05, bob: 0.17, shoulder: 0.24, long: 0.34, updo: 0.16, ponytail: 0.2 })[hairStyle]
        : ({ bald: 0, bald_fringe: 0.012, buzz: 0.006, crew: 0.022, short_side: 0.035, side_part: 0.05, swept: 0.055, receding: 0.035, medium: 0.065 })[hairStyle];
    const curl = rng() < 0.15 ? 0.6 + rng() * 0.4 : rng() * 0.35;
    const partSide = rng() > 0.5 ? 1 : -1;

    // Facial hair (synthetic, men only).
    const facialHair = female ? 'none' : pickWeighted(rng, [
        ['none', 9], ['stubble', 4.5], ['short_beard', 1.6], ['full_beard', 1.2], ['mustache', 1], ['goatee', 1]
    ]);

    // Brows.
    const browThickness = female ? 0.45 + rng() * 0.35 : 0.6 + rng() * 0.4;
    // Brow hairs are finer than scalp hair and show skin between them, so at
    // broadcast distance they read lighter and softer than the hair; dark,
    // dense brows render as a painted bar (grey brows are left as they are).
    const browLift = 1 + 0.4 * (1 - finalGrey) * character;
    const browColor = mixRgb(hairColor.map(c => c * 0.85 * browLift + 0.004), greyColor.map(c => c * 0.8), finalGrey * 0.45);

    // Glasses (more common with age).
    const glasses = rng() < 0.18 + ageT * 0.32
        ? {
            style: pickWeighted(rng, [['rect', 3], ['round', 1.5], ['rimless', 2], ['half', 1.2], ['browline', 1]]),
            frame: hexToLinear(pickWeighted(rng, [['#1a1a1c', 3], ['#3b2a20', 2], ['#6a6c70', 1.5], ['#8a6a3c', 1], ['#24324a', 1], ['#5a2026', 0.6]])),
            metal: rng() > 0.55
        }
        : null;

    const eyePair = pickWeighted(rng, EYE_COLORS);

    // Clothing.
    const accent = hexToLinear(partyAccent(party));
    const suit = hexToLinear(pickWeighted(rng, female
        ? [['#1d2433', 3], ['#202022', 2], ['#5a1f2a', 1], ['#2f4f57', 1], ['#d8cfc0', 1], ['#545a63', 1.5], ['#7a6a55', 0.6], [partyAccent(party), 1]]
        : [['#1c2333', 4], ['#26282c', 3], ['#3a3e44', 2], ['#4a4f57', 1.5], ['#2b2f3a', 2], ['#3d3328', 0.6]]));
    const shirt = hexToLinear(pickWeighted(rng, female
        ? [['#f3f0ea', 4], ['#e9dccb', 2], ['#cfd8e4', 1], ['#e7c9c4', 1], ['#2a2a2e', 1]]
        : [['#f4f3ef', 5], ['#d8e2ee', 3], ['#eadfe6', 0.6], ['#e9e6dc', 1.2]]));
    const tie = female ? 'none' : (rng() < 0.82 ? 'tie' : 'open');
    const tieColor = rng() < 0.55 ? accent : hexToLinear(pickWeighted(rng, [['#6b1f2a', 2], ['#23324f', 2], ['#3b3f45', 1], ['#7a5a2a', 1], ['#2d4a3a', 1]]));
    const tiePattern = Math.floor(rng() * 3);       // 0 plain, 1 stripes, 2 dots
    const necklace = female && rng() < 0.45;
    const earrings = female && rng() < 0.55;
    const collar = female ? pickWeighted(rng, [['blouse', 3], ['crew', 1.5], ['shirt', 1.5]]) : 'shirt';

    // Hair detail traits draw from their own stream so the main sequence
    // (face, clothing) stays stable when grooming rules change.
    const detail = deriveHairDetail(mulberry32(seed ^ 0x68a1c3e5), { female, ageT, hairStyle, facialHair, finalGrey });

    // Speaking style / energy.
    const energy = /emocing|aistring|kovoting|energing|aktyv|ugning|griezt/.test(personaText) ? 0.75
        : /ram|santur|diplomat|analit|nuosekl|dalykisk/.test(personaText) ? 0.35 : 0.5;

    const style = deriveFaceStyle(seed, { female, ageT, energy });

    return {
        seedKey,
        seed,
        name,
        party,
        female,
        age,
        ageT,
        identity: plausibleIdentity,
        face: style.structure,
        rest: style.rest,
        incisorShow: style.incisorShow,
        idle: style.idle,
        build: {
            // Female heads ~96% of male; the torso is scaled separately
            // (TorsoModel divides this base out) so the head is not dwarfed.
            headScale: (female ? 0.965 : 1.0) * (0.98 + rng() * 0.05),
            fullness: Math.max(0, Math.min(1, rng() * 0.75 + ageT * 0.25 + (female ? 0.05 : 0))),
            jaw: rng() * 2 - 1,
            browRidge: female ? -0.6 - rng() * 0.3 : rng() * 0.7,
            nose: (rng() * 2 - 1) * 0.6,
            // Women: a fuller neck than before (0.95 read as a doll head on a stalk).
            neck: female ? 1.04 : 1.0 + rng() * 0.08
        },
        skin: {
            base: skin,
            melanin: tone.melanin,
            hemoglobin: tone.hemoglobin,
            carotene: tone.carotene,
            spots: tone.spots,
            spotOffset: tone.spotOffset,
            redness,
            mottle: 0.25 + rng() * 0.35,
            peri: 0.25 + ageT * 0.45 + rng() * 0.15,
            makeup: female ? 0.35 + rng() * 0.5 : 0,
            lip: female ? hexToLinear(pickWeighted(rng, [['#a3504f', 2], ['#9a4a55', 1.5], ['#b0645e', 2], ['#8c3c40', 1]])) : mixRgb(skin, hexToLinear('#9a5a54'), 0.75),
            freckles: rng() < 0.12 ? rng() : 0
        },
        hair: {
            style: hairStyle,
            length: hairLength,
            color: hairColor,
            grey: finalGrey,
            greyColor,
            curl,
            partSide,
            density: 0.8 + rng() * 0.2,
            volume: 0.6 + rng() * 0.5,
            recession: hairStyle === 'receding' ? 0.5 + rng() * 0.5 : (!female ? Math.max(0, ageT - 0.35) * rng() * 0.6 : 0),
            ...detail.hair
        },
        brows: { thickness: browThickness, color: browColor, density: (0.7 + rng() * 0.3) * (1 - 0.2 * character), arch: rng(), ...detail.brows },
        facialHair: { style: facialHair, density: 0.55 + rng() * 0.45, length: 0.4 + rng() * 0.6, ...detail.facialHair },
        lashes: detail.lashes,
        eyes: {
            inner: hexToLinear(eyePair[0]),
            outer: hexToLinear(eyePair[1]),
            seed: rng(),
            pupil: 0.0019 + rng() * 0.0006
        },
        glasses,
        clothing: {
            suit,
            shirt,
            tie,
            tieColor,
            tiePattern,
            accent,
            necklace,
            earrings,
            collar,
            // Collarless jackets only over crew tops (the draw is kept so the
            // following values stay stable).
            lapel: female ? (rng() > 0.3 || collar !== 'crew') : true,
            pin: rng() < 0.3,
            ...wardrobeExtras(seed, tiePattern, tieColor, accent)
        },
        teeth: mixRgb(hexToLinear('#efe9dc'), hexToLinear('#d9c9a4'), ageT * 0.6 + rng() * 0.2),
        energy
    };
}
