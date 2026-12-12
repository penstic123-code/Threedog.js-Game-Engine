// N0b test scene: basic scene + procedural checkerboard DataTexture (with mipmaps, RepeatWrapping, anisotropy) on the ground + directional light shadows.
// Plain three.js API only: used by both Chrome WebGPU reference and native headless shot.
import * as THREE from 'three';
import { time, color } from 'three/tsl';

export const SIZE = { width: 1280, height: 720 };

function makeCheckerTexture(size = 256, cells = 8) {
  const data = new Uint8Array(size * size * 4);
  const step = size / cells;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const light = (((x / step) | 0) + ((y / step) | 0)) % 2 === 0;
      const i = (y * size + x) * 4;
      data[i] = light ? 200 : 90;
      data[i + 1] = light ? 214 : 122;
      data[i + 2] = light ? 185 : 66;
      data[i + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(4, 4);
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

export function build() {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x8fb4d9);

  const camera = new THREE.PerspectiveCamera(50, SIZE.width / SIZE.height, 0.1, 100);
  camera.position.set(5.5, 4, 8);
  camera.lookAt(0, 0.8, 0);
  camera.updateMatrixWorld();

  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(20, 20),
    new THREE.MeshStandardMaterial({ map: makeCheckerTexture(), roughness: 0.95, metalness: 0 })
  );
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);

  const row = [
    [new THREE.BoxGeometry(1.4, 1.4, 1.4), 0xc0392b, 0.9, 0.0, -3, 0],
    [new THREE.SphereGeometry(0.9, 48, 24), 0x2e86de, 0.25, 0.0, -1, 1],
    [new THREE.SphereGeometry(0.9, 48, 24), 0xd4af37, 0.5, 1.0, 1.2, 0],
    [new THREE.BoxGeometry(1.2, 2.2, 1.2), 0xdddddd, 0.15, 1.0, 3.2, 0.5],
  ];
  for (const [geometry, c, roughness, metalness, x, z] of row) {
    const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: c, roughness, metalness }));
    mesh.position.set(x, geometry.parameters.height ? geometry.parameters.height / 2 : 0.9, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);
  }

  const shared = new THREE.MeshStandardMaterial({ color: 0x8e44ad, roughness: 0.6, metalness: 0 });
  for (const [x, z] of [[-4.5, 2], [-4.5, 3.2]]) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.8, 0.8), shared);
    m.position.set(x, 0.4, z);
    m.castShadow = true;
    m.receiveShadow = true;
    scene.add(m);
  }
  const animated = new THREE.MeshStandardNodeMaterial({ roughness: 0.4, metalness: 0 });
  animated.colorNode = color(0xe67e22).add(time.mul(0));
  const torus = new THREE.Mesh(new THREE.TorusGeometry(0.6, 0.25, 16, 48), animated);
  torus.position.set(0.5, 0.85, 2.8);
  torus.castShadow = true;
  torus.receiveShadow = true;
  scene.add(torus);

  const sun = new THREE.DirectionalLight(0xfff2e0, 3);
  sun.position.set(6, 10, 4);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  sun.shadow.camera.left = -8;
  sun.shadow.camera.right = 8;
  sun.shadow.camera.top = 8;
  sun.shadow.camera.bottom = -8;
  sun.shadow.camera.near = 1;
  sun.shadow.camera.far = 30;
  sun.shadow.bias = -0.0005;
  scene.add(sun);
  scene.add(new THREE.HemisphereLight(0xbcd6ff, 0x4a5a3a, 1));

  return { scene, camera };
}
