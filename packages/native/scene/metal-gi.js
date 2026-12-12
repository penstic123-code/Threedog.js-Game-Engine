// GI through metals: a closed white room lit by the sun through one window, with a rough gold slab beside the back wall and a copper ball in the sun patch.
// What it checks: indirect light that goes through a metal (the slab mirrors the sunlit floor and the sky onto the wall, gold-tinted; the ball tints the floor
// around it). The engine's GI rays must follow the metal's specular lobe for that; a GI that only follows diffuse albedo leaves those walls too dark and grey.
// Plain three content, drawn by the engine's Quality tier (managed); no environment map or hemisphere light, so the sky the camera sees (scene.background)
// is the only distant light, the same as for the reference path tracer. Run: node bin/lookcheck.mjs metal-gi --quality high
import * as THREE from 'three';

export const SIZE = { width: 1280, height: 720 };

export function build() {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x9bc4e8);
  scene.userData.sunAngularSize = 0.8;
  const camera = new THREE.PerspectiveCamera(60, SIZE.width / SIZE.height, 0.05, 100);
  camera.position.set(-1.5, 1.5, 1.7);
  camera.lookAt(0.7, 0.9, -1.2);
  camera.updateMatrixWorld();

  const white = new THREE.MeshStandardMaterial({ color: 0xd8d8d8, roughness: 0.9 });
  const floor = new THREE.MeshStandardMaterial({ color: 0x9a8c7a, roughness: 0.8 });
  const box = (w, h, d, mat, x, y, z, ry = 0) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    m.position.set(x, y, z);
    m.rotation.y = ry;
    m.castShadow = m.receiveShadow = true;
    scene.add(m);
    return m;
  };
  // Room 4 x 3 x 4 m (inside x, z in -2..2, y in 0..3), walls 0.2 m thick so no ray leaks through a seam.
  box(4.4, 0.2, 4.4, floor, 0, -0.1, 0);
  box(4.4, 0.2, 4.4, white, 0, 3.1, 0);
  box(4.4, 3.2, 0.2, white, 0, 1.5, -2.1);
  box(4.4, 3.2, 0.2, white, 0, 1.5, 2.1);
  box(0.2, 3.2, 4.4, white, 2.1, 1.5, 0);
  // -X wall with a window (y 1..2.4, z -1..1)
  box(0.2, 1.0, 4.4, white, -2.1, 0.5, 0);
  box(0.2, 0.6, 4.4, white, -2.1, 2.7, 0);
  box(0.2, 1.4, 1.2, white, -2.1, 1.7, -1.6);
  box(0.2, 1.4, 1.2, white, -2.1, 1.7, 1.6);

  // Rough gold slab beside the back wall, turned towards the window, and a copper ball in the sun patch.
  box(1.6, 2.0, 0.06, new THREE.MeshStandardMaterial({ color: 0xffc35a, metalness: 1, roughness: 0.3 }), 0.9, 1.0, -1.35, -0.6);
  const ball = new THREE.Mesh(new THREE.SphereGeometry(0.45, 48, 24), new THREE.MeshStandardMaterial({ color: 0xf0a070, metalness: 1, roughness: 0.2 }));
  ball.position.set(0.1, 0.45, 0.2);
  ball.castShadow = ball.receiveShadow = true;
  scene.add(ball);

  const sun = new THREE.DirectionalLight(0xfff2da, 10);
  sun.position.set(-8, 6, 1);
  sun.target.position.set(0, 0, 0);
  sun.castShadow = true;
  sun.shadow.camera.left = -4; sun.shadow.camera.right = 4; sun.shadow.camera.top = 4; sun.shadow.camera.bottom = -4;
  sun.shadow.mapSize.set(2048, 2048);
  scene.add(sun, sun.target);
  return { scene, camera, managed: true };
}
