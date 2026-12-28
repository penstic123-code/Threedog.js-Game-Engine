import { Matrix4 } from 'three/webgpu';

/** Traverse a model in its own coordinate system without inverting the root or writing world caches.
 * @internal
 * @param {import('three/webgpu').Object3D} root
 * @param {(part: any, matrix: Matrix4) => void} visit
 */
export function localTree(root, visit) {
  function walk(part, matrix) {
    visit(part, matrix);
    for (const child of part.children) {
      const local = child.matrixAutoUpdate ? new Matrix4().compose(child.position, child.quaternion, child.scale) : child.matrix;
      walk(child, new Matrix4().multiplyMatrices(matrix, local));
    }
  }
  walk(root, new Matrix4());
}
