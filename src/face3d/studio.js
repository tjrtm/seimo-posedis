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

/** Builds a small HDR-ish studio scene and pre-filters it into an env map. */
export function createStudioEnvironment(renderer) {
    const envScene = new THREE.Scene();
    // Room shell: dark warm walls with a gradient (vertex colours).
    const room = new THREE.SphereGeometry(10, 48, 24);
    const colors = [];
    const pos = room.attributes.position;
    for (let i = 0; i < pos.count; i++) {
        const y = pos.getY(i) / 10;
        const z = pos.getZ(i) / 10;
        const floor = Math.max(0, -y);
        const back = Math.max(0, -z);
        // Warm wood-tinted lower half, cooler upper half, darker behind the subject.
        const r = 0.11 + 0.06 * floor - 0.04 * back + 0.03 * Math.max(0, y);
        const g = 0.085 + 0.04 * floor - 0.03 * back + 0.035 * Math.max(0, y);
        const b = 0.07 + 0.02 * floor - 0.02 * back + 0.05 * Math.max(0, y);
        colors.push(r, g, b);
    }
    room.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    envScene.add(new THREE.Mesh(room, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide })));
    const target = new THREE.Vector3(0, 0, 0);
    // Key: large octabox camera-left, above eye line.
    softbox(envScene, 0xfff2e2, 9.0, 3.2, 3.2, new THREE.Vector3(-4.2, 2.6, 5.0), target);
    // Fill: broad, dim, slightly cool, camera-right.
    softbox(envScene, 0xe6eeff, 2.2, 4.0, 3.0, new THREE.Vector3(5.2, 0.6, 4.2), target);
    // Rim strips behind the speaker.
    softbox(envScene, 0xfff0dd, 7.0, 0.8, 4.5, new THREE.Vector3(-4.5, 1.5, -5.5), target);
    softbox(envScene, 0xdfe8ff, 5.5, 0.8, 4.5, new THREE.Vector3(4.8, 1.2, -5.2), target);
    // Overhead practicals of the chamber.
    softbox(envScene, 0xffe0b0, 3.0, 6.0, 1.0, new THREE.Vector3(0, 7.5, 0.5), target);
    // Warm floor bounce (wood desks).
    softbox(envScene, 0x6b4a30, 1.2, 12, 6, new THREE.Vector3(0, -6, 2), target);

    const pmrem = new THREE.PMREMGenerator(renderer);
    const rt = pmrem.fromScene(envScene, 0.02);
    pmrem.dispose();
    envScene.traverse(obj => {
        if (obj.geometry) obj.geometry.dispose();
        if (obj.material) obj.material.dispose();
    });
    return rt;
}

export function createStudioLights(scene) {
    const group = new THREE.Group();
    group.name = 'studio-lights';

    const key = new THREE.DirectionalLight(0xfff1e0, 2.7);
    key.position.set(-1.25, 0.95, 1.6);
    key.target.position.set(0, 0, 0.02);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.camera.left = -0.3;
    key.shadow.camera.right = 0.3;
    key.shadow.camera.top = 0.3;
    key.shadow.camera.bottom = -0.42;
    key.shadow.camera.near = 1.2;
    key.shadow.camera.far = 3.6;
    key.shadow.bias = -0.00025;
    key.shadow.normalBias = 0.0012;
    key.shadow.radius = 7;
    key.shadow.blurSamples = 16;
    group.add(key, key.target);

    const fill = new THREE.DirectionalLight(0xdfe7ff, 0.45);
    fill.position.set(1.6, 0.3, 1.4);
    group.add(fill);

    const rimL = new THREE.DirectionalLight(0xffe6c8, 2.1);
    rimL.position.set(-1.2, 0.9, -1.6);
    group.add(rimL);
    const rimR = new THREE.DirectionalLight(0xd8e4ff, 1.6);
    rimR.position.set(1.3, 0.7, -1.5);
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
