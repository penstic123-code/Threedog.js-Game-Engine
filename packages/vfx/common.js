// Shared deterministic PRNG, validation, geometry preparation, and idempotent disposal helpers for @threedog/vfx.
import * as THREE from 'three/webgpu';

/**
 * Deterministic Mulberry32 PRNG returning values in [0, 1).
 * @param {number} [seed=1]
 * @returns {() => number}
 */
export function createRng(seed = 1) {
  let a = (Number.isFinite(seed) ? Math.floor(seed) : 1) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Sample a deterministic float in [min, max).
 * @param {() => number} rng
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
export function randRange(rng, min, max) {
  return min + rng() * (max - min);
}

/**
 * Validate a positive finite number and clamp it to [min, max].
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @param {string} label
 * @returns {number}
 */
export function validateAndClampInt(value, min, max, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    throw new RangeError(`${label} must be a positive finite number, got ${value}`);
  }
  return Math.max(min, Math.min(max, Math.round(value)));
}

/**
 * Convert a Vector3, [x, y, z] tuple, or { x, y, z } object into a [x, y, z] tuple.
 * @param {any} input
 * @param {[number, number, number]} [fallback=[0, 0, 0]]
 * @returns {[number, number, number]}
 */
export function toVec3Tuple(input, fallback = [0, 0, 0]) {
  if (input == null) return [fallback[0], fallback[1], fallback[2]];
  if (Array.isArray(input) && input.length >= 3) {
    const x = Number(input[0]);
    const y = Number(input[1]);
    const z = Number(input[2]);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) return [x, y, z];
  }
  if (typeof input === 'object' && Number.isFinite(input.x) && Number.isFinite(input.y) && Number.isFinite(input.z)) {
    return [input.x, input.y, input.z];
  }
  return [fallback[0], fallback[1], fallback[2]];
}

/**
 * Normalize an optional options parameter so null or non-object inputs safely default to {}.
 * @param {any} opts
 * @returns {Record<string, any>}
 */
export function normalizeOpts(opts) {
  return opts && typeof opts === 'object' ? opts : {};
}

/**
 * Create a WebGPU/WebGL2 compatible MeshStandardMaterial with sensible defaults.
 * @param {object} [opts]
 * @returns {THREE.MeshStandardMaterial}
 */
export function makeStandardMaterial(opts = {}) {
  const o = normalizeOpts(opts);
  return new THREE.MeshStandardMaterial({
    color: o.color ?? 0xb8b2a6,
    roughness: o.roughness ?? 0.65,
    metalness: o.metalness ?? 0.08,
    side: o.side ?? THREE.FrontSide,
    ...(o.flatShading !== undefined ? { flatShading: o.flatShading } : {}),
  });
}

/**
 * Clone a BufferGeometry and ensure compatible position, normal, and uv attributes exist.
 * Strips incompatible extra attributes so CSG / fracture operations never mismatch.
 * @param {THREE.BufferGeometry} sourceGeo
 * @returns {THREE.BufferGeometry}
 */
export function prepareCsgGeometry(sourceGeo, keepGroups = false) {
  if (!sourceGeo?.isBufferGeometry || !sourceGeo.attributes?.position || sourceGeo.attributes.position.count === 0) {
    throw new TypeError('Expected a non-empty THREE.BufferGeometry with a position attribute');
  }
  const cloned = sourceGeo.clone();
  const pos = cloned.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    if (!Number.isFinite(pos.getX(i)) || !Number.isFinite(pos.getY(i)) || !Number.isFinite(pos.getZ(i))) {
      cloned.dispose();
      throw new RangeError('Input BufferGeometry contains non-finite vertex positions');
    }
  }

  for (const key of Object.keys(cloned.attributes)) {
    if (key !== 'position' && key !== 'normal' && key !== 'uv') {
      cloned.deleteAttribute(key);
    }
  }

  if (!cloned.attributes.normal) {
    cloned.computeVertexNormals();
  }

  if (!cloned.attributes.uv) {
    const count = pos.count;
    const uvArr = new Float32Array(count * 2);
    const nrm = cloned.attributes.normal;
    for (let i = 0; i < count; i++) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      const z = pos.getZ(i);
      const ax = nrm ? Math.abs(nrm.getX(i)) : 0;
      const ay = nrm ? Math.abs(nrm.getY(i)) : 1;
      const az = nrm ? Math.abs(nrm.getZ(i)) : 0;
      if (ay >= ax && ay >= az) {
        uvArr[i * 2] = x;
        uvArr[i * 2 + 1] = z;
      } else if (ax >= ay && ax >= az) {
        uvArr[i * 2] = z;
        uvArr[i * 2 + 1] = y;
      } else {
        uvArr[i * 2] = x;
        uvArr[i * 2 + 1] = y;
      }
    }
    cloned.setAttribute('uv', new THREE.BufferAttribute(uvArr, 2));
  }

  if (!keepGroups) cloned.clearGroups();
  return cloned;
}

const TEXTURE_SLOTS = [
  'map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap',
  'emissiveMap', 'alphaMap', 'bumpMap', 'displacementMap', 'lightMap',
];

/**
 * Dispose a material and its non-shared textures safely and idempotently.
 * @param {any} mat
 * @param {Set<any>} [disposed]
 */
export function disposeMaterial(mat, disposed = new Set()) {
  if (!mat || disposed.has(mat)) return;
  if (Array.isArray(mat)) {
    for (const item of mat) disposeMaterial(item, disposed);
    return;
  }
  disposed.add(mat);
  if (mat.userData?.vfxShared) return;
  for (const slot of TEXTURE_SLOTS) {
    const tex = mat[slot];
    if (tex && !disposed.has(tex) && !tex.userData?.vfxShared && typeof tex.dispose === 'function') {
      disposed.add(tex);
      tex.dispose();
    }
  }
  if (typeof mat.dispose === 'function') mat.dispose();
}

/**
 * Idempotently remove and dispose geometries, materials, and owned textures of an Object3D subtree or VFX handle.
 * @param {any} target
 * @param {{ keepMaterials?: Set<any>, keepGeometries?: Set<any> }} [opts]
 */
export function disposeVfx(target, opts = {}) {
  const o = normalizeOpts(opts);
  if (!target) return;
  if (typeof target.dispose === 'function' && !target.isObject3D && !target.isBufferGeometry && !target.isMaterial) {
    target.dispose();
    return;
  }
  if (target.isBufferGeometry) {
    target.dispose();
    return;
  }
  if (target.isMaterial) {
    disposeMaterial(target);
    return;
  }
  if (!target.isObject3D) return;

  const keepMats = o.keepMaterials;
  const keepGeos = o.keepGeometries;
  const seen = new Set();

  target.removeFromParent();
  target.traverse(node => {
    if (node.geometry && !seen.has(node.geometry) && !keepGeos?.has(node.geometry)) {
      seen.add(node.geometry);
      node.geometry.dispose();
    }
    if (node.material) {
      const mats = Array.isArray(node.material) ? node.material : [node.material];
      for (const m of mats) {
        if (m && !keepMats?.has(m)) disposeMaterial(m, seen);
      }
    }
  });
}
