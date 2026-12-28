// Three face normals are local. Use inverse-transpose including the instance
// transform to orient both picking results and marks on stretched surfaces.
import * as THREE from 'three/webgpu';

const _inst = new THREE.Matrix4(), normalMatrix = new THREE.Matrix3();
export function faceNormal(hit, out = new THREE.Vector3()) {
  const o = hit.object;
  if (!o?.matrixWorld || !hit.face) return null;
  let matrix = o.matrixWorld;
  const i = o.isInstancedMesh ? hit.instanceId : o.isBatchedMesh ? hit.batchId : undefined;
  if (i !== undefined) { o.getMatrixAt(i, _inst); matrix = _inst.premultiply(matrix); }
  return out.copy(hit.face.normal).applyNormalMatrix(normalMatrix.getNormalMatrix(matrix));
}
