// A mesh of plain typed arrays (a gen output's `shell`, or one entry of a stand-in's `meshes`) as a three.js geometry: the one place that knows how the output names its attributes.
import * as THREE from 'three/webgpu';

/**
 * @param {{ position: Float32Array, normal?: Float32Array, color?: Float32Array, uv?: Float32Array, index?: Uint32Array | Uint16Array }} s
 * @returns {THREE.BufferGeometry}
 */
export function geometryOf(s) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(s.position, 3));
  if (s.normal) g.setAttribute('normal', new THREE.BufferAttribute(s.normal, 3));
  if (s.color) g.setAttribute('color', new THREE.BufferAttribute(s.color, 3));
  if (s.uv) g.setAttribute('uv', new THREE.BufferAttribute(s.uv, 2));
  if (s.index) g.setIndex(new THREE.BufferAttribute(s.index, 1));
  if (!s.normal && s.index) g.computeVertexNormals();
  return g;
}
