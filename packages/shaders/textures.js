// Normalized integration of `tsl-textures` procedural TSL shaders with zero global side effects.
// All texture nodes compile natively on both WebGPU (WGSL) and WebGL2 (GLSL) via Three.js TSL.
import * as rawTslTextures from 'tsl-textures';
import {
  Color,
  MeshBasicNodeMaterial,
  MeshStandardNodeMaterial,
  Vector2,
  Vector3,
  Vector4,
} from 'three/webgpu';
import {
  abs,
  cross,
  dFdx,
  dFdy,
  dot,
  faceDirection,
  float,
  luminance,
  mix,
  normalView,
  normalize,
  positionView,
  sign,
} from 'three/tsl';

/** Mikkelsen screen-space derivative bump for procedural scalar heights (replaces texture-only bumpMap()). */
function proceduralBumpNormal(heightNode, strength) {
  const sx = dFdx(positionView), sy = dFdy(positionView);
  const r1 = cross(sy, normalView), r2 = cross(normalView, sx);
  const det = dot(sx, r1).mul(faceDirection);
  return normalize(
    abs(det).mul(normalView).sub(
      float(strength).mul(sign(det)).mul(dFdx(heightNode).mul(r1).add(dFdy(heightNode).mul(r2))),
    ),
  );
}

const EXCLUDED_EXPORTS = new Set(['showFallbackWarning', 'hideFallbackWarning']);
const MATERIAL_KEYS = new Set([
  'params',
  'type',
  'unlit',
  'material',
  'baseColor',
  'roughness',
  'metalness',
  'side',
  'transparent',
  'depthWrite',
  'wireframe',
  'useNormal',
  'useRoughness',
  'useOpacity',
  'pbr',
  'bumpScale',
  'roughnessRange',
]);

/** Build normalized frozen catalogs for procedural textures and low-level helpers. */
const textureEntries = {};
const helperEntries = {};
const textureKinds = new Map();

for (const [key, value] of Object.entries(rawTslTextures)) {
  if (EXCLUDED_EXPORTS.has(key) || typeof value !== 'function') continue;
  if (value.defaults && typeof value.defaults === 'object') {
    textureEntries[key] = value;
    if (value.defaults.$positionNode) textureKinds.set(key, 'position');
    else if (value.defaults.$normalNode) textureKinds.set(key, 'normal');
    else textureKinds.set(key, 'color');
  } else {
    helperEntries[key] = value;
  }
}

/**
 * Frozen namespace of all procedural TSL texture functions from `tsl-textures`.
 * Never invokes DOM fallback banners or mutates global state.
 */
export const tslTextures = Object.freeze(textureEntries);

/**
 * Frozen namespace of pure TSL utility functions exported by `tsl-textures`
 * (excluding browser DOM warning helpers).
 */
export const tslTextureHelpers = Object.freeze(helperEntries);

/**
 * List available procedural texture names in sorted order.
 * @param {'all' | 'color' | 'normal' | 'position'} [kind='all']
 * @returns {string[]}
 */
export function listProceduralTextures(kind = 'all') {
  const names = Object.keys(tslTextures).sort();
  if (kind === 'all') return names;
  if (kind !== 'color' && kind !== 'normal' && kind !== 'position') {
    throw new Error(`[shaders] listProceduralTextures(kind): expected 'all' | 'color' | 'normal' | 'position', got ${JSON.stringify(kind)}`);
  }
  return names.filter(name => textureKinds.get(name) === kind);
}

/**
 * Normalize user-supplied parameters against a texture's defaults without mutating `defaults`.
 * Converts color hex/CSS strings to `THREE.Color` and numeric arrays to `Vector2/3/4` when needed.
 */
function normalizeParams(defaults, rawParams) {
  if (!rawParams || typeof rawParams !== 'object') return {};
  const out = {};
  for (const [key, val] of Object.entries(rawParams)) {
    if (val === undefined) continue;
    const def = defaults?.[key];
    if (val?.isNode) {
      out[key] = val;
    } else if (def?.isColor) {
      if (val?.isColor) out[key] = val;
      else if (Array.isArray(val) && val.length >= 3) out[key] = new Color(val[0], val[1], val[2]);
      else out[key] = new Color(val);
    } else if (def?.isVector2 && Array.isArray(val) && val.length === 2) {
      out[key] = new Vector2(val[0], val[1]);
    } else if (def?.isVector3 && Array.isArray(val) && val.length === 3) {
      out[key] = new Vector3(val[0], val[1], val[2]);
    } else if (def?.isVector4 && Array.isArray(val) && val.length === 4) {
      out[key] = new Vector4(val[0], val[1], val[2], val[3]);
    } else {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Resolve a texture function from a direct function reference or registered texture name.
 */
function resolveTextureFn(textureFn) {
  if (typeof textureFn === 'function') return textureFn;
  if (typeof textureFn === 'string' && Object.hasOwn(tslTextures, textureFn)) {
    return tslTextures[textureFn];
  }
  throw new Error(
    `[shaders] createProceduralMaterial(textureFn): expected a tsl-textures function or known texture name, got ${typeof textureFn === 'string' ? JSON.stringify(textureFn) : typeof textureFn}`,
  );
}

/**
 * Build a `MeshStandardNodeMaterial` or `MeshBasicNodeMaterial` driven by a `tsl-textures` node.
 * Accepts either a texture function (`tslTextures.marble`) or texture name (`'marble'`).
 * Texture parameters may be supplied in `opts.params` or directly on `opts` when matching `textureFn.defaults`.
 *
 * @param {Function | string} textureFn
 * @param {Record<string, any>} [opts]
 * @returns {MeshStandardNodeMaterial | MeshBasicNodeMaterial}
 */
export function createProceduralMaterial(textureFn, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const fn = resolveTextureFn(textureFn);
  const defaults = fn.defaults ?? {};
  const mergedParams = {};
  for (const [k, v] of Object.entries(safeOpts)) {
    if (MATERIAL_KEYS.has(k)) continue;
    if (Object.hasOwn(defaults, k)) mergedParams[k] = v;
  }
  if (safeOpts.params && typeof safeOpts.params === 'object') {
    Object.assign(mergedParams, safeOpts.params);
  }
  const params = normalizeParams(defaults, mergedParams);

  const isBasic = safeOpts.unlit === true || safeOpts.type === 'basic';
  const matProps = { ...(safeOpts.material ?? {}) };
  if (safeOpts.side !== undefined) matProps.side = safeOpts.side;
  if (safeOpts.transparent !== undefined) matProps.transparent = safeOpts.transparent;
  if (safeOpts.depthWrite !== undefined) matProps.depthWrite = safeOpts.depthWrite;
  if (safeOpts.wireframe !== undefined) matProps.wireframe = safeOpts.wireframe;
  if (safeOpts.baseColor !== undefined) matProps.color = safeOpts.baseColor;
  if (!isBasic) {
    if (safeOpts.roughness !== undefined) matProps.roughness = safeOpts.roughness;
    if (safeOpts.metalness !== undefined) matProps.metalness = safeOpts.metalness;
  }

  const mat = isBasic ? new MeshBasicNodeMaterial(matProps) : new MeshStandardNodeMaterial(matProps);
  const primaryNode = fn(params);

  if (defaults.$positionNode) {
    mat.positionNode = primaryNode;
    if (!isBasic && safeOpts.useNormal !== false && typeof fn.normal === 'function') {
      mat.normalNode = fn.normal(params);
    }
  } else if (defaults.$normalNode) {
    if (!isBasic) mat.normalNode = primaryNode;
    else mat.colorNode = primaryNode;
  } else {
    const wantPbr = safeOpts.pbr === true;
    const bumpScale = safeOpts.bumpScale !== undefined ? Number(safeOpts.bumpScale) : (wantPbr ? 0.35 : 0);
    const roughRange = Array.isArray(safeOpts.roughnessRange) && safeOpts.roughnessRange.length >= 2
      ? [Number(safeOpts.roughnessRange[0]), Number(safeOpts.roughnessRange[1])]
      : (wantPbr ? [0.55, 0.92] : null);
    const hasNormal = safeOpts.useNormal && typeof fn.normal === 'function';
    const hasRoughness = safeOpts.useRoughness && typeof fn.roughness === 'function';
    const needsSecondary = !isBasic && (
      (!hasNormal && Number.isFinite(bumpScale) && bumpScale > 0)
      || (!hasRoughness && roughRange && Number.isFinite(roughRange[0]) && Number.isFinite(roughRange[1]))
    );
    // Cache procedural evaluation once via .toVar() so color, bump, and roughness share a single graph evaluation.
    const cachedPrimary = needsSecondary ? primaryNode.toVar() : primaryNode;
    mat.colorNode = cachedPrimary;

    if (!isBasic) {
      const hNode = needsSecondary ? luminance(cachedPrimary.rgb).toVar() : null;
      if (hasNormal) {
        mat.normalNode = fn.normal(params);
      } else if (Number.isFinite(bumpScale) && bumpScale > 0) {
        mat.normalNode = proceduralBumpNormal(hNode, bumpScale);
      }

      if (hasRoughness) {
        mat.roughnessNode = fn.roughness(params);
      } else if (roughRange && Number.isFinite(roughRange[0]) && Number.isFinite(roughRange[1])) {
        mat.roughnessNode = mix(float(roughRange[0]), float(roughRange[1]), hNode);
        mat.roughness = (roughRange[0] + roughRange[1]) * 0.5;
      }
    }
    if (safeOpts.useOpacity && typeof fn.opacity === 'function') {
      mat.opacityNode = fn.opacity(params);
      mat.transparent = true;
    }

    // Seed representative ray albedo and roughness. Procedural bump normals remain raster-only.
    const ud = mat.userData || (mat.userData = {});
    const repColor = safeOpts.baseColor !== undefined
      ? new Color(safeOpts.baseColor)
      : (Object.values(params).find(v => v?.isColor) ?? Object.values(defaults).find(v => v?.isColor) ?? null);
    if (repColor) {
      ud.rayAlbedo = [repColor.r, repColor.g, repColor.b];
    }
    if (!isBasic) {
      const rVal = roughRange ? (roughRange[0] + roughRange[1]) * 0.5 : (typeof mat.roughness === 'number' ? mat.roughness : 0.8);
      if (Number.isFinite(rVal)) ud.rayRoughness = rVal;
      if (typeof mat.metalness === 'number' && Number.isFinite(mat.metalness)) ud.rayMetalness = mat.metalness;
    }
  }

  return mat;
}
