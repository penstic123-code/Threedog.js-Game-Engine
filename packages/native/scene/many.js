// N5 GPU-driven scene: 200,000 instanced boxes on a rolling field, frustum-culled via pure-TSL gpuCull.
import * as THREE from 'three';
import { gpuCull } from '../../engine/render/gpuCull.js';

export const SIZE = { width: 1280, height: 720 };

export function build() {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x8fb4d9);

  const camera = new THREE.PerspectiveCamera(50, SIZE.width / SIZE.height, 0.5, 220);
  camera.position.set(0, 18, 25);
  camera.lookAt(0, 0, -40);
  camera.updateMatrixWorld();

  const COLS = 500;
  const ROWS = 400;
  const COUNT = COLS * ROWS; // 200,000 instances
  const geo = new THREE.BoxGeometry(0.45, 0.45, 0.45);
  const mat = new THREE.MeshStandardMaterial({ color: 0xe67e22, roughness: 0.45, metalness: 0.1 });
  const mesh = new THREE.InstancedMesh(geo, mat, COUNT);

  const m = new THREE.Matrix4();
  let idx = 0;
  for (let r = 0; r < ROWS; r++) {
    const z = r - ROWS * 0.5;
    for (let c = 0; c < COLS; c++) {
      const x = c - COLS * 0.5;
      const y = Math.sin(x * 0.08) * Math.cos(z * 0.08) * 3.0;
      m.makeTranslation(x, y, z);
      mesh.setMatrixAt(idx++, m);
    }
  }
  mesh.instanceMatrix.needsUpdate = true;
  scene.add(mesh);

  const cull = gpuCull(mesh, camera);

  const sun = new THREE.DirectionalLight(0xfff2e0, 3);
  sun.position.set(40, 80, 30);
  scene.add(sun);
  scene.add(new THREE.HemisphereLight(0xbcd6ff, 0x4a5a3a, 1));

  return {
    scene,
    camera,
    totalInstances: COUNT,
    beforeRender: renderer => cull.update(renderer),
    readVisibleCount: renderer => cull.readVisibleCount(renderer),
  };
}
