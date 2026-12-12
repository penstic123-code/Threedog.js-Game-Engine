// Big procedural landscape for the low tier's cascaded sun shadow: 500 m ground and rows of boxes/pillars from 4 m to 400 m away.
// Plain three content only (managed: the engine's Quality decides CSM vs one shadow map from the scene size). No external assets.
import * as THREE from 'three/webgpu';
import { skyGround } from './skyGround.js';

export const SIZE = { width: 1280, height: 720 };

export function build() {
  const scene = new THREE.Scene();
  // the sky: a blue sky over a grass-coloured ground, seen and lighting the scene (intensity 0.7 / PI: a hemisphere light of 0.7)
  scene.background = scene.environment = skyGround(0xbcd8ff, 0x556644, 0.7 / Math.PI);
  const camera = new THREE.PerspectiveCamera(60, SIZE.width / SIZE.height, 0.3, 600);
  camera.position.set(0, 2.2, 6);
  camera.lookAt(0, 1.5, -60);
  camera.updateMatrixWorld();

  const sun = new THREE.DirectionalLight(0xfff2da, 3.5);
  sun.position.set(120, 90, 60);   // low-ish sun from the right: long shadows fall to the left across the rows
  sun.castShadow = true;
  sun.shadow.camera.near = 1;
  sun.shadow.camera.far = 800;
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.05;
  scene.add(sun, sun.target);

  const ground = new THREE.Mesh(new THREE.PlaneGeometry(500, 500), new THREE.MeshStandardMaterial({ color: 0x6f8a4e, roughness: 1 }));
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);

  // Deterministic LCG so every run draws the same picture.
  let seed = 7;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const box = new THREE.BoxGeometry(1, 1, 1);
  const mat = new THREE.MeshStandardMaterial({ color: 0xd8d2c4, roughness: 0.8 });
  for (let z = -4; z > -400; z -= 3 + Math.abs(z) * 0.08) {   // spacing grows with distance: far rows stay readable
    for (const x of [-18, -8, 2, 12, 22]) {
      const w = 1 + rnd() * 2, h = 2 + rnd() * 8 * (1 + Math.abs(z) / 100);
      const m = new THREE.Mesh(box, mat);
      m.scale.set(w * (1 + Math.abs(z) / 150), h, w * (1 + Math.abs(z) / 150));
      m.position.set(x + (rnd() - 0.5) * 3, h / 2, z);
      m.castShadow = m.receiveShadow = true;
      scene.add(m);
    }
  }
  return { scene, camera, managed: true };
}
