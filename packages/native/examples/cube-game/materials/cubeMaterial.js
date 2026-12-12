// Cube-game TSL node material module (createMaterial(engine) convention for shader hot reload).
import * as THREE from 'three';
import { color, texture } from 'three/tsl';

export function createMaterial(engine) {
  const mat = new THREE.MeshStandardNodeMaterial({ roughness: 0.45, metalness: 0.1 });
  mat.colorNode = texture(engine.cubeTexture).mul(color(0xffffff));
  return mat;
}
