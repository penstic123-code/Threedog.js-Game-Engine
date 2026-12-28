import { localTree } from '../../render/localTree.js';
import { Box3, BufferAttribute } from 'three/webgpu';
import { mergeCommon, commonAttributes, cloneTransformedGeometry } from '../../render/mergeCommon.js';
import { cloneMaterial } from '../../render/patches.js';
import { coded, codedError } from '../../core/base/errorHints.js';
import { DEV, warnOnce } from '../../core/base/validate.js';

// Multi-material model (bark trunk + alpha-cut leaf cards) -> one geometry with a group per mesh + a material array, so a species stays
// one InstancedMesh: instance matrices, felling and LOD swaps work unchanged for every part.
// Only fill channels with known defaults. Nobody can infer a missing tangent frame or a game's custom attribute.
function completeChannels(geos, names) {
  for (const name of names) {
    const color = name === 'color';
    if (!color && !/^uv\d*$/.test(name)) continue;
    const sizes = geos.map(g => g.attributes[name]?.itemSize ?? 0);
    if (sizes.some(s => s && !(color ? s === 3 || s === 4 : s === 2))) continue;
    const size = sizes.includes(4) ? 4 : color ? 3 : 2;
    for (const g of geos) {
      const a = g.attributes[name];
      if (a?.itemSize === size) continue;
      const data = new Float32Array(g.attributes.position.count * size);
      if (color) data.fill(1);
      if (a) for (let i = 0; i < a.count; i++) {
        data[i * size] = a.getX(i); data[i * size + 1] = a.getY(i); data[i * size + 2] = a.getZ(i);
      }
      g.setAttribute(name, new BufferAttribute(data, size));
    }
  }
}
/** @internal */
export function fromModel(root, label) {
  const geos = [], mats = [], unsupported = new Set();
  localTree(root, (n, matrix) => {
    if (!n.isMesh) return;
    if (n.isSkinnedMesh) unsupported.add('skinning');
    if (Object.keys(n.geometry.morphAttributes).length) unsupported.add('morph targets');
    if (Array.isArray(n.material)) throw codedError('vegetation-option', `${label}: model mesh '${n.name}' has several materials; split it into one mesh per material`);
    // Dequantize before applying node transform (Meshopt KHR_mesh_quantization stores Int16 positions) and flip mirrored winding
    const geo = cloneTransformedGeometry(n.geometry, matrix, { flipMirrored: true });
    geos.push(geo);
    mats.push(cloneMaterial(n.material));   // the copy keeps what the game gave the material: its own lighting / nodes and its shader patches
  });
  if (!geos.length) throw codedError('vegetation-option', `${label}: model has no meshes`);
  const names = new Set(geos.flatMap(g => Object.keys(g.attributes)));
  completeChannels(geos, names);
  const kept = commonAttributes(geos);
  for (const name of names) if (!kept.includes(name)) unsupported.add(name);
  const geometry = mergeCommon(geos, true);
  if (unsupported.size) {
    geometry.userData.omitted = { source: label, channels: [...unsupported] };
    if (DEV) warnOnce(coded('vegetation-ignored', `${label}: static instancing omits ${[...unsupported].join(', ')}. Use matching vertex layouts or keep the original model`));
  }
  return { geometry, materials: mats };
}

/**
 * Height in metres of the top of a species' model (geometry or Object3D, in the model's own frame) above its origin, the foot every plant stands on.
 * Physics gives each trunk a cylinder this tall, so an unreadable model throws instead of falling back to a guess.
 * @internal
 */
export function modelHeight(src, label) {
  const box = new Box3(), part = new Box3();
  if (src?.isBufferGeometry) { src.computeBoundingBox(); box.copy(src.boundingBox); }
  else if (src?.isObject3D) {
    localTree(src, (n, matrix) => {
      if (!n.isMesh) return;
      n.geometry.computeBoundingBox();
      box.union(part.copy(n.geometry.boundingBox).applyMatrix4(matrix));
    });
  }
  if (box.isEmpty() || !(box.max.y > 0)) throw codedError('vegetation-option', `${label}: the model has no height above its origin (a collider needs one); give rule.colliderHeight in metres`);
  return box.max.y;
}
