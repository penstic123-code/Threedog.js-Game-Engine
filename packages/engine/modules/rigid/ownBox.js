// Shared mesh bounding-box measurement in the mesh's own local axes (at world scale), used by RigidBodies.js and Vehicles.js without a cycle.
import * as THREE from 'three/webgpu';

const _p = new THREE.Vector3(), _q = new THREE.Quaternion(), _s = new THREE.Vector3();
const _inv = new THREE.Matrix4(), _rel = new THREE.Matrix4(), _box = new THREE.Box3(), _part = new THREE.Box3();

/**
 * The size a body gets from its model, as a Box3: measured in the mesh's own axes, since the body takes its rotation, and at its world scale, parents included.
 * skip(o): parts left out (e.g. a vehicle's wheels). The mesh is not moved: a parent's transform is in matrixWorld and in its inverse alike, so it cancels.
 */
export function ownBox(mesh, skip) {
  mesh.updateWorldMatrix(true, true);
  mesh.matrixWorld.decompose(_p, _q, _s);
  _inv.copy(mesh.matrixWorld).invert(); _box.makeEmpty();
  mesh.traverse(o => {
    const g = o.geometry; if (!g || skip?.(o)) return;
    if (!g.boundingBox) g.computeBoundingBox();
    _box.union(_part.copy(g.boundingBox).applyMatrix4(_rel.multiplyMatrices(_inv, o.matrixWorld)));
  });
  const box = _box.clone(), k = _s.set(Math.abs(_s.x), Math.abs(_s.y), Math.abs(_s.z));   // a mirrored model (scale -1) has the size of its picture, not min above max
  box.min.multiply(k); box.max.multiply(k);
  return box;
}
