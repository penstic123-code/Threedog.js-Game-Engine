// Many-lights stress scene: ground, a grid of pillars and N coloured point lights (--lights, default 1024) scattered between them,
// 64 of which cast shadows. The lights are lightPool sources (src/lightPool.js), `--moving M` makes M of them wander every frame. The engine's Quality picks how the lights are shaded (src/lighting.js).
// Procedural only (no external assets); a seeded generator keeps every run identical.
import * as THREE from 'three/webgpu';
import { createLightPool } from '../src/lightPool.js';

export const SIZE = { width: 1920, height: 1080 };

export function build(opts = {}) {
  const N = opts.lights || 1024;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x05060a);

  const camera = new THREE.PerspectiveCamera(55, SIZE.width / SIZE.height, 0.1, 200);
  camera.position.set(0, 9, 34);
  camera.lookAt(0, 1.5, 0);
  camera.updateMatrixWorld();

  let seed = 12345;
  const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);

  const ground = new THREE.Mesh(new THREE.PlaneGeometry(120, 120), new THREE.MeshStandardMaterial({ color: 0x9a9a9a, roughness: 0.85 }));
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);

  const pillarMat = new THREE.MeshStandardMaterial({ color: 0xcfcfcf, roughness: 0.6 });
  const pillarGeo = new THREE.BoxGeometry(1.4, 6, 1.4);
  for (let x = -5; x <= 5; x++) {
    for (let z = -5; z <= 5; z++) {
      const p = new THREE.Mesh(pillarGeo, pillarMat);
      p.position.set(x * 6, 3, z * 6 - 4);
      p.castShadow = p.receiveShadow = true;
      scene.add(p);
    }
  }

  // Lights sit between the pillar rows (offset half a cell), low enough to graze the ground.
  const SHADOWED = Math.min(64, N);
  const pool = createLightPool(scene, { point: 8, shadows: 4 });   // real lights only matter below the ReSTIR tier; the shadow-casting sources compete for 4 shadow maps
  const base = [], handles = [];
  for (let i = 0; i < N; i++) {
    const color = new THREE.Color().setHSL(rnd(), 0.8, 0.55), intensity = 60 * Math.min(1, (16 / N) ** 0.7);
    const p = { x: (rnd() - 0.5) * 66 + 3, y: 0.8 + rnd() * 2.5, z: (rnd() - 0.5) * 66 - 1 };
    base.push(p);
    handles.push(pool.add(p, { color, intensity, distance: 9, decay: 2, castShadow: i < SHADOWED }));
  }
  // --moving M: every M-th... light drifts on a small circle each frame (spread over the whole array, so dirty records are scattered, not one block)
  const M = Math.min(N, opts.moving || 0), stride = M ? Math.floor(N / M) : 0, tmp = { x: 0, y: 0, z: 0 };
  const step = M ? (f) => {
    const t0 = performance.now(), a = f * 0.1;
    for (let k = 0; k < M; k++) {
      const i = k * stride, b = base[i], ph = i * 0.37;
      tmp.x = b.x + Math.cos(a + ph) * 0.8; tmp.y = b.y; tmp.z = b.z + Math.sin(a + ph) * 0.8;
      handles[i].set({ position: tmp });
    }
    pool.store.cpuMs += performance.now() - t0;   // moving the lights is light handling too
  } : undefined;
  scene.add(new THREE.HemisphereLight(0x223355, 0x080808, 0.4));

  return { scene, camera, managed: true, step };
}
