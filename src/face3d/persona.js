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
    ['#2a1d14', 3], ['#3b2a1c', 4], ['#53392a', 4], ['#6e4f35', 3], ['#8c6a46', 2], ['#a88458', 1.5], ['#b89a6b', 1], ['#5a2f1d', 0.6], ['#151210', 1]
];
const EYE_COLORS = [
    // [inner (near pupil), outer] sRGB
    [['#8a6a3a', '#5b7d96'], 4],   // blue with amber collarette
    [['#7d8b8f', '#4f6f86'], 3],   // grey-blue
    [['#8f7a3e', '#5d7a4c'], 2],   // green
    [['#7b4f22', '#5b6b45'], 2],   // hazel
    [['#4a2b14', '#3a2412'], 2],   // brown
    [['#6b4a2a', '#4d6070'], 1]    // mixed
];

export function derivePersona(info = {}) {
    const name = (info.name || '').trim();
    const party = (info.party || '').trim();
    const seedKey = `${name || 'default'}|${party}`;
    const seed = hashString(seedKey);
    const rng = mulberry32(seed);
    const female = info.gender === 'f' ? true : info.gender === 'm' ? false : inferFemale(name);
    const personaText = `${info.personality || ''} ${info.tone || ''} ${info.title || ''}`
        .toLocaleLowerCase('lt-LT').normalize('NFD').replace(/[̀-ͯ]/g, '');

    const age = Math.round(30 + Math.pow(rng(), 0.85) * 42);          // 30..72
    const ageT = Math.min(1, Math.max(0, (age - 28) / 46));

    // Statistical head model coefficients (synthetic identity).
    const identity = [];
    for (let i = 0; i < 32; i++) {
        const falloff = i < 4 ? 1.05 : i < 12 ? 1.0 : 0.9;
        identity.push(Math.max(-2.6, Math.min(2.6, gaussian(rng) * falloff)));
    }

    const skinHex = pickWeighted(rng, SKIN_TONES);
    const skin = hexToLinear(skinHex);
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
        hairStyle = pickWeighted(rng, [
            ['bob', 3], ['long', 2.5], ['shoulder', 3], ['pixie', 1.5], ['updo', 2], ['ponytail', 1]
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
    const browColor = mixRgb(hairColor.map(c => c * 0.85), greyColor.map(c => c * 0.8), finalGrey * 0.45);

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

    // Speaking style / energy.
    const energy = /emocing|aistring|kovoting|energing|aktyv|ugning|griezt/.test(personaText) ? 0.75
        : /ram|santur|diplomat|analit|nuosekl|dalykisk/.test(personaText) ? 0.35 : 0.5;

    return {
        seedKey,
        seed,
        name,
        party,
        female,
        age,
        ageT,
        identity,
        build: {
            headScale: (female ? 0.94 : 1.0) * (0.98 + rng() * 0.05),
            fullness: Math.max(0, Math.min(1, rng() * 0.75 + ageT * 0.25)),
            jaw: rng() * 2 - 1,
            browRidge: female ? -0.6 - rng() * 0.3 : rng() * 0.7,
            nose: (rng() * 2 - 1) * 0.6,
            neck: female ? 0.86 : 1.0 + rng() * 0.08
        },
        skin: {
            base: skin,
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
            recession: hairStyle === 'receding' ? 0.5 + rng() * 0.5 : (!female ? Math.max(0, ageT - 0.35) * rng() * 0.6 : 0)
        },
        brows: { thickness: browThickness, color: browColor, density: 0.7 + rng() * 0.3, arch: rng() },
        facialHair: { style: facialHair, density: 0.55 + rng() * 0.45, length: 0.4 + rng() * 0.6 },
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
            lapel: female ? (rng() > 0.3) : true,
            pin: rng() < 0.3
        },
        teeth: mixRgb(hexToLinear('#efe9dc'), hexToLinear('#d9c9a4'), ageT * 0.6 + rng() * 0.2),
        energy
    };
}
