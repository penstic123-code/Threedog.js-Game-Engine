// What "static" means for geometry, in one place: a mesh that is part of the built world and does not move, deform or cut itself out per pixel.
//
// Why one definition: the kept sun shadow (shadowCache), the baked lightmap and the height field (heightField.js) all ask "is this object part of the
// fixed world", and three answers that differ (one skipped skinned meshes, one did not) make a roof count for one picture and not the other.
//
// The class is structural by default, so a game need not tag its walls: a plain Mesh counts. What does not: an InstancedMesh / BatchedMesh (ground
// vegetation, swarms), a SkinnedMesh (characters), a material with alphaTest (leaf cards, fences: they are cut per pixel, a depth map would see them solid).
// A game states it outright with `userData.static`: `false` on an object (or an ancestor, the nearest word wins) takes it out; `true` is what a lightmap
// bake was told (render/lightmap.js) and changes nothing here, since a plain Mesh is already in. Characters mark their root `false`.

import { Material, Object3D } from 'three/webgpu';
import { sceneVisitor } from '../core/scene/sceneDelta.js';

// Both placement batching and Native draw submission must keep object
// callbacks and custom material behaviour on the original mesh.
export function perObjectDraw(m, shadows = true) {
  const proto = Object3D.prototype;
  return m.onBeforeRender !== proto.onBeforeRender || m.onAfterRender !== proto.onAfterRender
    || m.occlusionTest === true || (shadows && (m.onBeforeShadow !== proto.onBeforeShadow ||
      m.onAfterShadow !== proto.onAfterShadow || m.customDepthMaterial || m.customDistanceMaterial));
}
export function sharedDraw(mat) {
  return mat && !mat.transparent && !mat.isShaderMaterial && !mat.isNodeMaterial
    && !mat.clippingPlanes?.length && mat.onBeforeRender === Material.prototype.onBeforeRender
    && mat.onBeforeCompile === Material.prototype.onBeforeCompile;
}

/** The nearest `userData.static` up the tree (true / false), or undefined when nobody said */
export function staticFlag(object) {
  for (let o = object; o; o = o.parent) { const f = o.userData?.static; if (f !== undefined) return f === true; }
  return undefined;
}

/** @param {any} object @returns {boolean} true for a plain mesh of the fixed built world */
export function isStaticMesh(object) {
  if (!object.isMesh || object.isInstancedMesh || object.isBatchedMesh || object.isSkinnedMesh) return false;
  if (staticFlag(object) === false) return false;
  const m = object.material;
  if (Array.isArray(m)) return !m.some(x => x?.alphaTest > 0);
  return !(m?.alphaTest > 0);
}

/**
 * The renderables of a scene (mesh, line, points, sprite) sorted as they enter it: statics (isStaticMesh) and others. One set per scene, kept by a scene
 * visitor (core/scene/sceneDelta.js), so a pass that draws only the static world (heightField.js drawStatic) or hides what a capture leaves out
 * (probeCapture.js, probeVisibility.js) loops a flat set instead of walking the scene and testing every object: on a 31k-mesh town the walk was 5 ms of a
 * cover pass and 70 ms of a capture step.
 * Sorted when an object enters: a material swap re-enters it (sceneDelta), so its alphaTest is read again; `userData.static` or a material's alphaTest
 * changed in place after the object entered counts from its next entry. Flags read per draw (visible, castShadow, transparent) stay with the caller.
 * @param {any} scene @returns {{ statics: Set<any>, others: Set<any> }}
 */
export function staticSets(scene) {
  let w = SETS.get(scene);
  if (!w) {
    const statics = new Set(), others = new Set();
    const view = sceneVisitor(scene, {
      enter: o => { if (o.isMesh || o.isLine || o.isPoints || o.isSprite) (isStaticMesh(o) ? statics : others).add(o); },
      leave: o => { statics.delete(o); others.delete(o); },
    });
    SETS.set(scene, w = { statics, others, view });
  }
  w.view.sync();
  return w;
}
/** scene -> its sorted renderables (staticSets) */
const SETS = new WeakMap();
/**
 * Renderables grouped by material (plus non-mesh sprites/points/lines), kept fresh by a scene visitor: callers filtering by a material flag
 * (probeCapture.js skipping transparent/transmissive meshes) test each distinct material once instead of reading o.material across 31k objects per step.
 * @param {any} scene @returns {{ nonMesh: Set<any>, byMaterial: Map<any, Set<any>> }}
 */
export function materialGroups(scene) {
  let w = MAT_GROUPS.get(scene);
  if (!w) {
    const nonMesh = new Set(), byMaterial = new Map(), held = new Map();
    const dropMat = (m, o) => { const s = byMaterial.get(m); if (!s) return; s.delete(o); if (s.size === 0) byMaterial.delete(m); };
    const addMat = (m, o) => { if (!m) return; let s = byMaterial.get(m); if (!s) { s = new Set(); byMaterial.set(m, s); } s.add(o); };
    const view = sceneVisitor(scene, {
      enter: o => {
        if (o.isSprite || o.isPoints || o.isLine) { nonMesh.add(o); return; }
        if (!o.isMesh) return;
        const m = o.material;
        held.set(o, m);
        if (Array.isArray(m)) { for (let i = 0; i < m.length; i++) addMat(m[i], o); }
        else addMat(m, o);
      },
      leave: o => {
        nonMesh.delete(o);
        const m = held.get(o);
        if (m === undefined) return;
        held.delete(o);
        if (Array.isArray(m)) { for (let i = 0; i < m.length; i++) dropMat(m[i], o); }
        else dropMat(m, o);
      },
    });
    MAT_GROUPS.set(scene, w = { nonMesh, byMaterial, view });
  }
  w.view.sync();
  return w;
}
/** scene -> material-grouped renderables (materialGroups) */
const MAT_GROUPS = new WeakMap();

/**
 * Engine-placed static content keeps its matrices: the root and every part get matrixAutoUpdate = false, their matrix composed once here. Why: three composes
 * every matrixAutoUpdate object on every render of the scene, and a moved parent forces its whole subtree; on a 31k-mesh streamed town that was 14 ms of each
 * scene render (the main view and every GI pass) and the frame median went 54 -> 42 ms with it off. The engine's scene keeps its own matrix too (Engine.js),
 * so nothing above forces the subtree. The trade: a part written directly (mesh.position.x = 3) no longer moves; the content is the engine's (thing.set refuses
 * engine-owned things) and changes at its source, and the dev watch (core/inspect/staticWatch.js) names a part written directly.
 * Left as they are: a root marked userData.static = false or with clips (root.animations: a clip moves parts), and under it any subtree marked
 * userData.static = false, skinned meshes and bones. Undone by thawContent when the root leaves the scene (a stream entry's object may be reused by the game).
 * @param {any} root
 */
export function freezeContent(root) {
  if (FROZEN.has(root) || staticFlag(root) === false || root.animations?.length) return;
  const held = [];
  // A complete immutable tree can reuse its world transforms regardless of draw batching.
  let whole = true;
  const walk = o => {
    if (o.userData?.static === false || o.isSkinnedMesh || o.isBone || o.animations?.length) { whole = false; return; }
    if (!o.matrixAutoUpdate || o.updateMatrixWorld !== Object3D.prototype.updateMatrixWorld ||
        o.dispatchEvent !== Object3D.prototype.dispatchEvent || Object.hasOwn(o, 'dispatchEvent') || !Object.isExtensible(o)) whole = false;
    if (o.matrixAutoUpdate) { o.updateMatrix(); o.matrixAutoUpdate = false; held.push(o); }
    for (const c of o.children) walk(c);
  };
  walk(root);
  FROZEN.set(root, held);
  root.addEventListener('removed', removed);
  if (whole && held.length > 1) holdWorld(root, held);
}
function removed(event) { thawContent(event.target); }

/** @internal Hand borrowed scene trees back even if they stay attached. */
export function thawScene(scene) {
  if (FROZEN.size) for (const root of scene.children) thawContent(root);
}

/** The root left the scene: its parts compose their matrices again @param {any} root */
export function thawContent(root) {
  const held = FROZEN.get(root); if (!held) return;
  root.removeEventListener('removed', removed);
  releaseWorld.get(root)?.();
  FROZEN.delete(root);
  for (const o of held) o.matrixAutoUpdate = true;
}
// A level or a streamed chunk can contain thousands of immutable parts. Three otherwise visits
// every one even in hidden chunks, once per pass. Never skip the initial or forced walk.
const releaseWorld = new WeakMap();
/** @internal Fully static generated parts, valid only until a topology change. @param {any} root */
export const fixedParts = root => releaseWorld.has(root) ? FROZEN.get(root) : undefined;
/** @param {any} root @param {any[]} held */
function holdWorld(root, held) {
  const walk = root.updateMatrixWorld;
  let ready = false;
  const update = (force = false) => {
    if (ready && !force && !root.matrixWorldNeedsUpdate && !root.matrixAutoUpdate) return;
    walk.call(root, force);
    ready = true;
  };
  // Three emits topology changes only on the immediate parent. Share one forwarding
  // function across this tree instead of allocating two listener arrays per part.
  const dispatch = Object3D.prototype.dispatchEvent;
  /** @this {any} @param {any} event */
  function forward(event) {
    if (event.type === 'childadded' || event.type === 'childremoved') thawContent(root);
    return dispatch.call(this, event);
  }
  const release = () => {
    if (root.updateMatrixWorld === update) delete root.updateMatrixWorld;
    for (const part of held) if (part.dispatchEvent === forward) delete part.dispatchEvent;
    releaseWorld.delete(root);
  };
  for (const part of held) part.dispatchEvent = forward;
  root.updateMatrixWorld = update;
  releaseWorld.set(root, release);
}
/** root -> the objects freezeContent turned off (the dev watch reads it) @type {Map<any, any[]>} */
export const FROZEN = new Map();

/** @internal Native draw collection may skip instanced scene roots for the duration
 *  of the engine draw. A project always sees the real scene, including its originals. */
export const drawRoots = new WeakMap();
