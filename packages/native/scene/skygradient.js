// One white matte sphere alone under a directional sky (scene.backgroundNode: bright warm zenith, dark blue nadir, a red-ish +X side) and no lights:
// the sky is the only light. What it checks (examples/sky-check.mjs): a ray that leaves the scene sees the sky by direction (sky.js), so the sphere's top is
// lit much more than its bottom and its +X side takes the red; a flat sky colour would light every side the same.
// Run: node bin/shot.mjs skygradient out.png --quality high   (and --reference 256 for the path tracer)
import * as THREE from 'three/webgpu';
import { Fn, vec3, mix, positionWorldDirection, smoothstep } from 'three/tsl';

export const SIZE = { width: 640, height: 360 };

export function build() {
  const scene = new THREE.Scene();
  const dir = positionWorldDirection.normalize();
  const zenith = vec3(2.0, 1.7, 1.2), nadir = vec3(0.02, 0.03, 0.06), sideX = vec3(1.5, 0.2, 0.1), sideZ = vec3(0.1, 1.2, 0.2);
  scene.backgroundNode = Fn(() => {
    const k = smoothstep(-0.6, 0.8, dir.y);
    return mix(nadir, zenith, k).add(sideX.mul(smoothstep(0.3, 1.0, dir.x).mul(0.5))).add(sideZ.mul(smoothstep(0.4, 1.0, dir.z).mul(0.5)));
  })();
  const camera = new THREE.PerspectiveCamera(40, SIZE.width / SIZE.height, 0.05, 100);
  camera.position.set(0, 0, 5);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  const ball = new THREE.Mesh(new THREE.SphereGeometry(1, 64, 32), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1 }));
  scene.add(ball);
  return { scene, camera, managed: true };
}
