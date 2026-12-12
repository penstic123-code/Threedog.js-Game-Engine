// Frame-lag discriminator scene: unlit ring of coloured columns, camera yaws by a large fixed step per frame (~27 px at 1280 px),
// so a one-frame-late upscaler output is off by a whole step while a jitter/MV error is only sub-pixel to a few pixels.
import * as THREE from 'three';

export const SIZE = { width: 1280, height: 720 };
export const YAW_STEP = 0.02;

export function build() {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x202020);
  const camera = new THREE.PerspectiveCamera(50, SIZE.width / SIZE.height, 0.1, 100);
  const count = 90;
  for (let i = 0; i < count; i++) {
    const a = (i / count) * Math.PI * 2;
    const m = new THREE.Mesh(new THREE.BoxGeometry(0.5, 6, 0.5),
      new THREE.MeshBasicMaterial({ color: new THREE.Color().setHSL((i * 0.618) % 1, 0.9, 0.5) }));
    m.position.set(Math.sin(a) * 10, 0, -Math.cos(a) * 10);
    scene.add(m);
  }
  const step = (frame) => {
    camera.rotation.set(0, -frame * YAW_STEP, 0);
    camera.updateMatrixWorld();
  };
  return { scene, camera, step };
}
