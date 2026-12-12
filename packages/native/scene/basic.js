// The N0 test scene: one module, used by the Chrome WebGPU reference page and by the native headless shot, so both draw the same thing.
// Plain three.js API only (no renderer import): the renderer is whoever calls build().
import * as THREE from 'three';
import { time, color } from 'three/tsl';

export const SIZE = { width: 1280, height: 720 };

export function build() {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x8fb4d9);

  const camera = new THREE.PerspectiveCamera(50, SIZE.width / SIZE.height, 0.1, 100);
  camera.position.set(5.5, 4, 8);
  camera.lookAt(0, 0.8, 0);
  camera.updateMatrixWorld();

  const ground = new THREE.Mesh(new THREE.PlaneGeometry(20, 20), new THREE.MeshStandardMaterial({ color: 0x6b8f4e, roughness: 0.95, metalness: 0 }));
  ground.rotation.x = -Math.PI / 2;
  scene.add(ground);

  // [geometry, color, roughness, metalness, x, z]: rough dielectric, glossy dielectric, rough metal, polished metal
  const row = [
    [new THREE.BoxGeometry(1.4, 1.4, 1.4), 0xc0392b, 0.9, 0.0, -3, 0],
    [new THREE.SphereGeometry(0.9, 48, 24), 0x2e86de, 0.25, 0.0, -1, 1],
    [new THREE.SphereGeometry(0.9, 48, 24), 0xd4af37, 0.5, 1.0, 1.2, 0],
    [new THREE.BoxGeometry(1.2, 2.2, 1.2), 0xdddddd, 0.15, 1.0, 3.2, 0.5],
  ];
  for (const [geometry, color, roughness, metalness, x, z] of row) {
    const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color, roughness, metalness }));
    mesh.position.set(x, geometry.parameters.height ? geometry.parameters.height / 2 : 0.9, z);
    scene.add(mesh);
  }

  // Binding-group sharing: two meshes share one material, and a node material that reads TSL `time` gets an extra (frame) bind group, so the same
  // shared groups sit at different group indices in different shaders. time * 0 keeps the picture independent of when it is drawn.
  const shared = new THREE.MeshStandardMaterial({ color: 0x8e44ad, roughness: 0.6, metalness: 0 });
  for (const [x, z] of [[-4.5, 2], [-4.5, 3.2]]) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.8, 0.8), shared);
    m.position.set(x, 0.4, z);
    scene.add(m);
  }
  const animated = new THREE.MeshStandardNodeMaterial({ roughness: 0.4, metalness: 0 });
  animated.colorNode = color(0xe67e22).add(time.mul(0));
  const torus = new THREE.Mesh(new THREE.TorusGeometry(0.6, 0.25, 16, 48), animated);
  torus.position.set(0.5, 0.85, 2.8);
  scene.add(torus);

  const sun = new THREE.DirectionalLight(0xfff2e0, 3);
  sun.position.set(6, 10, 4);
  scene.add(sun);
  scene.add(new THREE.HemisphereLight(0xbcd6ff, 0x4a5a3a, 1));

  return { scene, camera };
}
