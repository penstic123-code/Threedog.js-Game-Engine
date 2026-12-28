import { BufferGeometry } from 'three/webgpu';

// Keep authored normals. When absent, compute from the original topology without changing a borrowed asset.
/** @internal @param {import('three/webgpu').BufferGeometry} geometry */
export function surfaceNormals(geometry) {
  if (geometry.attributes.normal) return geometry.attributes.normal;
  const view = new BufferGeometry().setAttribute('position', geometry.attributes.position).setIndex(geometry.index);
  view.computeVertexNormals();
  return view.attributes.normal;
}
