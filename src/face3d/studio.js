// Studio lighting: three-point setup + procedural softbox environment
// (pre-filtered with PMREM) + blurred parliament backdrop plate.
import * as THREE from 'three';

function softbox(scene, color, intensity, w, h, position, target) {
    const mat = new THREE.MeshBasicMaterial({ color: new THREE.Color(color).multiplyScalar(intensity), side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
    mesh.position.copy(position);
    mesh.lookAt(target);
    scene.add(mesh);
    return mesh;
}

/**
 * Builds a small HDR studio scene and pre-filters it into an env map. The
 * softboxes sit where the punctual lights are, so reflections (catchlights,
 * skin sheen) and direct lighting agree.
 */
export function createStudioEnvironment(renderer) {
    const envScene = new THREE.Scene();
    // Room shell: dim neutral-grey studio, slightly darker behind the subject,
    // faintly warm floor (desks) and cool ceiling.
    const room = new THREE.SphereGeometry(10, 48, 24);
    const colors = [];
    const pos = room.attributes.position;
    for (let i = 0; i < pos.count; i++) {
        const y = pos.getY(i) / 10;
        const z = pos.getZ(i) / 10;
        const floor = Math.max(0, -y);
        const back = Math.max(0, -z);
        const ceil = Math.max(0, y);
        const r = 0.075 + 0.035 * floor - 0.03 * back + 0.015 * ceil;
        const g = 0.072 + 0.025 * floor - 0.03 * back + 0.018 * ceil;
        const b = 0.072 + 0.015 * floor - 0.028 * back + 0.024 * ceil;
        colors.push(r, g, b);
    }
    room.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    envScene.add(new THREE.Mesh(room, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide })));
    const target = new THREE.Vector3(0, 0, 0);
    // Key: large octabox camera-left, ~40 deg round and ~38 deg above eye line.
    softbox(envScene, KEY_COLOR, 7.5, 3.4, 3.8, KEY_DIR.clone().multiplyScalar(6.5), target);
    // Fill: broad, dim, cooler, camera-right and lower.
    softbox(envScene, FILL_COLOR, 0.8, 4.5, 3.2, FILL_DIR.clone().multiplyScalar(6.5), target);
    // Rim / hair strips behind the speaker.
    softbox(envScene, 0xfff4e8, 6.0, 0.7, 4.0, new THREE.Vector3(-4.6, 2.4, -5.2), target);
    softbox(envScene, 0xe9efff, 4.5, 0.7, 4.0, new THREE.Vector3(4.8, 2.0, -5.0), target);
    // Overhead chamber lighting (broad, dim).
    softbox(envScene, 0xfff3e2, 1.4, 6.0, 2.0, new THREE.Vector3(0, 7.5, 0.5), target);
    // Floor bounce (desks, carpet): low, slightly warm.
    softbox(envScene, 0x5a4636, 0.5, 12, 6, new THREE.Vector3(0, -6, 2), target);

    const pmrem = new THREE.PMREMGenerator(renderer);
    const rt = pmrem.fromScene(envScene, 0.02);
    pmrem.dispose();
    envScene.traverse(obj => {
        if (obj.geometry) obj.geometry.dispose();
        if (obj.material) obj.material.dispose();
    });
    return rt;
}

// Broadcast portrait setup (directions towards the lights, subject space).
const KEY_COLOR = 0xfff1e4;     // ~5000 K, slightly warmer than the white balance
const FILL_COLOR = 0xe4ecff;    // ~7000 K
// Key ~38 deg above the eye line: enough top light to model brow, cheek and
// chin planes, which carry the shape of smooth (young) faces.
const KEY_DIR = new THREE.Vector3(-0.53, 0.62, 0.68).normalize();
const FILL_DIR = new THREE.Vector3(0.78, 0.08, 0.62).normalize();

export function createStudioLights(scene) {
    const group = new THREE.Group();
    group.name = 'studio-lights';

    const key = new THREE.DirectionalLight(KEY_COLOR, 3.45);
    key.position.copy(KEY_DIR).multiplyScalar(2.3).add(new THREE.Vector3(0, 0, 0.02));
    key.target.position.set(0, 0, 0.02);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.camera.left = -0.3;
    key.shadow.camera.right = 0.3;
    key.shadow.camera.top = 0.3;
    key.shadow.camera.bottom = -0.42;
    key.shadow.camera.near = 1.2;
    key.shadow.camera.far = 3.6;
    key.shadow.bias = -0.0002;
    key.shadow.normalBias = 0.0012;
    // Large softbox: wide penumbra.
    key.shadow.radius = 9;
    key.shadow.blurSamples = 16;
    group.add(key, key.target);

    const fill = new THREE.DirectionalLight(FILL_COLOR, 0.14);
    fill.position.copy(FILL_DIR).multiplyScalar(2.0);
    group.add(fill);

    // Rim / hair lights: separate head and shoulders from the backdrop.
    const rimL = new THREE.DirectionalLight(0xfff1e2, 2.2);
    rimL.position.set(-1.1, 1.1, -1.5);
    group.add(rimL);
    const rimR = new THREE.DirectionalLight(0xe6eeff, 1.7);
    rimR.position.set(1.25, 0.9, -1.4);
    group.add(rimR);

    scene.add(group);
    return { group, key, fill, rimL, rimR };
}

/**
 * Backdrop plate far behind the speaker. Scaled each resize so it always
 * fills the frame; the plate is pre-blurred (out-of-focus chamber).
 */
export function createBackdrop(texture) {
    const material = new THREE.ShaderMaterial({
        uniforms: {
            tPlate: { value: texture },
            uExposure: { value: 0.85 },
            uAccent: { value: new THREE.Color(0.2, 0.25, 0.35) },
            uAccentAmount: { value: 0.0 }
        },
        vertexShader: /* glsl */`
            varying vec2 vUv;
            void main() {
                vUv = uv;
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            }
        `,
        fragmentShader: /* glsl */`
            uniform sampler2D tPlate;
            uniform float uExposure;
            uniform vec3 uAccent;
            uniform float uAccentAmount;
            varying vec2 vUv;
            void main() {
                vec3 c = texture2D(tPlate, vUv).rgb;
                // Subtle party-tinted wash behind the speaker.
                float centre = exp(-pow(length((vUv - vec2(0.5, 0.55)) * vec2(1.4, 1.0)) / 0.45, 2.0));
                c = mix(c, c + uAccent * 0.08, uAccentAmount * centre);
                gl_FragColor = vec4(c * uExposure, 1.0);
            }
        `,
        depthWrite: false
    });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
    mesh.name = 'backdrop';
    mesh.renderOrder = -10;
    mesh.frustumCulled = false;
    return mesh;
}

export function fitBackdrop(mesh, camera, distance, imageAspect) {
    const h = 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * distance;
    const w = h * camera.aspect;
    // Cover the frustum while preserving the plate's aspect.
    let pw = w, ph = w / imageAspect;
    if (ph < h) {
        ph = h;
        pw = h * imageAspect;
    }
    mesh.scale.set(pw * 1.04, ph * 1.04, 1);
    const dir = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
    mesh.position.copy(camera.position).addScaledVector(dir, distance);
    mesh.quaternion.copy(camera.quaternion);
}
