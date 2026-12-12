// T1 scene: textured ground + sun with a canopy of alpha-tested leaf cards (procedural cut-out texture, no external assets).
// Env: LEAF_ALPHA=0 turns alphaTest off (leaves become solid cards, for the frame-time comparison); LEAF_N sets the card count.
import * as THREE from 'three';
import { build as buildTextured, SIZE } from './textured.js';

export { SIZE };

// Alpha 255 inside a star-ish blob made of 6 petals, 0 outside; rgb green.
function makeLeafTexture(size = 128) {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = (x + 0.5) / size * 2 - 1, v = (y + 0.5) / size * 2 - 1;
    const r = Math.hypot(u, v), a = Math.atan2(v, u);
    const solid = r < 0.35 + 0.55 * Math.abs(Math.cos(a * 3));
    const i = (y * size + x) * 4;
    data[i] = 60; data[i + 1] = 150 + (r * 60) | 0; data[i + 2] = 50; data[i + 3] = solid ? 255 : 0;
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

export function build() {
  const { scene, camera } = buildTextured();
  const alphaOn = process.env.LEAF_ALPHA !== '0';
  const n = parseInt(process.env.LEAF_N || '40', 10);
  const mat = new THREE.MeshStandardMaterial({ map: makeLeafTexture(), alphaTest: alphaOn ? 0.5 : 0, side: THREE.DoubleSide, roughness: 0.8 });
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const geo = new THREE.PlaneGeometry(1.6, 1.6);
  for (let i = 0; i < n; i++) {
    const m = new THREE.Mesh(geo, mat);
    m.position.set((rnd() - 0.5) * 7, 3 + rnd() * 1.2, (rnd() - 0.5) * 5);
    m.rotation.set(-Math.PI / 2 + (rnd() - 0.5) * 0.6, (rnd() - 0.5) * 6, 0);
    m.castShadow = true; m.receiveShadow = true;
    scene.add(m);
  }
  camera.position.set(4, 7, 8);
  camera.lookAt(0, 0.5, 0);
  camera.updateMatrixWorld();
  return { scene, camera };
}
