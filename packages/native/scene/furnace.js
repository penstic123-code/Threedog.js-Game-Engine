// White furnace: a diffuse sphere (albedo 0.8) in a uniform white environment of radiance 1, no sun, no lights, nothing else.
// A correct path tracer returns albedo * 1 = 0.8 everywhere on the sphere (energy in = energy out), so any other number is a bug in sampling / throughput.
// Run: node bin/shot.mjs furnace out/furnace.png --reference 1024   (prints the linear radiance of the middle pixels)
// scene.userData.ptDiffuseOnly drops the specular lobe (a Fresnel 0.04 floor is part of the standard material and would add on top of the albedo).
import * as THREE from 'three';

export const SIZE = { width: 256, height: 256 };

export function build() {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(1, 1, 1);
  scene.userData.ptDiffuseOnly = true;
  const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 100);
  camera.position.set(0, 0, 6);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  scene.add(new THREE.Mesh(new THREE.SphereGeometry(1.2, 64, 32), new THREE.MeshStandardMaterial({ color: new THREE.Color(0.8, 0.8, 0.8), roughness: 1, metalness: 0 })));
  return { scene, camera };
}
