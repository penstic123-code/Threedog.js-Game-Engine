// Fail-fast guard catching dual Three.js instances (bundled three/build/* mixed with native's three/src/*).
// In Node ESM, static sibling imports in an entry file resolve BEFORE `import 'threedog-native'` runs register().
import { Object3D } from 'three/src/core/Object3D.js';
import { Material } from 'three/src/materials/Material.js';
import Node from 'three/src/nodes/core/Node.js';

const NATIVE_PREFIX = '[threedog-native]';
const DUAL_THREE_FIX =
  'A second copy of Three.js (likely bundled three/build/three.tsl.js or three.webgpu.js) was loaded before threedog-native registered its three/src hook, splitting TSL stack globals. ' +
  'Fix: run via `npx threedog-native <entry.mjs>` or `node --import threedog-native/register <entry.mjs>`, ' +
  'or move `three` / `three/tsl` / `threedog` / `@threedog/*` imports to dynamic `await import(...)` after `import \'threedog-native\'`.';

function dualThreeError(detail) {
  const err = new Error(`${NATIVE_PREFIX} Dual Three.js instance detected (${detail}). ${DUAL_THREE_FIX}`);
  err.code = 'THREEDOG_NATIVE_DUAL_THREE';
  return err;
}

const _verified = new WeakSet();

/** Check one material and its TSL *Node slots against native's three/src prototypes (memoized per material). */
export function assertSingleThreeMaterial(mat) {
  if (!mat || typeof mat !== 'object' || _verified.has(mat)) return;
  if (mat.isMaterial && !(mat instanceof Material)) {
    throw dualThreeError(`material "${mat.name || mat.type || 'Material'}" comes from a separate Three.js copy`);
  }
  for (const k of Object.keys(mat)) {
    if (!k.endsWith('Node')) continue;
    const v = mat[k];
    if (v && typeof v === 'object' && v.isNode && !(v instanceof Node)) {
      throw dualThreeError(`material "${mat.name || mat.type || 'Material'}".${k} (${v.type || v.constructor?.name || 'Node'}) comes from a separate Three.js/TSL copy`);
    }
  }
  _verified.add(mat);
}

/** Check a TSL node against native's three/src Node base class. */
export function assertSingleThreeNode(node, label = 'node') {
  if (!node || typeof node !== 'object' || _verified.has(node)) return;
  if (node.isNode && !(node instanceof Node)) {
    throw dualThreeError(`${label} (${node.type || node.constructor?.name || 'Node'}) comes from a separate Three.js/TSL copy`);
  }
  _verified.add(node);
}

/** Check an object, its material(s), and scene-level nodes against native's three/src prototypes (O(1) amortized via WeakSet). */
export function assertSingleThreeObject(obj) {
  if (!obj || typeof obj !== 'object') return;
  if (!_verified.has(obj)) {
    if (obj.isObject3D && !(obj instanceof Object3D)) {
      throw dualThreeError(`object "${obj.name || obj.type || 'Object3D'}" comes from a separate Three.js copy`);
    }
    _verified.add(obj);
  }
  if (obj.isScene) {
    if (obj.backgroundNode) assertSingleThreeNode(obj.backgroundNode, 'scene.backgroundNode');
    if (obj.environmentNode) assertSingleThreeNode(obj.environmentNode, 'scene.environmentNode');
    if (obj.fogNode) assertSingleThreeNode(obj.fogNode, 'scene.fogNode');
    if (obj.overrideMaterial) assertSingleThreeMaterial(obj.overrideMaterial);
  }
  const mat = obj.material;
  if (Array.isArray(mat)) {
    for (let i = 0; i < mat.length; i++) assertSingleThreeMaterial(mat[i]);
  } else if (mat) {
    assertSingleThreeMaterial(mat);
  }
}

/** Traverse scene & camera once per unverified object/material before rendering on NativeRenderer. */
export function assertSingleThreeScene(scene, camera) {
  if (camera) assertSingleThreeObject(camera);
  if (!scene) return;
  if (typeof scene.traverse === 'function') {
    scene.traverse(o => assertSingleThreeObject(o));
  } else {
    assertSingleThreeObject(scene);
  }
}
