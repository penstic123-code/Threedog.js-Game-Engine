// Shared deterministic PRNG, numeric validation, geometry merging, vertex AO bridge,
// collider box construction, and idempotent resource disposal for @threedog/arch.
import * as THREE from 'three/webgpu';
import { bakeVertexAO } from 'threedog';

import { disposeParts, generatedParts } from 'threedog/internal/generated-parts';
export { generatedParts };

/**
 * Convert a numeric or string seed into a non-zero 32-bit unsigned integer.
 * @param {number | string | null | undefined} input
 * @param {number} [defaultSeed=1]
 * @returns {number}
 */
export function archSeed(input, defaultSeed = 1) {
  if (typeof input === 'number' && Number.isFinite(input)) {
    const n = Math.trunc(input) >>> 0;
    return n === 0 ? 1 : n;
  }
  if (typeof input === 'string' && input.length > 0) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < input.length; i++) {
      hash = Math.imul(hash ^ input.charCodeAt(i), 0x01000193) >>> 0;
    }
    return hash === 0 ? 1 : hash;
  }
  const fb = Math.trunc(defaultSeed) >>> 0;
  return fb === 0 ? 1 : fb;
}

/**
 * Create a deterministic Mulberry32 PRNG returning floats in [0, 1).
 * @param {number | string | null | undefined} seed
 * @returns {() => number}
 */
export function createArchRng(seed = 1) {
  let s = archSeed(seed, 1);
  return function nextFloat() {
    s = (s + 0x6d2b79f5) >>> 0;
    let z = Math.imul(s ^ (s >>> 15), s | 1);
    z ^= z + Math.imul(z ^ (z >>> 7), z | 61);
    return ((z ^ (z >>> 14)) >>> 0) / 4294967296;
  };
}

/** Clamp a finite number to [lo, hi], substituting fallback for NaN/non-finite inputs. */
export function boundNum(raw, fallback, lo, hi) {
  const n = raw === null || raw === undefined || raw === '' ? fallback : Number(raw);
  const v = Number.isFinite(n) ? n : fallback;
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

/** Clamp an integer option to [lo, hi], substituting fallback for invalid inputs. */
export function boundInt(raw, fallback, lo, hi) {
  return Math.round(boundNum(raw, fallback, lo, hi));
}

/** Convert any Three.js ColorRepresentation to a fresh THREE.Color. */
export function archColor(input, fallbackHex) {
  if (input === undefined || input === null) return new THREE.Color(fallbackHex);
  return new THREE.Color(input);
}

/** Create a WebGPU-safe MeshStandardMaterial for architectural geometry. */
export function createArchMaterial(color, { roughness = 0.82, metalness = 0.04, vertexColors = false, side = THREE.FrontSide } = {}) {
  return new THREE.MeshStandardMaterial({
    color,
    roughness,
    metalness,
    vertexColors,
    side,
  });
}

/** Create a translated BoxGeometry centered at (cx, cy, cz). */
export function makeBoxGeo(sx, sy, sz, cx, cy, cz) {
  const g = new THREE.BoxGeometry(sx, sy, sz);
  g.translate(cx, cy, cz);
  return g;
}

export { mergeGeneratedParts as mergeAndConsumeGeometries } from 'threedog/internal/generated-parts';

/**
 * Optionally bake vertex ambient occlusion using threedog's bakeVertexAO.
 * @param {THREE.BufferGeometry} geo
 * @param {boolean | { samples?: number, radius?: number, strength?: number, bias?: number, occluders?: THREE.BufferGeometry[], seed?: number } | undefined} ao
 * @param {THREE.BufferGeometry[]} [extraOccluders]
 * @param {number} [seed=1]
 */
export function maybeBakeArchAO(geo, ao, extraOccluders = [], seed = 1) {
  if (!ao || !geo.attributes.position.count) return false;
  const cfg = typeof ao === 'object' && ao !== null ? ao : {};
  const occluders = Array.isArray(cfg.occluders)
    ? [...extraOccluders, ...cfg.occluders]
    : extraOccluders;
  bakeVertexAO(geo, {
    samples: boundInt(cfg.samples, 16, 4, 64),
    radius: cfg.radius,
    strength: boundNum(cfg.strength, 0.55, 0, 1),
    bias: cfg.bias,
    occluders: occluders.filter(g => g.attributes.position.count),
    seed: archSeed(cfg.seed, seed),
  });
  return true;
}

/**
 * Build a normalized axis-aligned collider box descriptor.
 * @param {number} minX
 * @param {number} minY
 * @param {number} minZ
 * @param {number} maxX
 * @param {number} maxY
 * @param {number} maxZ
 * @param {'wall' | 'floor' | 'roof'} kind
 * @param {number} [floor]
 */
export function makeCollider(minX, minY, minZ, maxX, maxY, maxZ, kind, floor) {
  const x0 = Math.min(minX, maxX);
  const x1 = Math.max(minX, maxX);
  const y0 = Math.min(minY, maxY);
  const y1 = Math.max(minY, maxY);
  const z0 = Math.min(minZ, maxZ);
  const z1 = Math.max(minZ, maxZ);
  const box = {
    min: [x0, y0, z0],
    max: [x1, y1, z1],
    center: [(x0 + x1) * 0.5, (y0 + y1) * 0.5, (z0 + z1) * 0.5],
    size: [x1 - x0, y1 - y0, z1 - z0],
    kind,
  };
  if (floor !== undefined) box.floor = floor;
  return box;
}

// The visible boards have a seam. Their walkable surfaces span the whole run,
// with identical boundaries between neighbors even on a reversed flight.
export function stairTreads(x, y, z, width, height, run, floor, minimum, thickness) {
  const count = Math.max(minimum, Math.ceil(height / 0.4));
  const rise = height / count, edge = i => z + run * i / count;
  return Array.from({ length: count }, (_, i) => {
    const cy = y + (i + 0.5) * rise, half = rise * thickness / 2;
    return makeCollider(x - width / 2, cy - half, edge(i), x + width / 2, cy + half, edge(i + 1), 'floor', floor);
  });
}

export function treadGeometry({ size, center }, inset = 0) {
  return makeBoxGeo(size[0] - inset, size[1], size[2] * 0.96, center[0], center[1], center[2]);
}

/**
 * Subtract an axis-aligned hole [hx0, hx1] x [hz0, hz1] from rect [x0, x1] x [z0, z1],
 * returning up to 4 non-overlapping axis-aligned sub-rectangles.
 */
export function subtractRectHole(x0, x1, z0, z1, hx0, hx1, hz0, hz1) {
  const cx0 = Math.max(x0, hx0);
  const cx1 = Math.min(x1, hx1);
  const cz0 = Math.max(z0, hz0);
  const cz1 = Math.min(z1, hz1);
  if (cx1 <= cx0 + 1e-4 || cz1 <= cz0 + 1e-4) return [[x0, x1, z0, z1]];
  const out = [];
  if (cz0 > z0 + 1e-4) out.push([x0, x1, z0, cz0]);
  if (cz1 < z1 - 1e-4) out.push([x0, x1, cz1, z1]);
  if (cx0 > x0 + 1e-4) out.push([x0, cx0, cz0, cz1]);
  if (cx1 < x1 - 1e-4) out.push([cx1, x1, cz0, cz1]);
  return out;
}

/**
 * Shift direct children of `group` vertically so its world bounding box bottom rests at `targetY`.
 * @param {THREE.Object3D} group
 * @param {number} [targetY=0]
 * @returns {number}
 */
export function groundGroupAtY(group, targetY = 0) {
  group.updateMatrixWorld(true);
  const bounds = new THREE.Box3().setFromObject(group);
  if (bounds.isEmpty() || !Number.isFinite(bounds.min.y)) return 0;
  const dy = targetY - bounds.min.y;
  if (Math.abs(dy) > 1e-6) {
    for (const child of group.children) {
      child.position.y += dy;
    }
    group.updateMatrixWorld(true);
  }
  return dy;
}

export function disposeArch(object3d) {
  disposeParts(object3d, 'arch');
}
