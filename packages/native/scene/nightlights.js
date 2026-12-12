// Night street: the light part of the 3.x `night-lights` example (packages/engine/examples/techniques/night-lights) on the native lightPool.
// Street lamps are pool sources (a spot aimed down: a light pool on the road, the walls above stay dark) with an emissive head; lit windows and signs are emissive
// materials. The numbers are the 3.x technique's (lamp 80 cd, reach 18 m, decay 2, cone 1.0 rad / penumbra 0.8; head 2.5, windows 0.6, signs 1.4), at full night.
// Not ported: halo sprites and bloom (picture/post work, not lights), the calendar-driven dusk (the pool's `dusk` option exists; this scene is fixed at night).
// The pool holds 10 real spot lights for the tiers without ReSTIR, one per street lamp (describe().lightPool shows it).
import * as THREE from 'three/webgpu';
import { createLightPool } from '../src/lightPool.js';
import { skyGround } from './skyGround.js';

export const SIZE = { width: 1920, height: 1080 };

const C = { road: 0x5c5c60, curb: 0x8a8a8c, wall: 0x7c7c80, pole: 0x505054, glass: 0x18181a, head: 0x202020, windowWarm: 0xffb36b, windowCool: 0xc8d8ff, signCyan: 0x30e0ff, signPink: 0xff3a8a };
const LAMP = { color: 0xffc58a, intensity: 80, distance: 18, decay: 2, angle: 1.0, penumbra: 0.8, headEmissive: 2.5, windowEmissive: 0.6, windowCool: 0.45, signEmissive: 1.4 };

export function build() {
  const scene = new THREE.Scene();
  // night sky (3.x NIGHT hemisphere values as the sky field): seen and lighting the street, with the moon
  scene.background = scene.environment = skyGround(0x212121, 0x3a3a3a, 0.087 / Math.PI);
  const camera = new THREE.PerspectiveCamera(55, SIZE.width / SIZE.height, 0.1, 300);
  camera.position.set(3.2, 1.7, 12);
  camera.lookAt(-1, 1.2, -20);
  camera.updateMatrixWorld();

  const gray = (color, roughness = 0.9) => new THREE.MeshStandardMaterial({ color, roughness });
  const glowing = (emissive, k) => new THREE.MeshStandardMaterial({ color: C.glass, emissive, emissiveIntensity: k, roughness: 0.3 });
  const mat = {
    road: gray(C.road, 0.8), curb: gray(C.curb), wall: gray(C.wall), pole: gray(C.pole),
    windowWarm: glowing(C.windowWarm, LAMP.windowEmissive), windowCool: glowing(C.windowCool, LAMP.windowCool), signCyan: glowing(C.signCyan, LAMP.signEmissive), signPink: glowing(C.signPink, LAMP.signEmissive),
    head: new THREE.MeshStandardMaterial({ color: C.head, roughness: 1, emissive: LAMP.color, emissiveIntensity: LAMP.headEmissive }),
  };
  const add = (g, m, [x, y, z]) => { const mesh = new THREE.Mesh(g, m); mesh.position.set(x, y, z); mesh.receiveShadow = true; mesh.castShadow = true; scene.add(mesh); return mesh; };

  // ---- the street (same layout as the 3.x example) ----
  add(new THREE.PlaneGeometry(10, 160).rotateX(-Math.PI / 2), mat.road, [0, 0, -50]);
  for (const x of [-6.5, 6.5]) add(new THREE.BoxGeometry(3, 0.15, 160), mat.curb, [x, 0.075, -50]);
  for (const side of [-1, 1]) for (let z = 10, i = 0; z > -110; z -= 14, i++) {
    const h = 8 + ((i * 7 + (side > 0 ? 3 : 0)) % 5) * 2;
    add(new THREE.BoxGeometry(6, h, 12), mat.wall, [side * 11, h / 2, z]);
    for (let fy = 2; fy < h - 1; fy += 3) for (const dz of [-3.5, 0, 3.5]) {
      const k = (i * 5 + fy * 3 + dz * 2 + side) % 7;
      if (k > 3) continue;   // about half the windows are dark: all lit reads as an office tower, not a street at night
      add(new THREE.PlaneGeometry(1.4, 1.6).rotateY(-side * Math.PI / 2), k === 0 ? mat.windowCool : mat.windowWarm, [side * 7.99, fy, z + dz]).castShadow = false;
    }
  }
  add(new THREE.BoxGeometry(0.15, 0.7, 3.2), mat.signCyan, [-7.9, 4.2, -6]).castShadow = false;
  add(new THREE.BoxGeometry(0.15, 2.6, 0.6), mat.signPink, [7.9, 4.5, -22]).castShadow = false;

  // ---- the moon (3.x NIGHT values) ----
  const moon = new THREE.DirectionalLight(0xa8a8a8, 0.4);
  moon.position.set(-40, 60, 30); moon.target.position.set(0, 0, -50);
  scene.add(moon, moon.target);

  // ---- the lamps: pool sources ----
  const pool = createLightPool(scene, { spot: 10, point: 0 });
  const lamps = [];
  for (let z = 8, i = 0; z > -110; z -= 13, i++) {
    const x = i % 2 ? 5.2 : -5.2;
    add(new THREE.CylinderGeometry(0.08, 0.1, 5.6, 8), mat.pole, [x, 2.8, z]);
    add(new THREE.BoxGeometry(0.7, 0.12, 0.35), mat.pole, [x * 0.9, 5.62, z]);
    add(new THREE.BoxGeometry(0.5, 0.06, 0.28), mat.head, [x * 0.86, 5.53, z]).castShadow = false;
    lamps.push(pool.add({ x: x * 0.86, y: 5.45, z }, { type: 'spot', name: 'street lamp', color: LAMP.color, intensity: LAMP.intensity, distance: LAMP.distance, decay: LAMP.decay, angle: LAMP.angle, penumbra: LAMP.penumbra }));
  }
  return { scene, camera, managed: true };
}
