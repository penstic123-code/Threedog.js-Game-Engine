// N7a raytracing scene: textured scene + metallic mirror floor tile and chrome sphere for RT shadows & reflections.
import * as THREE from 'three';
import { build as buildTextured, SIZE } from './textured.js';

export { SIZE };

export function build() {
  const { scene, camera } = buildTextured();

  // Metallic mirror tile sitting on the ground in front of the row of objects
  const mirror = new THREE.Mesh(
    new THREE.BoxGeometry(7.0, 0.06, 4.2),
    new THREE.MeshStandardMaterial({ color: 0xeaf0f6, metalness: 1.0, roughness: 0.05 })
  );
  mirror.position.set(0.2, 0.03, 1.5);
  mirror.receiveShadow = true;
  scene.add(mirror);

  // Polished chrome sphere reflecting surrounding meshes, checkerboard, and sky
  const chromeSphere = new THREE.Mesh(
    new THREE.SphereGeometry(1.05, 48, 24),
    new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1.0, roughness: 0.06 })
  );
  chromeSphere.position.set(-2.3, 1.08, 2.3);
  chromeSphere.castShadow = true;
  chromeSphere.receiveShadow = true;
  scene.add(chromeSphere);

  return { scene, camera };
}
