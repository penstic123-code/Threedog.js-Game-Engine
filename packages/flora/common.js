// Shared deterministic PRNG, 3D value noise, geometry utilities, vertex AO bridge, and safe resource disposal for @threedog/flora.
import * as THREE from 'three/webgpu';
import { bakeVertexAO } from 'threedog';

import { disposeParts, generatedParts } from 'threedog/internal/generated-parts';

/**
 * Normalize a numeric or string seed into a 32-bit unsigned integer.
 * @param {number | string | undefined} seed
 * @param {number} [fallback=1]
 * @returns {number}
 */
export function normalizeSeed(seed, fallback = 1) {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return (Math.floor(seed) >>> 0) || 1;
  }
  if (typeof seed === 'string' && seed.length > 0) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h || 1;
  }
  return (Math.floor(fallback) >>> 0) || 1;
}

/**
 * Deterministic Mulberry32 PRNG returning floats in [0, 1).
 * @param {number | string | undefined} seed
 * @returns {() => number}
 */
export function createRng(seed = 1) {
  let state = normalizeSeed(seed, 1);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic integer lattice hash in [0, 1]. */
function hash3(ix, iy, iz, seed) {
  let h = (Math.imul(ix | 0, 374761393) + Math.imul(iy | 0, 668265263) + Math.imul(iz | 0, 2147483647) + Math.imul(seed | 0, 1274126177)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) | 0;
  h = h ^ (h >>> 16);
  return (h >>> 0) / 4294967295;
}

function fade(t) {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

/**
 * Deterministic 3D smooth value noise in [-1, 1].
 * @param {number} x
 * @param {number} y
 * @param {number} z
 * @param {number} seed
 * @returns {number}
 */
export function noise3D(x, y, z, seed = 1) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const fx = fade(x - ix);
  const fy = fade(y - iy);
  const fz = fade(z - iz);

  const c000 = hash3(ix, iy, iz, seed);
  const c100 = hash3(ix + 1, iy, iz, seed);
  const c010 = hash3(ix, iy + 1, iz, seed);
  const c110 = hash3(ix + 1, iy + 1, iz, seed);
  const c001 = hash3(ix, iy, iz + 1, seed);
  const c101 = hash3(ix + 1, iy, iz + 1, seed);
  const c011 = hash3(ix, iy + 1, iz + 1, seed);
  const c111 = hash3(ix + 1, iy + 1, iz + 1, seed);

  const x00 = lerp(c000, c100, fx);
  const x10 = lerp(c010, c110, fx);
  const x01 = lerp(c001, c101, fx);
  const x11 = lerp(c011, c111, fx);
  const y0 = lerp(x00, x10, fy);
  const y1 = lerp(x01, x11, fy);
  return lerp(y0, y1, fz) * 2 - 1;
}

/**
 * Deterministic multi-octave 3D fractal Brownian motion in roughly [-1, 1].
 * @param {number} x
 * @param {number} y
 * @param {number} z
 * @param {number} seed
 * @param {number} [octaves=4]
 * @returns {number}
 */
export function fbm3D(x, y, z, seed = 1, octaves = 4) {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let o = 0; o < octaves; o++) {
    sum += amp * noise3D(x * freq, y * freq, z * freq, seed + o * 1013);
    norm += amp;
    amp *= 0.5;
    freq *= 2.03;
  }
  return norm > 0 ? sum / norm : 0;
}

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function finiteOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Resolve any Three.js ColorRepresentation to a fresh THREE.Color instance.
 * @param {THREE.ColorRepresentation | undefined} value
 * @param {number} fallbackHex
 * @returns {THREE.Color}
 */
export function resolveColor(value, fallbackHex) {
  return new THREE.Color(value !== undefined && value !== null ? value : fallbackHex);
}

export { mergeGeneratedParts as mergeFloraGeometries } from 'threedog/internal/generated-parts';

/**
 * Shift all mesh geometries under `root` vertically so the combined bounding box sits cleanly on y = 0.
 * Keeps every mesh transform at identity so vegetation.define() and modelHeight() read grounded geometry directly.
 * @param {THREE.Object3D} root
 * @returns {number} the vertical shift applied (0 if already grounded or empty)
 */
export function groundFloraObject(root) {
  const meshes = [];
  root.traverse(obj => {
    if (obj.isMesh && obj.geometry?.attributes?.position?.count > 0) {
      meshes.push(obj);
    }
  });
  if (meshes.length === 0) return 0;

  let minY = Infinity;
  for (const m of meshes) {
    const pos = m.geometry.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const y = pos.getY(i);
      if (y < minY) minY = y;
    }
  }
  if (!Number.isFinite(minY)) return 0;

  const shift = -minY;
  if (Math.abs(shift) > 1e-7) {
    for (const m of meshes) {
      const pos = m.geometry.attributes.position;
      for (let i = 0; i < pos.count; i++) {
        pos.setY(i, pos.getY(i) + shift);
      }
      pos.needsUpdate = true;
      m.geometry.computeBoundingBox();
      m.geometry.computeBoundingSphere();
    }
  } else {
    for (const m of meshes) {
      m.geometry.computeBoundingBox();
      m.geometry.computeBoundingSphere();
    }
  }
  return shift;
}

/**
 * Optionally bake vertex ambient occlusion using threedog's bakeVertexAO.
 * @param {THREE.BufferGeometry} geometry
 * @param {boolean | { samples?: number, radius?: number, strength?: number, bias?: number, occluders?: THREE.BufferGeometry[], seed?: number } | undefined} ao
 * @param {THREE.BufferGeometry[]} [extraOccluders]
 * @param {number} [defaultSeed=1]
 * @param {number} [defaultSamples=24]
 */
export function applyFloraAO(geometry, ao, extraOccluders = [], defaultSeed = 1, defaultSamples = 24) {
  if (!ao) return;
  const opts = typeof ao === 'object' && ao !== null ? ao : {};
  const occluders = Array.isArray(opts.occluders)
    ? [...extraOccluders, ...opts.occluders]
    : extraOccluders;
  bakeVertexAO(geometry, {
    samples: opts.samples ?? defaultSamples,
    radius: opts.radius,
    strength: opts.strength ?? 0.65,
    bias: opts.bias,
    occluders,
    seed: normalizeSeed(opts.seed, defaultSeed),
  });
}

export function disposeFlora(object3d) {
  disposeParts(object3d, 'flora');
}

/**
 * Attach standard flora metadata and a convenience `userData.disposeFlora` hook.
 * @param {THREE.Object3D} obj
 * @param {{ kind: string, seed: number, materials?: Record<string, THREE.Material>, extra?: Record<string, any> }} meta
 */
export function tagFlora(obj, { kind, seed, extra = {}, materials }) {
  obj.userData.floraKind = kind;
  obj.userData.floraSeed = seed;
  Object.assign(obj.userData, extra);
  generatedParts(obj, 'flora', materials);
  obj.userData.disposeFlora = () => disposeFlora(obj);
}
