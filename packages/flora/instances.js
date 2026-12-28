// Convert a multi-mesh procedural flora Group (e.g. createTree branches + leaves, createBush) into
// one THREE.InstancedMesh per child mesh in a single call, preserving local sub-transforms and raytrace flags.
import { generatedParts } from 'threedog/internal/generated-parts';
import * as THREE from 'three/webgpu';

const _mat = new THREE.Matrix4();
const _worldMat = new THREE.Matrix4();
const _pos = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _euler = new THREE.Euler();
const _scale = new THREE.Vector3();
const _color = new THREE.Color();

/**
 * Turn a multi-mesh flora template Group (e.g. `createTree(...)` or `createBush(...)`) and an array of
 * placement transforms into a single Group containing one `THREE.InstancedMesh` per template mesh.
 *
 * @param {THREE.Object3D} templateGroup
 * @param {Array<{
 *   x?: number, y?: number, z?: number,
 *   position?: [number, number, number] | THREE.Vector3,
 *   scale?: number | [number, number, number],
 *   scaleX?: number, scaleY?: number, scaleZ?: number,
 *   rotY?: number, rx?: number, ry?: number, rz?: number,
 *   matrix?: THREE.Matrix4,
 *   color?: THREE.ColorRepresentation
 * }>} transforms
 * @param {{
 *   name?: string,
 *   castShadow?: boolean,
 *   receiveShadow?: boolean,
 *   raytrace?: boolean | 'opaque' | 'alpha' | 'shadow',
 *   frustumCulled?: boolean
 * }} [opts]
 * @returns {THREE.Group}
 */
export function createFloraInstances(templateGroup, transforms, opts = {}) {
  if (!templateGroup || typeof templateGroup.traverse !== 'function') {
    throw new Error('createFloraInstances: templateGroup must be a THREE.Object3D');
  }
  if (!Array.isArray(transforms)) {
    throw new Error('createFloraInstances: transforms must be an array');
  }

  templateGroup.updateMatrixWorld(true);
  const invRoot = templateGroup.matrixWorld.clone().invert();
  const sources = [];
  templateGroup.traverse(obj => {
    if (obj.isMesh && obj.geometry && obj.material) {
      const localMat = invRoot.clone().multiply(obj.matrixWorld);
      sources.push({ mesh: obj, localMat });
    }
  });

  const group = new THREE.Group();
  group.name = opts.name ?? `${templateGroup.name || 'Flora'}Instances`;
  const count = transforms.length;
  const instances = [];

  for (const { mesh, localMat } of sources) {
    const inst = new THREE.InstancedMesh(mesh.geometry, mesh.material, count);
    inst.name = `${mesh.name || 'Part'}Instanced`;
    inst.castShadow = opts.castShadow ?? mesh.castShadow;
    inst.receiveShadow = opts.receiveShadow ?? mesh.receiveShadow;
    inst.frustumCulled = opts.frustumCulled ?? false;
    if (opts.raytrace !== undefined) inst.userData.raytrace = opts.raytrace;
    else if (mesh.userData?.raytrace !== undefined) inst.userData.raytrace = mesh.userData.raytrace;
    if (mesh.userData?.drawOnly !== undefined) inst.userData.drawOnly = mesh.userData.drawOnly;

    let hasColor = false;
    for (let i = 0; i < count; i++) {
      const t = transforms[i];
      if (t?.matrix?.isMatrix4) {
        _worldMat.copy(t.matrix);
      } else {
        if (Array.isArray(t?.position)) _pos.set(t.position[0] ?? 0, t.position[1] ?? 0, t.position[2] ?? 0);
        else if (t?.position?.isVector3) _pos.copy(t.position);
        else _pos.set(t?.x ?? 0, t?.y ?? 0, t?.z ?? 0);

        _euler.set(t?.rx ?? 0, t?.ry ?? t?.rotY ?? 0, t?.rz ?? 0, 'YXZ');
        _quat.setFromEuler(_euler);

        if (Array.isArray(t?.scale)) _scale.set(t.scale[0] ?? 1, t.scale[1] ?? 1, t.scale[2] ?? 1);
        else {
          const s = typeof t?.scale === 'number' ? t.scale : 1;
          _scale.set(t?.scaleX ?? s, t?.scaleY ?? s, t?.scaleZ ?? s);
        }
        _worldMat.compose(_pos, _quat, _scale);
      }
      _mat.multiplyMatrices(_worldMat, localMat);
      inst.setMatrixAt(i, _mat);

      if (t?.color !== undefined) {
        _color.set(t.color);
        inst.setColorAt(i, _color);
        hasColor = true;
      }
    }
    inst.instanceMatrix.needsUpdate = true;
    if (hasColor && inst.instanceColor) inst.instanceColor.needsUpdate = true;
    group.add(inst);
    instances.push(inst);
  }

  group.userData.instances = instances;
  return generatedParts(group, 'flora');
}
