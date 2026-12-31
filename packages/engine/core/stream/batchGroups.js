// InstancedMesh side of engine.gfx.batching (core/stream/Batching.js): build / join / leave / dissolve / grow a batch, instance colors, bounds,
// and the transform snapshots the per-frame check compares. B is the Batching instance; g a group (one cell + geometry + material + shadow flags);
// e an entry (one mesh of one placed object). Hidden instances are swap-removed, not zero-scaled (vegetation's way), so batch bounds stay tight.
import * as THREE from 'three/webgpu';
import { cloneMaterial } from '../../render/patches.js';
import { RESERVED_LAYERS } from '../../render/layers.js';
import { noRaycast, isHeldFar, rebaseFar } from '../../render/occlusion.js';
import { placeOf, isPool, NOT_THERE, ST_ATTRIBUTE } from '../../render/lightmapPlace.js';

/** Layer a batched original is moved to: the camera does not draw it (nor its shadow), engine.rays still tests it */
export const BATCH_LAYER = RESERVED_LAYERS.batched;
const WHITE = new THREE.Color(1, 1, 1);
const _m = new THREE.Matrix4(), _c = new THREE.Color();
const hold = (B, x, d) => {
  const prev = B.held.get(x) ?? 0;
  const n = prev + d;
  if (n > 0) B.held.set(x, n);
  else B.held.delete(x);
  if (prev === 0 && n > 0) B._emitHoldEdge?.(x, true);
  else if (prev > 0 && n <= 0) B._emitHoldEdge?.(x, false);
};

function makeMesh(B, g, capacity) {
  const im = new THREE.InstancedMesh(g.geometry, g.material, capacity);
  // No DynamicDrawUsage: on WebGPURenderer it means a full refresh of every batch, every pass, every frame, and a batch rests almost always. three sees a write by the attribute's version either way
  im.castShadow = g.cast; im.receiveShadow = g.receive;
  im.matrixAutoUpdate = false; im.raycast = noRaycast;   // rays hit the originals (on BATCH_LAYER), never the batch
  // These identity locals do not recompose themselves. A new instance
  // buffer or reattached parent still needs the current scene transform.
  im.matrixWorldNeedsUpdate = true;
  im.userData = { budgetTag: 'batch', cell: g.cell };
  // a batch of baked meshes carries each instance's lightmap placement the way it carries instanceColor, so the baked material stays one material and one batch
  // however many pages its members sit on. Made here, before the batch's first draw, so three builds its program with the attribute in it
  if (isPool(g.material.lightMap)) im[ST_ATTRIBUTE] = new THREE.InstancedBufferAttribute(Float32Array.from({ length: capacity * 4 }, (_, i) => NOT_THERE[i % 4]), 4);
  g.mesh = im; B.byMesh.set(im, g); B.root.add(im);
  if (!B.root.parent) {
    B.root.matrixWorldNeedsUpdate = true;
    B.engine.scene.add(B.root);
  }
  g.watch?.remove();
  let version = -1;   // the box follows the instances: a stale one would hide what stands elsewhere now
  const world = new THREE.Box3();
  g.watch = B.engine.gfx.occlusion.watch([im], () => {
    if (version !== im.instanceMatrix.version) { version = im.instanceMatrix.version; im.computeBoundingBox(); }
    im.updateWorldMatrix(true, false);
    return world.copy(im.boundingBox).applyMatrix4(im.matrixWorld);
  });
  return im;
}

/** Turn a group that reached minCount into one InstancedMesh */
export function build(B, g) {
  const im = makeMesh(B, g, Math.max(16, g.members.size * 2));
  im.count = 0;
  im.name = 'batch:' + (g.geometry.name || [...g.members][0].mesh.name || g.geometry.id);
  hold(B, g.geometry, 1); hold(B, g.material, 1);
  for (const e of g.members) join(B, e);
}
// Instances are children of a batch under the scene. Apply the scene transform
// once, even when an author moves the whole scene to change the world origin.
export function instancePose(m) {
  if (m.parent?.isScene) return m.matrix;
  _m.copy(m.matrix);
  for (let p = m.parent; p && !p.isScene; p = p.parent) _m.premultiply(p.matrix);
  return _m;
}

/** Put one entry into its group's InstancedMesh and hide its own mesh */
export function join(B, e) {
  const g = e.group, m = e.mesh;
  let im = g.mesh;
  if (g.items.length >= im.instanceMatrix.count) im = grow(B, g);
  e.slot = g.items.length; g.items.push(e);
  im.count = g.items.length;
  releaseTint(B, m);   // instance color takes over
  m.updateWorldMatrix(true, false);
  im.setMatrixAt(e.slot, instancePose(m)); im.instanceMatrix.needsUpdate = true;
  if (g.colored || B.tints.has(m)) color(B, e);
  writeST(im, e);
  // Save authored non-internal layer bits so internal BATCH_LAYER never destroys user layers or edits made while batched.
  const batchBit = (1 << BATCH_LAYER) >>> 0;
  e._userLayerMask = (m.layers.mask & ~batchBit) >>> 0;
  m.layers.set(BATCH_LAYER); m.userData.batched = true;   // not visible = false: visibility stays the game's
  g.dirty = true; e.info.instances++;
  if (e.info.frozen && !e.info.root.matrixAutoUpdate) B.frozenLive.add(e.info);
  else B.live.add(e.info);
  B._skipChanged(e);
}
/** Swap-remove an entry from its InstancedMesh and show its mesh again */
export function leave(B, g, e) {
  const im = g.mesh, last = g.items.pop();
  if (last !== e) {
    g.items[e.slot] = last; last.slot = e.slot;
    im.getMatrixAt(im.count - 1, _m); im.setMatrixAt(e.slot, _m);
    if (im.instanceColor) { im.getColorAt(im.count - 1, _c); im.setColorAt(e.slot, _c); im.instanceColor.needsUpdate = true; }
    writeST(im, last);
  }
  im.count = g.items.length; im.instanceMatrix.needsUpdate = true; g.dirty = true;
  e.slot = -1;
  // Restore user layers cleanly: strip internal BATCH_LAYER, preserve any user layers added while batched, and restore original authored layers.
  const m = e.mesh;
  const batchBit = (1 << BATCH_LAYER) >>> 0;
  const savedUser = e._userLayerMask ?? 1;
  if (isHeldFar(m)) {
    rebaseFar(m, savedUser || 1);
  } else if ((m.layers.mask & batchBit) !== 0) {
    const addedWhileBatched = (m.layers.mask & ~batchBit) >>> 0;
    m.layers.mask = (savedUser | addedWhileBatched) >>> 0;
  }
  delete e._userLayerMask;
  delete m.userData.batched; B._skipChanged(e);
  localTint(B, m);
  if (--e.info.instances === 0) { B.live.delete(e.info); B.frozenLive.delete(e.info); }
}
/** Back to plain meshes (the group dropped under half of minCount, or batching was switched off) */
export function dissolve(B, g) {
  for (const e of [...g.items].reverse()) leave(B, g, e);
  g.watch?.remove(); g.watch = null;
  B.byMesh.delete(g.mesh);
  g.mesh.removeFromParent(); g.mesh.dispose(); g.mesh = null; g.colored = false;
  if (!B.root.children.length) B.root.removeFromParent();
  hold(B, g.geometry, -1); hold(B, g.material, -1);
}
/** Double the capacity (InstancedMesh buffers are fixed size) */
function grow(B, g) {
  const old = g.mesh, n = old.instanceMatrix.count * 2;
  B.byMesh.delete(old);
  old.removeFromParent(); old.dispose();
  const im = makeMesh(B, g, n);
  im.instanceMatrix.array.set(old.instanceMatrix.array);
  if (old[ST_ATTRIBUTE]) im[ST_ATTRIBUTE].array.set(old[ST_ATTRIBUTE].array);
  if (old.instanceColor) { im.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(n * 3).fill(1), 3); im.instanceColor.array.set(old.instanceColor.array); }
  im.name = old.name; im.count = old.count;
  return im;
}
/** Write an entry's lightmap placement into its batch (a batch of unbaked meshes has none); also what Batching.refreshLightmap calls when a page arrives or a mesh moves */
export function writeST(im, e) {
  const a = im[ST_ATTRIBUTE];
  if (!a) return;
  a.array.set(placeOf(e.mesh), e.slot * 4); a.needsUpdate = true;
  // three decides whether a batch needs its buffers looked at again from the versions of instanceMatrix and instanceColor only (NodeMaterialObserver), so a written placement is
  // uploaded with the next matrix version. A placement changes when a page arrives or a mesh is taken back, not per frame
  im.instanceMatrix.needsUpdate = true;
}
/** Write an entry's tint (white when none) into the batch's instance colors */
export function color(B, e) {
  const g = e.group, im = g.mesh;
  if (!im.instanceColor) { im.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(im.instanceMatrix.count * 3).fill(1), 3); g.colored = true; im.material.needsUpdate = true; }   // three built this batch's shader (and its vertex buffers) before any instance color existed; without a rebuild the color never reaches the GPU
  im.setColorAt(e.slot, B.tints.get(e.mesh) ?? WHITE); im.instanceColor.needsUpdate = true;
}
// Only the clone belongs to batching. A project can replace material while a mesh is plain.
function releaseTint(B, m) {
  const local = B.local.get(m);
  if (!local) return;
  B.local.delete(m);
  if (m.material === local.clone) m.material = local.base;
  local.clone.dispose();
}
export function baseMaterial(B, m) {
  const local = B.local.get(m);
  if (local && local.clone === m.material) return local.base;
  if (local) releaseTint(B, m);
  return m.material;
}
/** A plain mesh shows its tint through a clone. Keep its base for grouping and restoration. */
export function localTint(B, m) {
  const t = B.tints.get(m);
  if (!t) return releaseTint(B, m);
  const base = baseMaterial(B, m);
  if (!base?.color || Array.isArray(base)) return;
  if (!B.local.has(m)) {
    const clone = cloneMaterial(base);
    B.local.set(m, { base, clone });
    m.material = clone;
  }
  m.material.color.copy(base.color).multiply(t);
}
/** Bounds follow the instances (frustum culling) */
export function bounds(g) { const im = g.mesh; if (!im) return; im.computeBoundingSphere(); im.computeBoundingBox(); }

/** Root pose and visibility. Three composes TRS around the optional local pivot. */
export function snap(o, s) {
  if (o.matrixAutoUpdate) {
    const p = o.position, q = o.quaternion, k = o.scale;
    s[0] = p.x; s[1] = p.y; s[2] = p.z; s[3] = q.x; s[4] = q.y; s[5] = q.z; s[6] = q.w; s[7] = k.x; s[8] = k.y; s[9] = k.z; s.length = 10;
    const v = o.pivot;
    if (v !== null) s.push(v.x, v.y, v.z);
  } else { for (let i = 0; i < 16; i++) s[i] = o.matrix.elements[i]; s.length = 16; }
  s.push(o.visible && !isHeldFar(o) ? 1 : 0);   // a root held away (far cell, stand-in) draws nothing: for the snapshot it is as good as hidden
}
/** Does the root still match its snapshot */
export function same(o, s) {
  if (s[s.length - 1] !== (o.visible && !isHeldFar(o) ? 1 : 0)) return false;
  if (o.matrixAutoUpdate) {
    const p = o.position, q = o.quaternion, k = o.scale;
    const v = o.pivot;
    if (v === null ? s.length !== 11 : s.length !== 14 || s[10] !== v.x || s[11] !== v.y || s[12] !== v.z) return false;
    return s[0] === p.x && s[1] === p.y && s[2] === p.z && s[3] === q.x && s[4] === q.y && s[5] === q.z && s[6] === q.w
      && s[7] === k.x && s[8] === k.y && s[9] === k.z;
  }
  if (s.length !== 17) return false;
  for (let i = 0; i < 16; i++) if (s[i] !== o.matrix.elements[i]) return false;
  return true;
}
/** Instance matrices are float32: compare against the float32 rounding of the scene-local transform */
export function stored(a, slot, mw) { const el = mw.elements, o = slot * 16; for (let i = 0; i < 16; i++) if (a[o + i] !== Math.fround(el[i])) return false; return true; }
/** Is o inside a THREE.BundleGroup? three replays a bundle as recorded, so what is inside belongs to it: hiding a child from outside (a batch, an hlod swap) would do nothing */
export function inBundle(o) { for (let p = o; p; p = p.parent) if (p.isBundleGroup) return true; return false; }
