// Indoor bedroom scene (nc_bedroom_day.glb): GLTFLoader, an even blue sky outside (the background and the environment), DirectionalLight sunlight through the window.
// Plain three content only: GI, ray shadows/reflections, AO and upscaling come from the engine's quality tier (src/quality.js, `managed`).
// Shared between Node (NativeRenderer) and Chrome WebGPU (bin/reference.mjs).
import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { skyGround } from './skyGround.js';

export const SIZE = { width: 1280, height: 720 };
export const DEFAULT_GLB = 'Z:/Lucent/scenes/imported/nc_bedroom_day/nc_bedroom_day.glb';
const SUN_ANGULAR_SIZE = 0.8; // degrees (~solar disc soft penumbra for RT shadows), read by the engine from scene.userData

// Camera from nc_bedroom_day.scene.json; sun at ~33 deg elevation so 4-pane window light lands cleanly across desk, wood floor, carpet & bed.
const SUN_DIR = new THREE.Vector3(-0.84, 0.54, 0.04).normalize();
// Secondary sun angle for --sun-move: low oblique sun from +Z side shining higher onto the -Z back wall & ceiling
const SUN_DIR_ALT = new THREE.Vector3(-0.78, 0.16, 0.60).normalize();
const _sunDir = new THREE.Vector3();
const CAM_POS = new THREE.Vector3(1.55, 1.55, 1.5);
const CAM_QUAT = new THREE.Quaternion(-0.09280850123259497, 0.3554190571384904, 0.03549120963361762, 0.9294107003690503);
const CAM_FOV_DEG = 1.0821041362364843 * 180 / Math.PI;

async function loadGlbBuffer() {
  if (typeof process !== 'undefined' && process.versions?.node) {
    const { existsSync, readFileSync } = await import('node:fs');
    const glbPath = process.env.THREEDOG_BEDROOM || DEFAULT_GLB;
    if (!existsSync(glbPath)) {
      throw new Error(`bedroom scene asset not found: ${glbPath} (set THREEDOG_BEDROOM to override)`);
    }
    const buf = readFileSync(glbPath);
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  }
  const res = await fetch('/assets/nc_bedroom_day.glb');
  if (!res.ok) throw new Error(`bedroom scene asset fetch failed: ${res.status}`);
  return res.arrayBuffer();
}

export function build(opts = {}) {
  const sunMove = !!opts.sunMove;
  const scene = new THREE.Scene();
  scene.background = scene.environment = skyGround(0x9bc4e8, 0x9bc4e8, 1);   // the sky seen through the window is the sky that lights the room
  scene.userData.sunAngularSize = SUN_ANGULAR_SIZE;

  const camera = new THREE.PerspectiveCamera(CAM_FOV_DEG, SIZE.width / SIZE.height, 0.05, 500);
  camera.position.copy(CAM_POS);
  camera.quaternion.copy(CAM_QUAT);
  camera.updateMatrixWorld();

  // Warm daytime sun shining obliquely through the -X window onto the desk, floor, carpet, and bed
  const sun = new THREE.DirectionalLight(0xfff2da, 14.0);
  sun.position.copy(SUN_DIR).multiplyScalar(12);
  sun.target.position.set(0, 0.6, 0);
  sun.castShadow = true;
  sun.shadow.camera.near = 2;
  sun.shadow.camera.far = 22;
  sun.shadow.camera.left = -3.2;
  sun.shadow.camera.right = 3.2;
  sun.shadow.camera.top = 3.2;
  sun.shadow.camera.bottom = -3.2;
  sun.shadow.bias = -0.0003;
  sun.shadow.normalBias = 0.015;
  scene.add(sun, sun.target);

  async function beforeRender() {
    const loader = new GLTFLoader();
    const ab = await loadGlbBuffer();
    const gltf = await loader.parseAsync(ab, '');
    gltf.scene.traverse(obj => {
      if (!obj.isMesh) return;
      const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
      const isGlass = !!(mat && (mat.transmission > 0 || mat.transparent));
      obj.castShadow = !isGlass;
      obj.receiveShadow = true;
    });
    scene.add(gltf.scene);
  }

  function step(frame, totalFrames) {
    if (sunMove && totalFrames > 1) {
      const rampFrames = Math.max(1, Math.floor(totalFrames * 0.4));
      const t = Math.min(1, frame / rampFrames);
      _sunDir.copy(SUN_DIR).lerp(SUN_DIR_ALT, t).normalize();
      sun.position.copy(_sunDir).multiplyScalar(12);
      sun.updateMatrixWorld();
    }
  }

  return { scene, camera, step, beforeRender, managed: true };
}
