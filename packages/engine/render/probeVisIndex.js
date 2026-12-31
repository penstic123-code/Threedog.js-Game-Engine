// Spatial visibility index for GI probe visibility captures (probeVisibility.js): keeps frozen engine-owned static meshes
// in a 2D XZ hash grid so each 8-probe chunk swaps scene.children to only the nearby visible meshes instead of hiding 31k objects
// or walking the full scene in updateMatrixWorld and FrustumArray. Non-frozen meshes and large spheres are tested live per query.
import * as THREE from 'three/webgpu';
import { FROZEN } from './staticGeometry.js';
import { sceneVisitor } from '../core/scene/sceneDelta.js';
import { ignoresProbeCamera } from '../core/assets/assetLod.js';

const VIS_CELL = 16, VIS_MAX_R = 32, VIS_BIAS = 0x2000000, VIS_STRIDE = 0x4000000;
const visCellKey = (gx, gz) => (gx + VIS_BIAS) * VIS_STRIDE + (gz + VIS_BIAS);
const LAYERS_TEST = THREE.Layers.prototype.test;
const VIS_INDEXES = new WeakMap();

/** Only single-material meshes can be rejected here. Mixed groups are filtered at draw time.
 *  @param {any} o @param {(m: any) => boolean} seeThrough */
const isHiddenSeeThrough = (o, seeThrough) => {
  const m = o.material;
  return !!(o.isMesh && o.visible && m && !Array.isArray(m) && seeThrough(m));
};

/** Axis-aligned box spanning the n probes in one visibility chunk, padded by pad (far plane + safety margin).
 *  @param {number} n @param {(slot: number, out: THREE.Vector3) => void} readPos @param {number} pad */
export function chunkProbeBox(n, readPos, pad) {
  const out = new THREE.Vector3();
  let loX = Infinity, loY = Infinity, loZ = Infinity, hiX = -Infinity, hiY = -Infinity, hiZ = -Infinity;
  for (let slot = 0; slot < n; slot++) {
    readPos(slot, out);
    if (out.x < loX) loX = out.x; if (out.x > hiX) hiX = out.x;
    if (out.y < loY) loY = out.y; if (out.y > hiY) hiY = out.y;
    if (out.z < loZ) loZ = out.z; if (out.z > hiZ) hiZ = out.z;
  }
  return [loX - pad, loY - pad, loZ - pad, hiX + pad, hiY + pad, hiZ + pad];
}

const hitsBox = (cx, cy, cz, r2, loX, loY, loZ, hiX, hiY, hiZ) => {
  const qx = cx < loX ? loX : cx > hiX ? hiX : cx;
  const qy = cy < loY ? loY : cy > hiY ? hiY : cy;
  const qz = cz < loZ ? loZ : cz > hiZ ? hiZ : cz;
  const dx = cx - qx, dy = cy - qy, dz = cz - qz;
  return dx * dx + dy * dy + dz * dz <= r2;
};

const worldSphereOf = (o, computeIfMissing) => {
  if (!o.frustumCulled || o.intersectsFrustum !== THREE.Mesh.prototype.intersectsFrustum) return null;
  const g = o.geometry;
  if (!g || !o.isMesh || o.isInstancedMesh || o.isBatchedMesh || o.isSkinnedMesh || o.children.length > 0 || o.morphTargetInfluences?.length) return null;
  let bs = g.boundingSphere;
  if (bs === null) {
    if (!computeIfMissing) return null;
    g.computeBoundingSphere();
    bs = g.boundingSphere;
  }
  if (!bs || bs.radius < 0) return null;
  const e = o.matrixWorld.elements, bx = bs.center.x, by = bs.center.y, bz = bs.center.z;
  const iw = e[3] * bx + e[7] * by + e[11] * bz + e[15];
  if (iw === 0) return null;
  const w = 1 / iw;
  const cx = (e[0] * bx + e[4] * by + e[8] * bz + e[12]) * w;
  const cy = (e[1] * bx + e[5] * by + e[9] * bz + e[13]) * w;
  const cz = (e[2] * bx + e[6] * by + e[10] * bz + e[14]) * w;
  const sx = e[0] * e[0] + e[1] * e[1] + e[2] * e[2];
  const sy = e[4] * e[4] + e[5] * e[5] + e[6] * e[6];
  const sz = e[8] * e[8] + e[9] * e[9] + e[10] * e[10];
  const r = bs.radius * Math.sqrt(Math.max(sx, sy, sz));
  return Number.isFinite(cx + cy + cz + r) ? { cx, cy, cz, r, r2: r * r } : null;
};

const isFrozenStatic = (o, scene) => {
  if (!o.isMesh || o.isInstancedMesh || o.isBatchedMesh || o.isSkinnedMesh || o.children.length > 0 || o.morphTargetInfluences?.length || o.matrixAutoUpdate) return false;
  let inFrozen = false;
  for (let p = o; p && p !== scene; p = p.parent) {
    if (p.matrixAutoUpdate || p.userData?.static === false) return false;
    if (FROZEN.has(p)) inFrozen = true;
  }
  return inFrozen;
};

const treeState = (o, scene) => {
  // 0 = hidden ancestor, 1 = visible plain chain, -1 = clipping / custom layers.test (fallback to full scene)
  for (let p = o; p && p !== scene; p = p.parent) {
    if (!p.visible) return 0;
    if (p.isClippingGroup || p.layers.test !== LAYERS_TEST) return -1;
  }
  return 1;
};

const needsMatrixUpdate = (o, scene) => {
  for (let p = o; p && p !== scene; p = p.parent) if (p.matrixAutoUpdate || p.matrixWorldNeedsUpdate) return true;
  return false;
};

/** Per-scene spatial visibility index, created lazily and kept up to date via sceneVisitor.
 *  @param {any} scene @returns {{ query: (cullBox: number[], seeThrough: (m: any) => boolean) => any[] | null, warm: () => void, saveLevels: () => (() => void) | null }} */
export function visIndexOf(scene) {
  let idx = VIS_INDEXES.get(scene);
  if (idx) return idx;
  const pending = new Set(), dynamic = new Set(), large = new Map(), buckets = new Map(), entries = new Map();
  const removeFromBuckets = e => {
    for (let gz = e.z0; gz <= e.z1; gz++) for (let gx = e.x0; gx <= e.x1; gx++) {
      const k = visCellKey(gx, gz), arr = buckets.get(k);
      if (!arr) continue;
      const i = arr.indexOf(e);
      if (i >= 0) { arr[i] = arr[arr.length - 1]; arr.pop(); }
      if (arr.length === 0) buckets.delete(k);
    }
  };
  const lods = new Set();
  const view = sceneVisitor(scene, {
    enter: o => {
      if (o.isLOD) lods.add(o);
      if (o.isMesh || o.isLine || o.isPoints || o.isSprite) pending.add(o);
    },
    leave: o => {
      if (o.isLOD) lods.delete(o);
      pending.delete(o);
      dynamic.delete(o);
      large.delete(o);
      const e = entries.get(o);
      if (e) { removeFromBuckets(e); entries.delete(o); }
    },
  });
  // r188 LOD.update changes both the visible rows and its hysteresis / transition state.
  // Only undo Three's own selection. A custom update owns its side effects.
  const saveLevels = () => {
    view.sync();
    if (!lods.size) return null;
    const saved = [];
    for (const lod of lods) {
      if (!lod.autoUpdate || lod.update !== THREE.LOD.prototype.update || lod.levels.length < 2) continue;
      saved.push({ lod, level: lod._currentLevel, progress: lod._transitionProgress,
        rows: lod.levels.map(({ object }) => ({ object, visible: object.visible })) });
    }
    if (!saved.length) return null;
    return () => {
      for (const { lod, level, progress, rows } of saved) {
        // A draw hook can take ownership or replace the model during the capture.
        if (!lod.autoUpdate || lod.update !== THREE.LOD.prototype.update || lod.levels.length !== rows.length ||
            rows.some(({ object }, i) => object !== lod.levels[i].object)) continue;
        if (lod._currentLevel !== level) lod._currentLevel = level;
        if (lod._transitionProgress !== progress) lod._transitionProgress = progress;
        for (const { object, visible } of rows) if (object.visible !== visible) object.visible = visible;
      }
    };
  };
  const flush = () => {
    view.sync();
    if (!pending.size) return;
    for (const o of pending) {
      if (isFrozenStatic(o, scene)) {
        if (needsMatrixUpdate(o, scene)) o.updateWorldMatrix(true, false);
        const s = worldSphereOf(o, true);
        if (s && s.r <= VIS_MAX_R) {
          const e = { o, ...s, x0: Math.floor((s.cx - s.r) / VIS_CELL), x1: Math.floor((s.cx + s.r) / VIS_CELL), z0: Math.floor((s.cz - s.r) / VIS_CELL), z1: Math.floor((s.cz + s.r) / VIS_CELL) };
          entries.set(o, e);
          for (let gz = e.z0; gz <= e.z1; gz++) for (let gx = e.x0; gx <= e.x1; gx++) {
            const k = visCellKey(gx, gz);
            let arr = buckets.get(k);
            if (!arr) { arr = []; buckets.set(k, arr); }
            arr.push(e);
          }
          continue;
        }
        if (s) { large.set(o, s); continue; }
      }
      dynamic.add(o);
    }
    pending.clear();
  };
  const query = (cullBox, seeThrough) => {
    if (scene.matrixWorldNeedsUpdate || scene.isClippingGroup || scene.layers.test !== LAYERS_TEST) return null;
    flush();
    // The renderer selects each automatic LOD before descending into its children.
    for (const lod of lods) if (lod.visible && lod.autoUpdate && !ignoresProbeCamera(lod)) return null;
    const [loX, loY, loZ, hiX, hiY, hiZ] = cullBox, out = [], seen = new Set();
    const accept = o => {
      if (isHiddenSeeThrough(o, seeThrough)) return true;
      const st = treeState(o, scene);
      if (st < 0) return false;
      if (st > 0 && o.children.length === 0) out.push(o);
      else if (st > 0) return false;
      return true;
    };
    const gx0 = Math.floor(loX / VIS_CELL), gx1 = Math.floor(hiX / VIS_CELL);
    const gz0 = Math.floor(loZ / VIS_CELL), gz1 = Math.floor(hiZ / VIS_CELL);
    for (let gz = gz0; gz <= gz1; gz++) for (let gx = gx0; gx <= gx1; gx++) {
      const arr = buckets.get(visCellKey(gx, gz));
      if (!arr) continue;
      for (let i = 0; i < arr.length; i++) {
        const e = arr[i];
        if (seen.has(e.o)) continue;
        seen.add(e.o);
        if (hitsBox(e.cx, e.cy, e.cz, e.r2, loX, loY, loZ, hiX, hiY, hiZ) && !accept(e.o)) return null;
      }
    }
    for (const [o, s] of large) {
      if (hitsBox(s.cx, s.cy, s.cz, s.r2, loX, loY, loZ, hiX, hiY, hiZ) && !accept(o)) return null;
    }
    for (const o of dynamic) {
      if (!o.visible) continue;
      const st = treeState(o, scene);
      if (st < 0) return null;
      if (st === 0 || isHiddenSeeThrough(o, seeThrough)) continue;
      if (needsMatrixUpdate(o, scene)) o.updateWorldMatrix(true, false);
      const s = worldSphereOf(o, true);
      if (!s || hitsBox(s.cx, s.cy, s.cz, s.r2, loX, loY, loZ, hiX, hiY, hiZ)) {
        if (o.children.length > 0) return null;
        out.push(o);
      }
    }
    return out;
  };
  VIS_INDEXES.set(scene, idx = { query, warm: flush, saveLevels });
  return idx;
}
