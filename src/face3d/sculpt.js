// Procedural sculpting applied on top of the statistical identity: overall
// head size, sexual dimorphism cues, facial fullness and age-related sagging.
// Operates in place on source-topology positions (metres).

// Generic neck cross-section at the collar line (metres).
const NECK_A = 0.06;
const NECK_B = 0.059;
const NECK_CZ = -0.0065;
// Top of the neck-column clamp (just below the jaw angle).
const NECK_CLAMP_TOP = -0.07;

function gauss3(x, y, z, cx, cy, cz, r) {
    const dx = x - cx, dy = y - cy, dz = z - cz;
    return Math.exp(-(dx * dx + dy * dy + dz * dz) / (2 * r * r));
}

function smoothstep(a, b, x) {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
}


// Signed distance (xy plane) to a polyline; positive on the lateral side
// (away from the midline). Returns [distance, signedLateral].
function foldDistance(x, y, pts) {
    let best = Infinity;
    let side = 0;
    for (let k = 0; k < pts.length - 1; k++) {
        const [ax, ay] = pts[k];
        const [bx, by] = pts[k + 1];
        const ex = bx - ax, ey = by - ay;
        const t = Math.max(0, Math.min(1, ((x - ax) * ex + (y - ay) * ey) / (ex * ex + ey * ey)));
        const px = ax + ex * t, py = ay + ey * t;
        const d = Math.hypot(x - px, y - py);
        if (d < best) {
            best = d;
            side = Math.sign(x - px) * Math.sign(ax || 1);
        }
    }
    return [best, side];
}

// Nasolabial and marionette fold paths (metres, right side; mirrored).
// Widths stay well above the mesh edge length (~2-3 mm here): narrower,
// steeper folds alias into a jagged terminator once speech stretches the
// cheek. The fine crease itself comes from the skin normal map.
const NASOLABIAL = [[0.0175, -0.0045], [0.0235, -0.016], [0.0285, -0.03], [0.031, -0.044]];
const MARIONETTE = [[0.0265, -0.038], [0.0275, -0.05], [0.0285, -0.063]];

// The polyline shifted laterally (away from the midline) by `d`, averaging
// segment normals at joints. The cheek mass overhanging a fold is a ridge
// centred on this offset path: an unsigned distance keeps it continuous,
// where gating it by the side of the fold left a step along the crease.
function offsetPolyline(pts, d) {
    const nrm = [];
    for (let k = 0; k < pts.length - 1; k++) {
        const ex = pts[k + 1][0] - pts[k][0], ey = pts[k + 1][1] - pts[k][1];
        const l = Math.hypot(ex, ey);
        let nx = ey / l, ny = -ex / l;
        if (nx < 0) { nx = -nx; ny = -ny; }
        nrm.push([nx, ny]);
    }
    return pts.map((p, k) => {
        const a = nrm[Math.max(0, k - 1)], b = nrm[Math.min(nrm.length - 1, k)];
        const nx = a[0] + b[0], ny = a[1] + b[1], l = Math.hypot(nx, ny);
        return [p[0] + d * nx / l, p[1] + d * ny / l];
    });
}
const NASOLABIAL_MASS = offsetPolyline(NASOLABIAL, 0.0072);
const MARIONETTE_MASS = offsetPolyline(MARIONETTE, 0.0068);

/**
 * Age-related soft-tissue changes (displacement in metres along the normal
 * or straight down): deeper nasolabial/marionette folds with the cheek mass
 * sliding over them, lower-lid bags with a tear trough, upper-lid hooding and
 * lateral brow descent, temple and sub-malar hollowing, thinner lips.
 */
function ageDisplacement(x, y, z, age) {
    if (age <= 0.01 || z < 0.0) return [0, 0];    // every term has decayed to ~0 by z = 0
    const ax = Math.abs(x);
    let normal = 0;
    let down = 0;
    const front = smoothstep(0.075, 0.095, z);
    const [dn] = foldDistance(ax, y, NASOLABIAL);
    const [dnm] = foldDistance(ax, y, NASOLABIAL_MASS);
    normal -= 0.0017 * age * Math.exp(-(dn * dn) / (2 * 0.003 * 0.003)) * front;
    normal += 0.0021 * age * Math.exp(-(dnm * dnm) / (2 * 0.005 * 0.005)) * front;
    const [dm] = foldDistance(ax, y, MARIONETTE);
    const [dmm] = foldDistance(ax, y, MARIONETTE_MASS);
    normal -= 0.0008 * age * Math.exp(-(dm * dm) / (2 * 0.0032 * 0.0032)) * front;
    normal += 0.001 * age * Math.exp(-(dmm * dmm) / (2 * 0.0055 * 0.0055)) * front;
    // Horizontal forehead furrows (three soft grooves, fading laterally).
    // Irregular spacing and a slight lateral curve, so they never read as a
    // regular washboard; the lowest groove is the strongest.
    const fore = smoothstep(0.058, 0.066, y) * (1 - smoothstep(0.084, 0.094, y)) * (1 - smoothstep(0.03, 0.048, ax));
    const fy = y - 0.0025 * Math.sin(ax * 70 + 0.8) - (ax * ax) * 2.2;
    const furrow = Math.pow(0.5 + 0.5 * Math.cos((fy - 0.067) * 2 * Math.PI / (0.0105 + 0.002 * Math.sin(ax * 45))), 4);
    normal -= 0.0003 * age * fore * furrow * (1.3 - smoothstep(0.065, 0.088, y) * 0.6);
    // Lower-lid bag and tear trough below it.
    normal += 0.0015 * age * gauss3(ax, y, z, 0.03, 0.0245, 0.092, 0.0055);
    normal -= 0.0012 * age * gauss3(ax, y, z, 0.026, 0.0175, 0.095, 0.004);
    // Upper-lid hooding / lateral brow ptosis.
    down += 0.0017 * age * gauss3(ax, y, z, 0.037, 0.047, 0.09, 0.008);
    normal += 0.0006 * age * gauss3(ax, y, z, 0.035, 0.044, 0.09, 0.006);
    // Temple and sub-malar hollowing.
    normal -= 0.0018 * age * gauss3(ax, y, z, 0.058, 0.045, 0.06, 0.012);
    normal -= 0.0015 * age * gauss3(ax, y, z, 0.043, -0.012, 0.085, 0.009);
    // Thinner lips (vermilion recedes a little).
    normal -= 0.0006 * age * gauss3(ax, y, z, 0.0, -0.033, 0.112, 0.008);
    // Jowl descent along the jawline.
    down += 0.0026 * age * gauss3(ax, y, z, 0.045, -0.06, 0.075, 0.014);
    return [normal, down];
}

/**
 * Soft-tissue landmarks every adult face has, independent of ageing: a
 * shallow nasolabial transition below the nose wing, philtral columns, the
 * mentolabial sulcus above a rounded chin pad and a faint lid-cheek junction.
 * Without them a young face (no age folds yet) is a smooth CG shell. Normal
 * displacement in metres at full weight.
 */
function youthStructure(x, y, z) {
    if (z < 0.07) return 0;
    const ax = Math.abs(x);
    const front = smoothstep(0.075, 0.095, z);
    let n = 0;
    // Nasolabial transition: strongest beside the nose wing, fading towards
    // the mouth corner (a young fold is a change of plane, not a crease).
    const [dn] = foldDistance(ax, y, NASOLABIAL);
    const [dnm] = foldDistance(ax, y, NASOLABIAL_MASS);
    const upper = smoothstep(-0.042, -0.012, y);
    n -= 0.0012 * Math.exp(-(dn * dn) / (2 * 0.0034 * 0.0034)) * front * upper;
    n += 0.0011 * Math.exp(-(dnm * dnm) / (2 * 0.0052 * 0.0052)) * front * upper;
    // Philtral columns either side of the philtrum groove.
    const phil = smoothstep(-0.0235, -0.0205, y) * smoothstep(-0.0085, -0.0115, y) * smoothstep(0.108, 0.112, z);
    n += 0.00084 * Math.exp(-((ax - 0.0047) ** 2) / (2 * 0.0013 * 0.0013)) * phil;
    n -= 0.0004 * Math.exp(-(ax * ax) / (2 * 0.0018 * 0.0018)) * phil;
    // Mentolabial sulcus and the chin pad below it.
    const chinZ = smoothstep(0.094, 0.103, z);
    n -= 0.00154 * Math.exp(-(ax * ax) / (2 * 0.012 * 0.012) - ((y + 0.0505) ** 2) / (2 * 0.0035 * 0.0035)) * chinZ;
    // Lid-cheek junction (a faint shadow line, not a tear trough).
    n -= 0.00077 * gauss3(ax, y, z, 0.027, 0.0165, 0.094, 0.0045);
    return n;
}

const clampU = (v, m = 1.8) => Math.max(-m, Math.min(m, v || 0));

/**
 * Anchors (measured on the identity-shaped head, before sculpting) and the
 * persona's feature amounts for featureDelta. `anatomy` = { landmarks
 * (68-point indices), irisRanges, sourcePart, parts }.
 */
function prepareFeatures(P, ranges, anatomy, persona) {
    const f = persona.face || {};
    const lm = anatomy && anatomy.landmarks;
    if (!lm) return null;
    const at = k => [P[lm[k] * 3], P[lm[k] * 3 + 1], P[lm[k] * 3 + 2]];
    const eyes = (anatomy.irisRanges || []).map(([a, e]) => {
        const c = [0, 0, 0];
        for (let i = a; i < e; i++) { c[0] += P[i * 3]; c[1] += P[i * 3 + 1]; c[2] += P[i * 3 + 2]; }
        return c.map(v => v / (e - a));
    });
    if (eyes.length !== 2) return null;
    const tip = at(30), sn = at(33), menton = at(8);
    const up = [at(61), at(62), at(63)], lo = [at(67), at(66), at(65)];
    const cornerL = at(48), cornerR = at(54);
    const stomionY = (up[1][1] + lo[1][1]) / 2;
    // Lip seal: inner-lip gap at x ~ -10, 0, +10 mm (positive = apart).
    const gaps = up.map((u, k) => u[1] - lo[k][1]);
    // Mouth-corner droop below the inner lip line (positive = downturned).
    const droop = stomionY - (cornerL[1] + cornerR[1]) / 2;
    const s = persona.female ? -1 : 1;
    return {
        f, eyes, tip, sn, menton, stomionY, gaps,
        cornerX: (Math.abs(cornerL[0]) + Math.abs(cornerR[0])) / 2, cornerY: (cornerL[1] + cornerR[1]) / 2,
        cornerZ: (cornerL[2] + cornerR[2]) / 2,
        // Lift the corners to a level (very slightly downturned) lip line;
        // the source mean face rests in a pout.
        cornerLift: Math.max(0, droop - 0.0003) * 0.9,
        lipZ: up[1][2],
        sex: s,
        tongue: anatomy.parts ? anatomy.parts.tongue : -1,
        gums: anatomy.parts ? anatomy.parts.gums : -1,
        teeth: anatomy.parts ? anatomy.parts.teeth : -1,
        part: anatomy.sourcePart || null
    };
}

/**
 * Structural feature families (see persona deriveFaceStyle): smooth local
 * displacement fields around the eyes, nose, lips, chin, cheekbones and
 * brows, plus the neutral-mouth corrections (corner lift, lip seal).
 * Returns [dx, dy, dz] in metres for a non-eyeball vertex. Ranges stay
 * inside normal adult variation (a few millimetres, a few percent).
 */
function featureDelta(x, y, z, ctx, interior) {
    const f = ctx.f;
    const ax = Math.abs(x), sx = x < 0 ? -1 : 1;
    let dx = 0, dy = 0, dz = 0;
    // --- eyes: spacing, canthal tilt, depth, mild vertical asymmetry.
    const e = ctx.eyes[x > 0 ? 0 : 1];
    const ex = x - e[0], ey = y - e[1], ez = z - e[2];
    const er = Math.hypot(ex, ey * 1.15, ez * 0.8);
    const wEye = 1 - smoothstep(0.016, 0.031, er);
    if (wEye > 0 && !interior) {
        const th = clampU(f.eyeTilt) * 0.045 * sx;                  // up to ~3.6 deg
        dx += (sx * clampU(f.eyeSpacing) * 0.0016 - th * ey) * wEye;
        dy += (th * ex + clampU(f.asymmetry, 2) * 0.00035 * sx) * wEye;
        dz -= clampU(f.eyeDepth) * 0.0013 * wEye;
    }
    // --- brows: height (soft tissue only).
    const wBrow = Math.exp(-((y - 0.06) ** 2) / (2 * 0.011 * 0.011)) * smoothstep(0.075, 0.095, z) * Math.exp(-(x * x) / (2 * 0.045 * 0.045));
    if (!interior) dy += clampU(f.browHeight) * 0.0022 * wBrow * (1 - wEye * 0.6);
    // --- nose (skin only).
    if (!interior && z > 0.085) {
        const noseMask = Math.exp(-(x * x) / (2 * 0.017 * 0.017)) * smoothstep(0.092, 0.106, z);
        // Length: tip and columella slide down along the dorsum.
        const along = smoothstep(0.036, 0.004, y) * (1 - smoothstep(-0.006, -0.016, y));
        dy -= clampU(f.noseLength) * 0.003 * along * noseMask;
        // Bridge height and dorsal hump.
        const dorsum = Math.exp(-((y - 0.022) ** 2) / (2 * 0.011 * 0.011)) * Math.exp(-(x * x) / (2 * 0.008 * 0.008)) * smoothstep(0.1, 0.112, z);
        const hump = Math.exp(-((y - 0.02) ** 2) / (2 * 0.005 * 0.005)) * Math.exp(-(x * x) / (2 * 0.005 * 0.005)) * smoothstep(0.11, 0.118, z);
        dz += (clampU(f.noseBridge) * 0.0016 * dorsum + Math.min(1.8, f.noseHump || 0) * 0.0009 * hump);
        // Ala width.
        const ala = Math.exp(-((y - ctx.sn[1] - 0.004) ** 2) / (2 * 0.008 * 0.008)) * Math.exp(-(x * x) / (2 * 0.017 * 0.017)) * smoothstep(0.094, 0.104, z);
        dx += x * 0.13 * clampU(f.noseWidth) * ala;
        // Tip rotation (upturned / drooping).
        const tipW = gauss3(x, y, z, ctx.tip[0], ctx.tip[1], ctx.tip[2], 0.0075);
        dy += clampU(f.noseTip) * 0.0014 * tipW;
        dz -= clampU(f.noseTip) * 0.0006 * tipW;
    }
    // --- lips: fullness (vermilion height about the stomion), width,
    // upper lip length; the inner lip lining follows.
    const mouthX = Math.exp(-(Math.max(0, ax - 0.012) ** 2) / (2 * 0.012 * 0.012));
    const lipBand = smoothstep(ctx.stomionY - 0.016, ctx.stomionY - 0.009, y) * (1 - smoothstep(ctx.stomionY + 0.008, ctx.stomionY + 0.013, y));
    const lipZ = smoothstep(0.085, 0.102, z);
    const wLip = mouthX * lipBand * lipZ;
    if (wLip > 0) {
        dy += (y - ctx.stomionY) * 0.22 * clampU(f.lipFullness) * wLip;
        dz += 0.0007 * clampU(f.lipFullness) * wLip * (interior ? 0.3 : 1);
    }
    const wMouth = Math.exp(-((y - ctx.stomionY) ** 2) / (2 * 0.011 * 0.011)) * smoothstep(0.07, 0.092, z) * Math.exp(-(Math.max(0, ax - 0.026) ** 2) / (2 * 0.01 * 0.01));
    dx += x * 0.075 * clampU(f.mouthWidth) * wMouth;
    // Upper lip length: the mouth slides down a little below the nose.
    const below = smoothstep(ctx.sn[1] - 0.002, ctx.sn[1] - 0.012, y) * (1 - smoothstep(ctx.stomionY - 0.022, ctx.stomionY - 0.04, y)) * smoothstep(0.07, 0.09, z) * Math.exp(-(x * x) / (2 * 0.03 * 0.03));
    dy -= clampU(f.philtrum) * 0.0012 * below;
    // Neutral mouth: corners up to a level lip line (+ mild one-sided habit).
    const corner = Math.exp(-((ax - ctx.cornerX) ** 2) / (2 * 0.0065 * 0.0065) - ((y - ctx.cornerY) ** 2) / (2 * 0.0065 * 0.0065)) * smoothstep(0.075, 0.092, z);
    dy += ctx.cornerLift * corner * (1 + clampU(f.asymmetry, 2) * 0.12 * sx);
    // Lip seal: close a resting gap between the inner lips.
    const g = x < 0 ? ctx.gaps[0] + (ctx.gaps[1] - ctx.gaps[0]) * smoothstep(-0.01, 0, x) : ctx.gaps[1] + (ctx.gaps[2] - ctx.gaps[1]) * smoothstep(0, 0.01, x);
    const close = Math.max(0, g - 0.0001) * (1 - smoothstep(0.012, ctx.cornerX, ax));
    if (close > 0 && z > 0.085) {
        const yMid = ctx.stomionY;
        const half = close * 0.5;
        if (y >= yMid) dy -= half * (1 - smoothstep(0.0005, 0.009, y - yMid));
        else dy += half * (1 - smoothstep(0.0005, 0.011, yMid - y));
    }
    // --- chin: projection, height, width.
    const chin = Math.exp(-(x * x) / (2 * 0.017 * 0.017) - ((y - ctx.menton[1] - 0.011) ** 2) / (2 * 0.012 * 0.012)) * smoothstep(0.07, 0.092, z);
    dz += clampU(f.chinProjection) * 0.003 * chin;
    dx += x * 0.13 * clampU(f.chinWidth) * chin;
    const lowChin = smoothstep(ctx.stomionY - 0.012, ctx.menton[1] + 0.004, y) * (1 - smoothstep(ctx.menton[1] - 0.004, ctx.menton[1] - 0.022, y)) * smoothstep(0.03, 0.075, z) * Math.exp(-(x * x) / (2 * 0.035 * 0.035));
    dy -= clampU(f.chinHeight) * 0.0026 * lowChin;
    // --- cheekbones (malar prominence and zygomatic arch).
    if (!interior) {
        const malar = gauss3(ax, y, z, 0.045, 0.012, 0.083, 0.012) + 0.8 * gauss3(ax, y, z, 0.06, 0.017, 0.062, 0.011);
        const cb = clampU(f.cheekbones) * 0.002 * malar;
        dx += sx * cb * 0.6; dz += cb * 0.6; dy += cb * 0.15;
    }
    // --- face width (mid and lower face) and lower-face height.
    const band = Math.exp(-((y + 0.02) ** 2) / (2 * 0.035 * 0.035)) * smoothstep(-0.03, 0.02, z);
    dx += x * 0.045 * clampU(f.faceWidth) * band * (1 - wEye);
    const lf = clampU(f.lowerFace) * 0.035;
    const yy = Math.min(0, y - ctx.sn[1]);
    dy += yy * lf * (1 - smoothstep(-0.085, -0.115, y)) * smoothstep(-0.02, 0.02, z + 0.02);
    return [dx, dy, dz];
}

export function sculptIdentity(positions, normals, ranges, persona, anatomy = null) {
    const b = persona.build;
    const female = persona.female;
    const skinEnd = ranges.head_neck[1];          // face + head/neck skin
    const eyeStart = ranges.eyeball_left[0];
    const eyeEnd = ranges.eyeball_right[1];
    const count = positions.length / 3;
    const faceEnd = ranges.face[1];
    const age = persona.ageT;
    const ctx = prepareFeatures(positions, ranges, anatomy, persona);
    // Eyeballs move rigidly with their eye's field (sampled at the centre;
    // the tilt is a roll about the optical axis, which a sphere absorbs).
    const eyeShift = ctx ? ctx.eyes.map(c => featureDelta(c[0], c[1], c[2], ctx, false)) : null;
    const [mouthStart, mouthEnd] = ranges.mouth_socket;
    for (let i = 0; i < count; i++) {
        const o = i * 3;
        let x = positions[o], y = positions[o + 1], z = positions[o + 2];
        const isSkin = i < skinEnd;
        const isEye = i >= eyeStart && i < eyeEnd;
        if (ctx) {
            let d;
            if (isEye) d = eyeShift[i < ranges.eyeball_left[1] ? 0 : 1];
            else {
                const p = ctx.part ? ctx.part[i] : -1;
                // Teeth, gums and tongue keep their place (the lips move
                // over them); the mouth lining follows the lips.
                if (p === ctx.teeth || p === ctx.gums || p === ctx.tongue) d = null;
                else d = featureDelta(x, y, z, ctx, i >= mouthStart && i < mouthEnd);
            }
            if (d) { x += d[0]; y += d[1]; z += d[2]; }
        }
        if (isSkin) {
            const nx = normals[o], ny = normals[o + 1], nz = normals[o + 2];
            // Facial fullness: cheeks, jowls, submental area, neck.
            let full = 0;
            full += gauss3(x, y, z, 0.045, -0.025, 0.085, 0.025) + gauss3(x, y, z, -0.045, -0.025, 0.085, 0.025);
            full += 0.9 * (gauss3(x, y, z, 0.052, -0.06, 0.07, 0.022) + gauss3(x, y, z, -0.052, -0.06, 0.07, 0.022));
            full += 1.3 * gauss3(x, y, z, 0, -0.095, 0.06, 0.028);
            full += 0.5 * smoothstep(-0.09, -0.13, y);
            const push = (b.fullness - 0.45) * 0.003 * full;
            x += nx * push; y += ny * push; z += nz * push;
            // Age sag: jowls and under-chin drop a little.
            const sag = age * 0.0025 * (gauss3(x, y, z, 0.048, -0.06, 0.075, 0.02) + gauss3(x, y, z, -0.048, -0.06, 0.075, 0.02)
                + 0.8 * gauss3(x, y, z, 0, -0.09, 0.07, 0.02));
            y -= sag;
            // Soft-tissue ageing (folds, bags, hollows) on the face only.
            if (i < ranges.face[1]) {
                const ageAmt = Math.max(0, (age - 0.15) / 0.85);
                // Women keep more mid-face fat with age: gentler folds/hollows.
                const [an, ad] = ageDisplacement(x, y, z, ageAmt * (female ? 0.45 : 1));
                x += nx * an; y += ny * an - ad; z += nz * an;
                if (female) {
                    // Soft malar fat pad (no added lip volume: the base
                    // mesh lips are already full, and more reads as a pout).
                    const malar = gauss3(Math.abs(x), y, z, 0.038, 0.0, 0.088, 0.013);
                    const soft = 0.0011 * malar;
                    x += nx * soft; y += ny * soft; z += nz * soft;
                }
                // Baseline soft-tissue structure, taken over by the age folds.
                const youth = Math.max(0, 1 - ageAmt * (female ? 0.45 : 1) * 1.6);
                if (youth > 0) {
                    const yn = youthStructure(x, y, z) * youth;
                    x += nx * yn; y += ny * yn; z += nz * yn;
                }
                // Lower-face balance: the mean head's lower lip sits ~6 mm in
                // front of a weak chin, a pout that reads as a doll's mouth
                // on smooth young faces. Bring the chin pad forward and the
                // lower lip back a little (older men keep their sculpt).
                const balance = female ? 1 : youth;
                if (balance > 0) {
                    const ax = Math.abs(x);
                    const chinPad = Math.exp(-(ax * ax) / (2 * 0.012 * 0.012) - ((y + 0.0645) ** 2) / (2 * 0.0085 * 0.0085)) * smoothstep(0.088, 0.1, z);
                    const lowerLip = gauss3(x, y, z, 0, -0.0405, 0.116, 0.0065);
                    const upperLip = gauss3(x, y, z, 0, -0.0275, 0.117, 0.006);
                    const bz = (0.0032 * chinPad - 0.0022 * lowerLip - 0.0006 * upperLip) * balance;
                    z += bz;
                }
            }
            // Bone definition: leaner faces show the zygomatic arch, a hollow
            // below it and a crisper mandibular angle; fuller faces soften all.
            if (i < ranges.face[1]) {
                const lean = Math.max(-0.6, Math.min(1, (0.55 - b.fullness) * 1.6 + age * 0.35)) * (female ? 0.35 : 1);
                const ax = Math.abs(x);
                const zyg = gauss3(ax, y, z, 0.05, 0.014, 0.075, 0.011);
                const hollow = gauss3(ax, y, z, 0.046, -0.018, 0.08, 0.01);
                const gonion = gauss3(ax, y, z, 0.06, -0.058, 0.03, 0.012);
                const bone = (0.0016 * zyg - 0.0016 * hollow + 0.0013 * gonion * (female ? 0.5 : 1)) * lean
                    + (b.jaw * 0.0008 * gonion);
                x += nx * bone; y += ny * bone; z += nz * bone;
            }
            // Brow ridge prominence (dimorphism).
            const ridge = gauss3(x, y, z, 0.028, 0.058, 0.1, 0.016) + gauss3(x, y, z, -0.028, 0.058, 0.1, 0.016)
                + 0.8 * gauss3(x, y, z, 0, 0.055, 0.108, 0.014);
            z += b.browRidge * 0.0022 * ridge;
            // Nose size around the nasal tip.
            const noseW = gauss3(x, y, z, 0, 0.002, 0.125, 0.017);
            const ns = b.nose * 0.08 * noseW;
            x += x * ns; y += (y - 0.004) * ns * 0.6; z += (z - 0.105) * ns;
        }
        if (!isEye) {
            // Jaw width below the mouth corners (also moves teeth/mouth interior coherently).
            // Women only slightly narrower: more tapered the chin to a V.
            const jawW = smoothstep(-0.02, -0.07, y) * (1 + (female ? -0.015 : 0.02) + b.jaw * 0.035);
            const jawScale = 1 + (jawW - smoothstep(-0.02, -0.07, y)) ;
            x *= jawScale;
            // Neck thickness.
            const neckW = smoothstep(-0.085, -0.13, y);
            const ns = 1 + (b.neck - 1) * neckW;
            x *= ns;
            z = 0.005 + (z - 0.005) * ns;
        }
        // The source mesh flares into the trapezius below the collar line;
        // fold that skirt into a plain neck column so the procedural
        // shoulders and clothing define the silhouette.
        // The flare starts higher at the back and sides (the trapezius
        // slope) than at the front, and identity modes (strongly the female
        // dimorphism shift) raise it further: above the old fold line it
        // stuck out sideways below the ears as triangular "fins". The clamp
        // therefore starts just under the jaw angle, behind the jaw only
        // (the chin, jaw line and throat are never touched).
        if (isSkin && y < NECK_CLAMP_TOP) {
            const dz = z - NECK_CZ;
            const k = smoothstep(-0.102, -0.125, y);
            // Face-region vertices (jaw angle, submental skin) only from lower
            // down; the flare itself is head/neck-region skin.
            const top = i < faceEnd ? smoothstep(-0.088, -0.1, y) : smoothstep(NECK_CLAMP_TOP, NECK_CLAMP_TOP - 0.012, y);
            // Beside and behind the neck: full clamp; in front (within ~45
            // degrees of the midline) the jaw and chin overhang the neck and
            // stay as they are until the collar line.
            const behind = 1 - (1 - smoothstep(0.6, 0.95, Math.atan2(Math.abs(x), dz))) * (1 - k);
            // The nape slopes back under the occiput: deeper ellipse behind
            // above the collar line, so only the lateral flare is removed.
            const back = dz < 0 ? 1 + 0.3 * (1 - k) : 1;
            const r = Math.hypot(x / (NECK_A * b.neck), dz / (NECK_B * b.neck * back));
            const limit = 1.0 + 0.04 * k;
            if (r > limit && behind > 0) {
                const strength = Math.max(0.95 * top, Math.min(1, k * 1.6 + 0.3) * smoothstep(-0.1, -0.104, y));
                const f = 1 + (limit / r - 1) * strength * behind;
                x *= f;
                z = NECK_CZ + dz * f;
            }
        }
        // Female faces: slightly wider cheeks and lower face (the base mesh
        // reads long and narrow at female head scale).
        if (female) {
            const w = Math.exp(-((y + 0.025) ** 2) / (2 * 0.032 * 0.032)) * smoothstep(-0.05, 0.01, z);
            x *= 1 + 0.025 * w;
        }
        // Uniform head scale around the head centre.
        const s = b.headScale;
        positions[o] = x * s;
        positions[o + 1] = 0.02 + (y - 0.02) * s;
        positions[o + 2] = 0.03 + (z - 0.03) * s;
    }
    if (ctx) sealLips(positions, ranges, anatomy, ctx);
}

/**
 * Second lip-seal pass on the finished head. The seal in featureDelta is
 * measured before sculpting; the later lip/chin balance, fullness and age
 * terms reopen part of it (median 0.3 mm, up to 1.4 mm), enough to show a
 * line of teeth on a closed mouth. Re-measure the inner-lip gap and close
 * it the same way: upper lip down, lower lip up, fading out to the corners.
 */
function sealLips(P, ranges, anatomy, ctx) {
    // The falloff starts at the lip margin, so a pass closes most but not
    // all of a wider gap: a few passes converge.
    for (let pass = 0; pass < 3; pass++) {
        if (!sealPass(P, ranges, anatomy, ctx)) break;
    }
}

function sealPass(P, ranges, anatomy, ctx) {
    const lm = anatomy.landmarks;
    const at = k => [P[lm[k] * 3], P[lm[k] * 3 + 1], P[lm[k] * 3 + 2]];
    const up = [at(61), at(62), at(63)], lo = [at(67), at(66), at(65)];
    const gaps = up.map((u, k) => u[1] - lo[k][1]);
    if (Math.max(...gaps) <= 0.00015) return false;
    const cl = at(48), cr = at(54);
    const cornerX = (Math.abs(cl[0]) + Math.abs(cr[0])) / 2;
    const yMid = (up[1][1] + lo[1][1]) / 2;
    const zMin = up[1][2] - 0.03;
    const [mouthStart, mouthEnd] = ranges.mouth_socket;
    const faceEnd = ranges.face[1];
    for (let i = 0; i < P.length / 3; i++) {
        if (i >= faceEnd && (i < mouthStart || i >= mouthEnd)) continue;
        const p = ctx.part ? ctx.part[i] : -1;
        if (p === ctx.teeth || p === ctx.gums || p === ctx.tongue) continue;
        const o = i * 3;
        const x = P[o], y = P[o + 1], z = P[o + 2];
        if (z < zMin || Math.abs(y - yMid) > 0.012) continue;
        const g = x < 0 ? gaps[0] + (gaps[1] - gaps[0]) * smoothstep(-0.01, 0, x) : gaps[1] + (gaps[2] - gaps[1]) * smoothstep(0, 0.01, x);
        // Lips meet (slightly pressed) out to near the corners.
        const close = Math.max(0, g + 0.0002) * (1 - smoothstep(0.6 * cornerX, 0.95 * cornerX, Math.abs(x))) * smoothstep(zMin, zMin + 0.01, z);
        if (close <= 0) continue;
        const half = close * 0.5;
        if (y >= yMid) P[o + 1] -= half * (1 - smoothstep(0.0005, 0.009, y - yMid));
        else P[o + 1] += half * (1 - smoothstep(0.0005, 0.011, yMid - y));
    }
    return true;
}
