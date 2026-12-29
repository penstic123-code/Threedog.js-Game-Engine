// Engine-made material tracking, per-material patch state, and moving-vertex shadow materials (split from render/patches.js).
import * as THREE from 'three/webgpu';

/** @import { Material } from '../types/common' */

// Single per-material patch record (not userData: that gets JSON-cloned and exported to glTF): { list, shadows }
const MAT_STATE = new WeakMap();
export const ensureState = m => { let s = MAT_STATE.get(m); if (!s) MAT_STATE.set(m, s = { list: [], shadows: null }); return s; };
export const listOf = m => MAT_STATE.get(m)?.list;

/** Drop cached derived depth/distance shadow materials when patches change or the material disposes */
export function dropShadow(material) {
  const s = MAT_STATE.get(material);
  if (!s?.shadows) return;
  for (const k in s.shadows) s.shadows[k]?.dispose();
  s.shadows = null;
}

// ---------- which materials the engine made ----------
const MADE = new WeakSet();
/**
 * Record a material (terrain, vegetation clones, water) or a texture as engine-made; returns it. It is also the creator record engine.dispose reads
 * (core/engine/lifecycle.js): only a marked material or texture is freed there, a texture never because the material it sits on is the engine's.
 * @internal
 * @template {Material | import('three/webgpu').Texture} M @param {M} m @returns {M}
 */
export function markEngineMade(m) { MADE.add(m); return m; }
/**
 * Whether the engine made this material or texture (see markEngineMade); a game's `new THREE.*Material` is false.
 * @internal
 * @param {Material | import('three/webgpu').Texture} m @returns {boolean}
 */
export function isEngineMade(m) { return MADE.has(m); }

// ---------- shadows follow vertex-moving patches ----------
const moves = m => !!listOf(m)?.some(p => p.shadow);
/**
 * Whether the material carries a vertex-moving patch (shadow: true, e.g. wind). Such code reads object space (position.y, the model
 * origin), so baking these meshes into world space (merging, HLOD proxies) would change how they move.
 * @internal
 * @param {Material | Material[]} material
 * @returns {boolean}
 */
export function movesVertices(material) { return Array.isArray(material) ? material.some(moves) : moves(material); }

/** Keep only vertex-stage TSL slots for a derived depth / distance shadow material so fragment slots (lighting, roughness, color) do not fail on unlit depth twins */
function shadowTsl(tsl) {
  if (!tsl || typeof tsl !== 'object') return undefined;
  const out = {};
  if (tsl.shadowPosition) out.position = tsl.shadowPosition;
  else if (tsl.position) out.position = tsl.position;
  if (tsl.clipPosition) out.clipPosition = tsl.clipPosition;
  return Object.keys(out).length ? out : undefined;
}

const SHADOW_PROPS = ['map', 'alphaMap', 'alphaTest', 'alphaToCoverage', 'displacementMap', 'displacementScale', 'displacementBias', 'side', 'shadowSide', 'clippingPlanes', 'clipShadows'];

/** Copy the props the shadow follows from the material; the program is rebuilt only when one really changed (a cutout, a texture, a side the game set later) */
function syncShadowProps(from, to) {
  let changed = false;
  for (const k of SHADOW_PROPS) if (k in from && from[k] !== undefined && to[k] !== from[k]) { to[k] = from[k]; changed = true; }
  if (changed) to.needsUpdate = true;
}

export function shadowMaterial(material, kind, derive) {
  const s = ensureState(material);
  const byKind = (s.shadows ??= {});
  if (kind in byKind) { syncShadowProps(material, byKind[kind]); return byKind[kind]; }
  const moving = s.list.filter(p => p.shadow).map(p => ({ ...p, needs: { data: p.needs?.data }, conflicts: undefined,
    tsl: shadowTsl(p.tsl) }));
  const base = kind === 'depth' ? new THREE.MeshDepthMaterial() : new THREE.MeshDistanceMaterial();
  syncShadowProps(material, base);
  return byKind[kind] = derive(base, moving);
}
