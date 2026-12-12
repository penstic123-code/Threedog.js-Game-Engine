// ReSTIR light leak across a thin occluder: a floor split by a thin wall (5 cm), a cluster of warm lights on one side and of cool lights on the other.
// The camera looks down the wall from above, so floor pixels on both sides sit next to each other on screen at the same depth and normal: spatial
// reuse takes neighbours from the far side, whose lights cannot reach this side. Biased reuse counts them anyway and darkens the floor along the wall;
// unbiased reuse (Quality restirSpatial) does not (src/restir.js tsl_rsSpatial). examples/restir-leak.mjs compares both against the brute-force reference.
// Few lights (6 a side, --lights sets the count per side): 8 candidates nearly cover them, so the per-pixel noise is low and the error the two
// modes differ in is the leak. With many lights a side the noise dominates and unbiased, which is noisier, comes out worse at frame 8 (design doc,
// "实测（第 3 步）"). 12 lights are under tier high's analytic slots, so ReSTIR runs only when asked (restir: 'on', shot.mjs --restir on).
// Procedural only; a seeded generator keeps every run identical. The lights are lightPool sources (src/lightPool.js).
import * as THREE from 'three/webgpu';
import { createLightPool } from '../src/lightPool.js';

export const SIZE = { width: 1920, height: 1080 };

export function build(opts = {}) {
  const N = opts.lights || 6;   // per side
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x05060a);

  const camera = new THREE.PerspectiveCamera(50, SIZE.width / SIZE.height, 0.1, 100);
  camera.position.set(0, 7, 14);
  camera.lookAt(0, 0, -3);
  camera.updateMatrixWorld();

  let seed = 2468;
  const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);

  const floor = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.MeshStandardMaterial({ color: 0x9a9a9a, roughness: 0.85 }));
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);

  const wall = new THREE.Mesh(new THREE.BoxGeometry(0.05, 2, 30), new THREE.MeshStandardMaterial({ color: 0xcfcfcf, roughness: 0.6 }));
  wall.position.set(0, 1, -4);
  wall.castShadow = wall.receiveShadow = true;
  scene.add(wall);

  // Lights below the wall's top and close to it on each side, so floor pixels next to the wall are lit by their own side only.
  const pool = createLightPool(scene, { point: 8 });
  for (let side = -1; side <= 1; side += 2) {
    for (let i = 0; i < N; i++) {
      const color = new THREE.Color().setHSL(side < 0 ? 0.08 + rnd() * 0.05 : 0.58 + rnd() * 0.05, 0.8, 0.55);
      const p = { x: side * (0.5 + rnd() * 2), y: 0.8 + rnd() * 0.8, z: -16 + rnd() * 22 };
      pool.add(p, { color, intensity: 6, distance: 8, decay: 2 });
    }
  }
  scene.add(new THREE.HemisphereLight(0x223355, 0x080808, 0.2));

  return { scene, camera, managed: true };
}
