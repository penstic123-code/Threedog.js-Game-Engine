// Lighting semantics across tiers (examples/tier-lighting-check.mjs; node bin/shot.mjs tiers out.png [--reference N] draws the default 'gi').
// A 4 x 3 x 4 m white room lit by the sun through one window, nothing else but the sky colour (no environment map, no hemisphere light: same light for the reference path tracer).
//   'gi'      a Lambert and a Standard sphere (same colour, roughness 1, metalness 0) side by side in the room's shade: their indirect brightness should agree.
//   'metals'  eleven spheres, metalness 0..1 in steps of 0.1, same colour and roughness 0.15, in a row.
//   'metalsFlat' the same row with every sphere at metalness 0.5: what the row's position alone does to the light (the ramp is read against it).
//   'lights'  the room with 12 shadow-casting point lights instead of the sun.
//   'outdoor' no room: two far-apart blocks (scene wider than the GI volume's limit, so no probe grid) on a ground plane, one metal sphere, light only from a uniform sky
//             (background colour = scene.environment's colour, so the IBL and the sky rays see the same sky).
import * as THREE from 'three';

export const SIZE = { width: 640, height: 360 };
export const SKY = 0x9bc4e8;

export function build({ mode = 'gi' } = {}) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(SKY);
  scene.userData.sunAngularSize = 0.8;
  const camera = new THREE.PerspectiveCamera(60, SIZE.width / SIZE.height, 0.05, 300);
  const probes = {};   // name -> world position of a sphere's centre: the check reads the pixels around its projection
  const mat = (o) => new THREE.MeshStandardMaterial(o);
  const add = (geo, m, x, y, z) => { const o = new THREE.Mesh(geo, m); o.position.set(x, y, z); o.castShadow = o.receiveShadow = true; scene.add(o); return o; };
  const box = (w, h, d, m, x, y, z) => add(new THREE.BoxGeometry(w, h, d), m, x, y, z);
  const sphere = (r, m, x, y, z, name) => { probes[name] = new THREE.Vector3(x, y, z); return add(new THREE.SphereGeometry(r, 48, 24), m, x, y, z); };

  if (mode === 'outdoor') {
    scene.fog = null;
    const env = new THREE.Scene();
    env.background = new THREE.Color(SKY);
    scene.userData.envScene = env;   // the check turns it into scene.environment (needs the renderer's PMREM)
    box(200, 0.2, 200, mat({ color: 0x806a50, roughness: 0.9 }), 0, -0.1, 0);
    box(6, 8, 6, mat({ color: 0xaaaaaa, roughness: 0.9 }), -30, 4, -6);
    box(6, 8, 6, mat({ color: 0xaaaaaa, roughness: 0.9 }), 30, 4, -6);
    sphere(0.6, mat({ color: 0xf0f0f0, metalness: 1, roughness: 0.08 }), 0, 0.6, 0, 'metal');
    camera.position.set(0, 1.4, 4); camera.lookAt(0, 0.8, 0);
    camera.updateMatrixWorld();
    return { scene, camera, managed: true, probes };
  }

  const white = mat({ color: 0xd8d8d8, roughness: 0.9 });
  box(4.4, 0.2, 4.4, mat({ color: 0x9a8c7a, roughness: 0.8 }), 0, -0.1, 0);
  box(4.4, 0.2, 4.4, white, 0, 3.1, 0);
  box(4.4, 3.2, 0.2, white, 0, 1.5, -2.1);
  box(4.4, 3.2, 0.2, white, 0, 1.5, 2.1);
  box(0.2, 3.2, 4.4, white, 2.1, 1.5, 0);
  if (mode === 'lights') {
    box(0.2, 3.2, 4.4, white, -2.1, 1.5, 0);
    for (let i = 0; i < 12; i++) {
      const l = new THREE.PointLight(0xfff0dd, 2.5, 7, 2);
      l.position.set(-1.6 + (i % 4) * 1.05, 2.4 - (i % 3) * 0.3, -1.4 + Math.floor(i / 4) * 1.4);
      l.castShadow = true; l.shadow.mapSize.set(256, 256);
      scene.add(l);
    }
    camera.position.set(0, 1.5, 1.8); camera.lookAt(0, 1.2, -1.5);
    camera.updateMatrixWorld();
    return { scene, camera, managed: true, probes };
  }
  // -X wall with a window (y 1..2.4, z -1..1)
  box(0.2, 1.0, 4.4, white, -2.1, 0.5, 0);
  box(0.2, 0.6, 4.4, white, -2.1, 2.7, 0);
  box(0.2, 1.4, 1.2, white, -2.1, 1.7, -1.6);
  box(0.2, 1.4, 1.2, white, -2.1, 1.7, 1.6);
  const sun = new THREE.DirectionalLight(0xfff2da, 10);
  sun.position.set(-8, 6, 1); sun.target.position.set(0, 0, 0);
  sun.castShadow = true;
  sun.shadow.camera.left = -4; sun.shadow.camera.right = 4; sun.shadow.camera.top = 4; sun.shadow.camera.bottom = -4;
  sun.shadow.mapSize.set(2048, 2048);
  scene.add(sun, sun.target);
  if (mode === 'metals' || mode === 'metalsFlat') {
    for (let i = 0; i <= 10; i++) sphere(0.17, mat({ color: 0xc89a6a, metalness: mode === 'metals' ? i / 10 : 0.5, roughness: 0.15 }), -1.5 + i * 0.3, 0.9, 1.3, `m${i}`);
    camera.position.set(0, 1.0, -0.2); camera.lookAt(0, 0.9, 1.3);
  } else {
    // in the shade (the sun's patch ends before z = 1)
    const c = 0xd0a060;
    sphere(0.4, new THREE.MeshLambertMaterial({ color: c }), -0.5, 0.4, 1.4, 'lambert');
    sphere(0.4, mat({ color: c, roughness: 1, metalness: 0 }), 0.5, 0.4, 1.4, 'standard');
    camera.position.set(0, 1.2, -0.6); camera.lookAt(0, 0.5, 1.4);
  }
  camera.updateMatrixWorld();
  return { scene, camera, managed: true, probes };
}
