// The one owner of "which meshes and which surfaces the rays see", imported by raytracing.js (scene collection, instance table), emitters.js (emitter table)
// and the path tracer, so every ray effect and the shadow map apply the same rule.
import { isDrawOnly } from '../../engine/core/scene/drawOnly.js';
// three-free imports only: entries import this before register.js has mapped three (examples/single-three-check.mjs walks them)
import { isBatched } from '../../engine/core/stream/batchedMark.js';
import { RESERVED_LAYERS } from '../../engine/render/layers.js';
import { geometryStart, geometryEnd, geometryTriCount, isSeeThrough } from '../../engine/render/surfaceRanges.js';
export { geometryStart, geometryTriCount, isSeeThrough };
import { lit } from '../../engine/render/lit.js';

const BATCHED_BIT = (1 << RESERVED_LAYERS.batched) >>> 0;
const onBatchedLayerOnly = obj => {
  const m = obj.layers?.mask;
  return m !== undefined && (m & BATCHED_BIT) !== 0 && (m & ~BATCHED_BIT) === 0;
};

/** Instance mask bits (the TLAS instance mask; the shadow ray's mask is RAY_MASK_SHADOW, GI and reflection rays use 0xFF): every instance carries ALL,
 *  an instance whose mesh has castShadow carries SHADOW too. The mask is the ray-side twin of three's `mesh.castShadow`, which the shadow map respects. */
export const RAY_MASK_ALL = 1, RAY_MASK_SHADOW = 2;

export const XF_FROM = [0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14];   // three's column-major matrixWorld element behind each of the 12 row-major 3x4 numbers

// Automatic scatter guardrail thresholds: massive non-shadow-casting instanced meshes (e.g. grass seas, flower fields)
// would otherwise blow up BLAS/TLAS build time and ray traversal cost unless manually marked drawOnly().
export const AUTO_SCATTER_MIN_INSTANCES = 4096;
export const AUTO_SCATTER_MIN_TRIS = 250000;

// Like Three's render list, emit one draw per visible group for material arrays.
// The mesh supplies transforms, skeleton and instance data. A geometry's group
// at a given ordinal shares one BLAS across meshes regardless of slot visibility.
const draws = new WeakMap(), ranges = new WeakMap(), SOURCE = Symbol('raySource');
export const raySource = view => view[SOURCE] ?? view;

function groupDraw(mesh, index, material, start, count) {
  const g = mesh.geometry;
  let items = draws.get(mesh), slices = ranges.get(g);
  if (!items) draws.set(mesh, items = []);
  if (!slices) ranges.set(g, slices = []);
  const draw = items[index] ??= { [SOURCE]: mesh, geometry: null, material: null };
  const slice = slices[index] ??= { [SOURCE]: g, drawRange: { start, count } };
  slice.attributes = g.attributes;
  slice.morphAttributes = g.morphAttributes;
  slice.morphTargetsRelative = g.morphTargetsRelative;
  slice.index = g.index;
  slice.drawRange.start = start;
  slice.drawRange.count = count;
  draw.geometry = slice;
  draw.material = material;
  return draw;
}

// With no output list only the first matching slot is needed for admission.
function rayGroups(obj, out, purpose = 'rays', accept = null) {
  const g = obj.geometry, slots = obj.material;
  const start = geometryStart(g), end = geometryEnd(g);
  const base = out?.length;
  let first = null, whole = true, cursor = start, triangles = 0;
  for (let i = 0; i < g.groups.length; i++) {
    const group = g.groups[i], slot = slots[group.materialIndex];
    if (!slot?.visible || isSeeThrough(slot) || (purpose !== 'receiver' && isRayOptedOut(obj, slot))) continue;
    const from = Math.max(start, group.start), count = Math.min(end, group.start + group.count) - from;
    if (count < 3 || (accept && !accept(slot))) continue;
    if (purpose === 'count') { triangles += Math.floor(count / 3); continue; }
    if (!out) return slot;
    first ??= slot;
    // A single surface over the entire draw range can borrow the original geometry and BLAS.
    if (slot !== first || from !== cursor) whole = false;
    cursor = from + count - count % 3;
    out.push(groupDraw(obj, i, slot, from, count));
  }
  if (purpose === 'count') return triangles;
  if (first && whole && cursor === start + geometryTriCount(g) * 3) {
    out.length = base;
    out.push(obj);
  }
  return first;
}

export function rayMaterialOf(obj, accept = null) {
  const g = obj?.geometry, m = obj?.material;
  if (geometryEnd(g) - geometryStart(g) < 3) return null;
  if (Array.isArray(m)) return rayGroups(obj, null, 'rays', accept);
  return m?.visible && (!accept || accept(m)) ? m : null;
}

// Each draw uses its own material. A mesh can specialize its mode,
// but an explicit exclusion on either owner still wins.
export function rayModeOf(obj, mat = null) {
  const local = obj?.userData?.raytrace;
  // Diagnostics must distinguish explicitly excluded slots from missing geometry.
  const material = mat ?? rayMaterialOf(obj) ?? (Array.isArray(obj?.material) && obj.geometry ? rayGroups(obj, null, 'receiver') : null);
  const shared = material?.userData?.raytrace;
  if (local === false || shared === false) return false;
  // true on a mesh admits the geometry without changing the material's surface.
  return local === true ? shared ?? local : local ?? shared;
}

export const isRayOptedOut = (obj, mat = null) => rayModeOf(obj, mat) === false;

// A shared surface policy must never opt all its users into a high-cost BLAS.
// Only the mesh can override the tiny-prop and dense-scatter budgets.
export function wantsRayGeometry(obj) {
  const mode = obj?.userData?.raytrace;
  return mode === true || mode === 'alpha';
}

export function rayTriangleCount(obj) {
  return Array.isArray(obj.material) ? rayGroups(obj, null, 'count') : geometryTriCount(obj.geometry);
}

/** Automatic scatter guardrail for high-count non-shadow-casting InstancedMeshes. */
export function isAutoScatterExcluded(obj) {
  if (!obj?.isInstancedMesh || obj.castShadow) return false;
  if (wantsRayGeometry(obj)) return false;
  const n = obj.count | 0;
  if (n <= 0) return false;
  if (n >= AUTO_SCATTER_MIN_INSTANCES) return true;
  const tris = rayTriangleCount(obj);
  return n * tris >= AUTO_SCATTER_MIN_TRIS;
}

// Both the resident publisher and the standalone collectors enter here.
// Only surface-specific checks belong after group/range resolution.
export function rayObjectEligible(obj) {
  return !!obj.isMesh && !isDrawOnly(obj) && !isBatched(obj) && !onBatchedLayerOnly(obj) &&
    obj.geometry?.attributes?.position?.itemSize === 3 && !obj.isBatchedMesh &&
    !(obj.isInstancedMesh && (obj.morphTexture || isAutoScatterExcluded(obj)));
}

/** Whether rays see this object: a visible mesh with a 3-component position and a surface that is not see-through, not a batched or far-held original.
 *  The one place that decides it: the scene collection and anything that lists "the meshes rays see" ask here.
 *  Skinned and morphing meshes are in, traced in their posed shape (raytracing.js deform pass).
 *  shortcut: BatchedMesh (its merged local geometry would sit at the object matrix as phantom occluders) and an InstancedMesh with per-instance morph weights
 *  (morphTexture: every instance a different shape, the deform pass makes one) are left out, upgrade when a scene needs them as occluders (per-instance BLAS). */
export function collectRayDraws(obj, out) {
  if (!rayObjectEligible(obj)) return false;
  if (Array.isArray(obj.material)) return !!rayGroups(obj, out);
  const mat = rayMaterialOf(obj);
  if (!mat || isRayOptedOut(obj, mat) || isSeeThrough(mat)) return false;
  if (out) out.push(obj);
  return true;
}

export const isRayMesh = obj => collectRayDraws(obj, null);

/** The TLAS instance word: bit 0 = non-opaque (alpha-test candidates reach the any-hit test), bits 8-15 = the instance mask. */
export function instanceFlagsOf(mesh, alphaTest, mode = rayModeOf(mesh)) {
  const mask = mode === 'shadow'
    ? RAY_MASK_SHADOW
    : (RAY_MASK_ALL | (mesh.castShadow ? RAY_MASK_SHADOW : 0));
  return (alphaTest ? 1 : 0) | (mask << 8);
}

/** Parse a hex integer, `[r,g,b]` array, or `{ r, g, b }` / `{ x, y, z }` color into linear `[r, g, b]`. */
function parseRgb(v) {
  if (v == null) return null;
  if (typeof v === 'number' && Number.isFinite(v)) {
    // Convert sRGB hex integer to linear RGB matching THREE.Color.setHex()
    const s2l = c => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
    return [s2l(((v >> 16) & 255) / 255), s2l(((v >> 8) & 255) / 255), s2l((v & 255) / 255)];
  }
  if (Array.isArray(v) && v.length >= 3) {
    const r = Number(v[0]), g = Number(v[1]), b = Number(v[2]);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return [r, g, b];
  }
  if (typeof v === 'object') {
    if (typeof v.r === 'number' && typeof v.g === 'number' && typeof v.b === 'number') return [v.r, v.g, v.b];
    if (typeof v.x === 'number' && typeof v.y === 'number' && typeof v.z === 'number') return [v.x, v.y, v.z];
  }
  return null;
}

/**
 * Synchronize representative PBR / ray-hit shading parameters onto a material (especially TSL node materials).
 * Stores explicit ray-hit overrides on `mat.userData` and optionally mirrors them to standard Three.js fields so
 * reflections, GI, and probes match on-screen TSL shading without spamming `ray scene:` warnings.
 *
 * @param {any} mat
 * @param {{ albedo?: any, color?: any, roughness?: number, metalness?: number, emissive?: any, emissiveIntensity?: number, raytrace?: boolean | 'shadow' | 'opaque' | 'alpha' }} [opts]
 */
export function syncRayMaterial(mat, opts = {}) {
  if (!mat || typeof mat !== 'object') return mat;
  const ud = mat.userData || (mat.userData = {});
  const alb = parseRgb(opts.albedo ?? opts.color);
  if (alb) {
    ud.rayAlbedo = alb;
    if (mat.color?.setRGB) mat.color.setRGB(alb[0], alb[1], alb[2]);
  }
  const em = parseRgb(opts.emissive);
  if (em) {
    ud.rayEmissive = em;
    if (mat.emissive?.setRGB) mat.emissive.setRGB(em[0], em[1], em[2]);
  }
  if (typeof opts.emissiveIntensity === 'number' && Number.isFinite(opts.emissiveIntensity)) {
    ud.rayEmissiveIntensity = opts.emissiveIntensity;
    if ('emissiveIntensity' in mat) mat.emissiveIntensity = opts.emissiveIntensity;
  }
  if (typeof opts.roughness === 'number' && Number.isFinite(opts.roughness)) {
    ud.rayRoughness = opts.roughness;
    if ('roughness' in mat) mat.roughness = opts.roughness;
  }
  if (typeof opts.metalness === 'number' && Number.isFinite(opts.metalness)) {
    ud.rayMetalness = opts.metalness;
    if ('metalness' in mat) mat.metalness = opts.metalness;
  }
  if (opts.raytrace !== undefined) ud.raytrace = opts.raytrace;
  ud.rayVersion = (ud.rayVersion | 0) + 1;
  return mat;
}

function makeTslWalker(leafFn, opFn, methodFn, extraFn) {
  return function walk(root) {
    if (!root || typeof root !== 'object') return null;
    const seen = new Set();
    let steps = 0;
    const evalNode = (n, depth) => {
      if (!n || typeof n !== 'object' || depth > 8 || ++steps > 64 || seen.has(n)) return null;
      seen.add(n);
      try {
        if ('value' in n && n.value != null && !n.aNode && !n.node) {
          const hit = leafFn(n.value);
          if (hit !== null) return hit;
        }
        if (n.op && n.aNode && n.bNode) {
          return opFn(n.op, evalNode(n.aNode, depth + 1), evalNode(n.bNode, depth + 1));
        }
        if (typeof n.method === 'string') {
          return methodFn(n.method, evalNode(n.aNode, depth + 1), evalNode(n.bNode, depth + 1), evalNode(n.cNode, depth + 1));
        }
        if (n.node) return evalNode(n.node, depth + 1);
        if (n.outputNode) return evalNode(n.outputNode, depth + 1);
        return extraFn ? extraFn(n, depth, evalNode) : null;
      } finally {
        seen.delete(n);
      }
    };
    return evalNode(root, 0);
  };
}

const walkTslColor = makeTslWalker(
  v => (typeof v === 'number' && Number.isFinite(v) ? [v, v, v] : parseRgb(v)),
  (op, a, b) => {
    if (a && b) {
      if (op === '+') return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
      if (op === '-') return [Math.max(0, a[0] - b[0]), Math.max(0, a[1] - b[1]), Math.max(0, a[2] - b[2])];
      if (op === '*') return [a[0] * b[0], a[1] * b[1], a[2] * b[2]];
      if (op === '/') return [b[0] ? a[0] / b[0] : a[0], b[1] ? a[1] / b[1] : a[1], b[2] ? a[2] / b[2] : a[2]];
    }
    if (op === '+') return a || b;
    if (op === '*') return (a && !(a[0] === a[1] && a[1] === a[2])) ? a : (b || a);
    return op === '-' ? a : null;
  },
  (method, a, b, c) => {
    if (method === 'mix' && a && b) {
      const t = c ? Math.min(1, Math.max(0, c[0])) : 0.5;
      return a.map((av, i) => av + (b[i] - av) * t);
    }
    if (method === 'smoothstep' && a && b && c && a.every((v, i) => v < b[i])) return a.map((v, i) => {
      const t = Math.min(1, Math.max(0, (c[i] - v) / (b[i] - v)));
      return t * t * (3 - 2 * t);
    });
    if (method === 'saturate' && a) return a.map(v => Math.min(1, Math.max(0, v)));
    if (method === 'clamp' && a) {
      const lo = b ?? [0, 0, 0], hi = c ?? [1, 1, 1];
      return a.map((v, i) => Math.min(hi[i], Math.max(lo[i], v)));
    }
    if (method === 'max' && a && b) return a.map((v, i) => Math.max(v, b[i]));
    if (method === 'min' && a && b) return a.map((v, i) => Math.min(v, b[i]));
    return null;
  },
  (n, depth, evalNode) => {
    if (!Array.isArray(n.nodes) || n.nodes.length < 3) return null;
    const r = evalNode(n.nodes[0], depth + 1), g = evalNode(n.nodes[1], depth + 1), b = evalNode(n.nodes[2], depth + 1);
    return r && g && b ? [r[0], g[0], b[0]] : null;
  },
);

const walkTslScalar = makeTslWalker(
  v => {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'object') {
      if (typeof v.x === 'number' && Number.isFinite(v.x)) return v.x;
      if (typeof v.r === 'number' && Number.isFinite(v.r)) return v.r;
    }
    return null;
  },
  (op, a, b) => {
    if (a !== null && b !== null) {
      if (op === '+') return a + b;
      if (op === '-') return a - b;
      if (op === '*') return a * b;
      if (op === '/') return b !== 0 ? a / b : a;
    }
    if (op === '+' || op === '*') return a ?? b;
    return op === '-' ? a : null;
  },
  (method, a, b, c) => {
    if (method === 'mix' && a !== null && b !== null) {
      const t = c !== null ? Math.min(1, Math.max(0, c)) : 0.5;
      return a + (b - a) * t;
    }
    if (method === 'saturate' && a !== null) return Math.min(1, Math.max(0, a));
    if (method === 'clamp') {
      const lo = b ?? 0, hi = c ?? 1;
      return a !== null ? Math.min(hi, Math.max(lo, a)) : 0.5 * (lo + hi);
    }
    if (method === 'smoothstep' && a !== null && b !== null && c !== null && a < b) {
      const t = Math.min(1, Math.max(0, (c - a) / (b - a)));
      return t * t * (3 - 2 * t);
    }
    if (method === 'max' && a !== null && b !== null) return Math.max(a, b);
    if (method === 'min' && a !== null && b !== null) return Math.min(a, b);
    if (method === 'abs' && a !== null) return Math.abs(a);
    return null;
  },
);

/**
 * Bounded, cycle-safe static color evaluator for a TSL node graph (`colorNode` / `emissiveNode`).
 */
export function deriveTslColor(root) {
  const out = walkTslColor(root);
  if (!out || out.some(v => !Number.isFinite(v))) return null;
  return out.map(v => Math.max(0, v));
}

/**
 * Bounded, cycle-safe static scalar evaluator for a TSL scalar node (`roughnessNode`, `metalnessNode`, `emissiveIntensityNode`).
 */
export function deriveTslScalar(root) {
  const out = walkTslScalar(root);
  return typeof out === 'number' && Number.isFinite(out) ? out : null;
}

/** The radiance a material emits, emissive colour * emissiveIntensity, written as three floats at out[o]. Shared by the material table row (the value rays add on a hit)
 *  and anything that weighs emissive meshes, so both read one number. A material without an emissive colour writes 0.
 *  An unlit material (MeshBasicMaterial and the other types three draws without scene light, render/lit.js) shows its colour whatever lights it, so that colour is
 *  the radiance it sends: rays read it as emission, and it reflects nothing (unlitOf). Read as a lit surface instead, an HDR colour (a flame of 10 scene units) is an
 *  albedo above 1 that multiplies every bounce through it. */
export function emissiveOf(mat, out, o, derivedEi = null) {
  const ud = mat?.userData;
  if (ud?.rayEmissive) {
    const rgb = Array.isArray(ud.rayEmissive) ? ud.rayEmissive : parseRgb(ud.rayEmissive);
    const ei = ud.rayEmissiveIntensity ?? derivedEi ?? mat?.emissiveIntensity ?? 1;
    if (rgb) { out[o] = rgb[0] * ei; out[o + 1] = rgb[1] * ei; out[o + 2] = rgb[2] * ei; return; }
  }
  if (unlitOf(mat)) {
    const rgb = ud?.rayAlbedo ? parseRgb(ud.rayAlbedo) : null;
    if (rgb) { out[o] = rgb[0]; out[o + 1] = rgb[1]; out[o + 2] = rgb[2]; return; }
    const c = mat.color; out[o] = c ? c.r : 0; out[o + 1] = c ? c.g : 0; out[o + 2] = c ? c.b : 0; return;
  }
  const em = mat?.emissive, ei = ud?.rayEmissiveIntensity ?? derivedEi ?? mat?.emissiveIntensity ?? 1;
  out[o] = em ? em.r * ei : 0; out[o + 1] = em ? em.g * ei : 0; out[o + 2] = em ? em.b * ei : 0;
}

/** Whether rays read this material as unlit: it sends its own colour (emissiveOf) and reflects no light. The one test rays use, render/lit.js's answer. */
export const unlitOf = mat => !!mat && !lit(mat);
