// Procedural sculpting applied on top of the statistical identity: overall
// head size, sexual dimorphism cues, facial fullness and age-related sagging.
// Operates in place on source-topology positions (metres).

// Generic neck cross-section at the collar line (metres).
const NECK_A = 0.06;
const NECK_B = 0.059;
const NECK_CZ = -0.0065;

function gauss3(x, y, z, cx, cy, cz, r) {
    const dx = x - cx, dy = y - cy, dz = z - cz;
    return Math.exp(-(dx * dx + dy * dy + dz * dz) / (2 * r * r));
}

function smoothstep(a, b, x) {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
}

export function sculptIdentity(positions, normals, ranges, persona) {
    const b = persona.build;
    const female = persona.female;
    const skinEnd = ranges.head_neck[1];          // face + head/neck skin
    const eyeStart = ranges.eyeball_left[0];
    const eyeEnd = ranges.eyeball_right[1];
    const count = positions.length / 3;
    const age = persona.ageT;
    for (let i = 0; i < count; i++) {
        const o = i * 3;
        let x = positions[o], y = positions[o + 1], z = positions[o + 2];
        const isSkin = i < skinEnd;
        const isEye = i >= eyeStart && i < eyeEnd;
        if (isSkin) {
            const nx = normals[o], ny = normals[o + 1], nz = normals[o + 2];
            // Facial fullness: cheeks, jowls, submental area, neck.
            let full = 0;
            full += gauss3(x, y, z, 0.045, -0.025, 0.085, 0.025) + gauss3(x, y, z, -0.045, -0.025, 0.085, 0.025);
            full += 0.9 * (gauss3(x, y, z, 0.052, -0.06, 0.07, 0.022) + gauss3(x, y, z, -0.052, -0.06, 0.07, 0.022));
            full += 1.3 * gauss3(x, y, z, 0, -0.095, 0.06, 0.028);
            full += 0.5 * smoothstep(-0.09, -0.13, y);
            const push = (b.fullness - 0.3) * 0.0045 * full;
            x += nx * push; y += ny * push; z += nz * push;
            // Age sag: jowls and under-chin drop a little.
            const sag = age * 0.0025 * (gauss3(x, y, z, 0.048, -0.06, 0.075, 0.02) + gauss3(x, y, z, -0.048, -0.06, 0.075, 0.02)
                + 0.8 * gauss3(x, y, z, 0, -0.09, 0.07, 0.02));
            y -= sag;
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
            const jawW = smoothstep(-0.02, -0.07, y) * (1 + (female ? -0.05 : 0.02) + b.jaw * 0.035);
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
        if (isSkin && y < -0.102) {
            const k = smoothstep(-0.102, -0.125, y);
            const dz = z - NECK_CZ;
            const r = Math.hypot(x / (NECK_A * b.neck), dz / (NECK_B * b.neck));
            const limit = 1.0 + 0.04 * k;
            if (r > limit) {
                const f = 1 + (limit / r - 1) * Math.min(1, k * 1.6 + 0.3);
                x *= f;
                z = NECK_CZ + dz * f;
            }
        }
        // Uniform head scale around the head centre.
        const s = b.headScale;
        positions[o] = x * s;
        positions[o + 1] = 0.02 + (y - 0.02) * s;
        positions[o + 2] = 0.03 + (z - 0.03) * s;
    }
}
