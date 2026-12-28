// Shared option normalization, Canvas2D texture helpers, grounding, and idempotent disposal for @threedog/characters-ext.
import * as THREE from 'three/webgpu';

export const DEFAULT_FONT_FAMILY = 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
export const MAX_CANVAS_DIM = 2048;

/**
 * Normalize an optional options object so null or non-object inputs safely default to {}.
 * @param {any} opts
 * @returns {Record<string, any>}
 */
export function normalizeOpts(opts) {
  return opts && typeof opts === 'object' ? opts : {};
}

/**
 * Clamp a number to [min, max], returning fallback when value is non-finite.
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @param {number} [fallback=min]
 * @returns {number}
 */
export function clampFinite(value, min, max, fallback = min) {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.max(min, Math.min(max, n));
}

/**
 * Validate a positive finite integer and clamp it to [min, max].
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
 * Create a 2D canvas + context in browser/OffscreenCanvas environments; returns null in headless Node.
 * @param {number} width
 * @param {number} height
 * @returns {{ canvas: any, ctx: any } | null}
 */
export function create2DCanvas(width, height) {
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (ctx) return { canvas, ctx };
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (ctx) return { canvas, ctx };
  }
  return null;
}

/**
 * Wrap a 2D canvas in a crisp SRGB CanvasTexture (or a 2x2 DataTexture fallback in headless Node).
 * @param {any} canvas
 * @returns {THREE.Texture}
 */
export function makeCanvasTexture(canvas) {
  let tex;
  if (canvas) {
    tex = new THREE.CanvasTexture(canvas);
    tex.generateMipmaps = false;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
  } else {
    tex = new THREE.DataTexture(new Uint8Array(16).fill(255), 2, 2);
    tex.needsUpdate = true;
  }
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  return tex;
}

/**
 * Trace a rounded rectangle path on a 2D canvas context.
 * @param {any} ctx
 * @param {number} x
 * @param {number} y
 * @param {number} w
 * @param {number} h
 * @param {number} r
 */
export function drawRoundedRect(ctx, x, y, w, h, r) {
  const radius = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

/**
 * Shift an object (or a child shiftTarget) vertically so its world bounding box bottom rests at y = 0.
 * @param {THREE.Object3D} root
 * @param {THREE.Object3D} [shiftTarget=root]
 * @returns {number} Applied y offset.
 */
export function groundObjectAtZero(root, shiftTarget = root) {
  if (!root || !shiftTarget) return 0;
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  if (box.isEmpty() || !Number.isFinite(box.min.y)) return 0;
  const dy = -box.min.y;
  if (Math.abs(dy) > 1e-7) {
    shiftTarget.position.y += dy;
    root.updateMatrixWorld(true);
  }
  return dy;
}

const TEXTURE_SLOTS = [
  'map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap',
  'emissiveMap', 'alphaMap', 'bumpMap', 'displacementMap', 'lightMap',
  'shadeMultiplyTexture', 'shadingShiftTexture', 'rimMultiplyTexture',
  'matcapTexture', 'outlineWidthMultiplyTexture', 'uvAnimationMaskTexture',
];

/**
 * Dispose a material and its non-shared textures safely and idempotently.
 * @param {any} mat
 * @param {Set<any>} [seen]
 */
export function disposeMaterial(mat, seen = new Set()) {
  if (!mat || seen.has(mat)) return;
  if (Array.isArray(mat)) {
    for (const item of mat) disposeMaterial(item, seen);
    return;
  }
  seen.add(mat);
  if (mat.userData?.charExtShared) return;
  const release = tex => {
    if (!tex?.isTexture || seen.has(tex) || tex.userData?.charExtShared) return;
    seen.add(tex);
    tex.dispose();
  };
  for (const slot of TEXTURE_SLOTS) release(mat[slot]);   // includes MToon getters
  for (const value of Object.values(mat)) if (value?.isTexture) release(value);   // glTF extensions, including physical maps
  for (const u of Object.values(mat.uniforms ?? {})) {
    if (Array.isArray(u?.value)) u.value.forEach(release);
    else release(u?.value);
  }
  if (typeof mat.dispose === 'function') mat.dispose();
}

/**
 * Idempotently detach and dispose geometries, materials, and owned textures under an Object3D or handle.
 * @param {any} target
 * @param {{ keepMaterials?: Set<any>, keepGeometries?: Set<any> }} [opts]
 */
export function disposeObject3D(target, opts = {}) {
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
    const skeleton = node.skeleton;
    if (skeleton && !seen.has(skeleton) && !skeleton.userData?.charExtShared) {
      seen.add(skeleton);
      const bone = skeleton.boneTexture;
      if (bone && !seen.has(bone) && !bone.userData?.charExtShared) {
        seen.add(bone);
        skeleton.dispose();
      }
    }
    if (node.geometry && !seen.has(node.geometry) && !node.geometry.userData?.charExtShared && !keepGeos?.has(node.geometry)) {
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
