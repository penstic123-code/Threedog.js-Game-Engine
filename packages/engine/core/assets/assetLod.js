// engine.assets.lod(name) and a prop's `lod: true` (helper of Assets.js): one object as a plain THREE.LOD over the level files `threedog assets optimize --lod` wrote.
// three.js does the switching (the renderer calls lod.update for WebGL and WebGPU), so lod.levels, lod.addLevel and lod.autoUpdate stay the game's to read and replace.
// What differs from its neighbours, each owning a different job so they never fight over one mesh:
//   this:            ONE heavy model, fewer triangles far away, per object, no merging. Costs its own draw calls.
//   engine.gfx.hlod:     MANY static level objects merged into one proxy per cell: fewer draw calls, same triangles unless a node xxx_LOD1 exists. Skips LOD objects.
//   vegetation:      plants, instanced per chunk; each plant takes its level (mesh, lodGeometry, card) by its own distance, with a dither crossfade. Thousands of copies, a job THREE.LOD cannot do one object at a time.
//   engine.gfx.batching: many copies of a light model as one InstancedMesh. Instances share one geometry, so a copy cannot change level alone: a LOD object is never
//                    batched (userData.batch = false). Choosing LOD gives batching up for that object, hence the warning at MANY_COPIES.
// The full model stays the real one: level 0 is an ordinary copy, collision and saves read the model or record and never see a level, and rays hit level 0 at any
// distance. Far off it sits on the batch layer with its visible true (RESERVED_LAYERS.batched: not drawn, no shadows, engine.rays hit it), the way hlod hides its far
// originals, so it is one way of hiding for all three. Low meshes are marked userData.lodLevel, which rays and rays.addStatic leave out. A game's own THREE.Raycaster
// ignores visible but obeys layers, so it cannot reach a far full mesh: the level on screen passes the ray on to it, and the hit still names the full mesh.
// Popping: no crossfade here (alpha would need a transparent pass per material; the dither crossfade of render/fx/ditherFade.tsl.js needs none, vegetation uses it). Hysteresis stops the flicker at a boundary; the error
// limit of the tool keeps the jump small, and a game that wants a fade has plain meshes in lod.levels to fade.
import * as THREE from 'three/webgpu';
import { warnOnce, DEV } from '../base/validate.js';
import { codedError, coded } from '../base/errorHints.js';
import { notePatch, patchOn } from '../scene/threePatches.js';
import { holdFar, releaseFar } from '../../render/occlusion.js';
import { NEVER } from './assetEntry.js';
import { measureBox, clonePlacement, placementOf, protoLease } from './namedModel.js';
import { bakedIndex, BASE } from './assetLoad.js';

const HYSTERESIS = 0.1;      // share of a level's distance: coming back needs 10% more, so a camera resting on the line does not flicker
// Default distance of level i, in lengths of the model's diagonal. Why relative: one number in meters is wrong for a chair and for a tower alike, while a model
// this many of its own lengths away covers the same part of the screen whatever its size.
const FIRST_LENGTHS = 8, STEP = 3;
const MANY_COPIES = 32;      // from here the draw calls batching would have saved usually outweigh the triangles

// The engine's one measure of "how far away it looks", shared by every LOD that switches by distance (this file, engine.gfx.hlod, vegetation levels,
// the Animator's update rate). A sphere of radius r at distance d covers r / (d × tan(fov / 2) / zoom) of the view's half-height; every threshold in the
// engine is written in metres, so the share is handed out as the distance at which the reference lens would show the same size: viewDistance. Why
// metres and not a share: a threshold then keeps its meaning on the default lens (a game's 160 m is still 160 m there) and needs no radius per plant or cell,
// while a zoomed-in rifle scope (10°) or a wide lens still gets the level its picture needs. The size of the object stays where it already is: each
// owner's default threshold is in lengths of the object (FIRST_LENGTHS here) or set per kind. Measured from the render camera, never the player.
const REF_FOV = 50;          // degrees: the engine camera's default lens (createEngine's fov unset leaves three's 50), where viewDistance equals metres
const TAN_REF = Math.tan(REF_FOV * Math.PI / 360);
const crop = c => c.view?.enabled ? c.view.height / c.view.fullHeight : 1;

/** @internal Same projected size for texture residency and model detail. Inside a perspective
 * sphere stop at its radius. Orthographic coverage depends only on the lens, never range. */
export function projectedDiameter(camera, sphere, height, scale = lensScale(camera)) {
  const d = Math.max(viewDistance(camera, sphere.center, scale), sphere.radius * (scale ?? 0));
  return d > 0 ? height * sphere.radius / (d * TAN_REF) : 0;
}

// How far away something with no stand-in is first built: the distance at which an object of diagonal `size` covers POP_SHARE of the screen height on the
// reference lens (a sphere of radius size / 2 covers size / 2 / (d × TAN_REF) of the half-height, so the height share is size / (2 × d × TAN_REF), solved for d).
// Why in lengths of the object: a number in metres is wrong for a mailbox and a castle alike (the same reason as FIRST_LENGTHS). POP_SHARE is the share
// at which an object appearing is not noticed (2%: about 20 px of a 1080p picture); it is set once and stays, not tuned against draw calls or bytes.
const POP_SHARE = 0.02;
const LOAD_LENGTHS = 1 / (2 * POP_SHARE * TAN_REF);   // about 53.6
/**
 * @internal Metres from a stream source out to which something with no stand-in (and whose size the engine knows) is built, before the cell size / view range clamp
 * the caller applies. size: the object's diagonal in metres (times its scale); share: engine.gfx.quality.shareOf('viewDistance') (the tier moves only the picture)
 * @param {number} size @param {number} share
 */
export function loadDistance(size, share) { return size * LOAD_LENGTHS * share; }

/**
 * @internal How many reference-lens metres one metre from this camera is: tan(fov/2) / zoom over the reference lens (a 10° lens: about 0.19, things look
 * five times nearer). null for an orthographic camera: its picture has no distance in it, so there is no factor (viewDistance answers one number for all).
 * @param {THREE.Camera} camera  @returns {number | null}
 */
export function lensScale(camera) {
  const c = /** @type {any} */ (camera);
  return c.isOrthographicCamera ? null : Math.tan(c.fov * Math.PI / 360) / (c.zoom * TAN_REF) * crop(c);
}

/**
 * @internal Distance from the camera to a world point, as the reference lens would see it (see above). LOD thresholds in metres compare against this.
 * Orthographic: everything is drawn at one size whatever its distance, set by the view box, so the answer is the same for every point: the distance at which
 * the reference lens shows a view as tall as the box ((top - bottom) / 2 / zoom over tan 25°). A caller looping over many points passes scale = lensScale(camera) once.
 * @param {THREE.Camera} camera  @param {THREE.Vector3} point world position  @param {number | null} [scale] lensScale(camera), if already known
 */
export function viewDistance(camera, point, scale = lensScale(camera)) {
  const c = /** @type {any} */ (camera);
  if (c.isOrthographicCamera) return (c.top - c.bottom) / (2 * c.zoom) / TAN_REF * crop(c);
  return _eye.setFromMatrixPosition(camera.matrixWorld).distanceTo(point) * scale;
}
const _eye = new THREE.Vector3(), _at = new THREE.Vector3();

// THREE.LOD.update reads only world distance / zoom. Express the projected distance along
// one axis, including parallel projection with the eye at the model centre.
const levelEye = { matrixWorld: new THREE.Matrix4(), zoom: 1 };
/** @internal Synchronous argument for THREE.LOD.update. Never passed to the renderer. */
function levelCamera(point, distance) {
  levelEye.matrixWorld.makeTranslation(point.x, point.y, point.z + distance);
  return /** @type {THREE.Camera} */ (levelEye);
}

/**
 * @internal The render cameras of this frame as views { cam, s: lensScale, at: world position }, filled into `out` (pooled: pass the same array every
 * frame; one call per frame, then nearestView per point). Why here: every distance LOD takes "the nearest of the render cameras" (split screen: a plant by
 * the second player is judged by the second player's lens), so the one place that builds the views is the one place that owns the measure.
 * @param {THREE.Camera[]} cameras engine.cameras.renderCameras()  @param {{ cam: THREE.Camera | null, s: number | null, at: THREE.Vector3 }[]} [out]
 */
export function viewSet(cameras, out = []) {
  out.length = cameras.length;
  for (let i = 0; i < cameras.length; i++) {
    const cam = cameras[i], v = out[i] ??= { cam: null, s: null, at: new THREE.Vector3() };
    cam.updateMatrixWorld();
    v.cam = cam; v.s = lensScale(cam); v.at.setFromMatrixPosition(cam.matrixWorld);
  }
  return out;
}

/**
 * @internal The view that sees a point nearest (smallest viewDistance) and that distance: { view, vd }; view null and vd Infinity for an empty set.
 * An orthographic view answers one number for every point (the view box), which would win against a perspective view for any point it sees from afar,
 * so it only counts when no view is perspective (a mixed split screen takes the perspective cameras' distances).
 * @param {{ cam: THREE.Camera, s: number | null }[]} views @param {THREE.Vector3} point
 */
export function nearestView(views, point) {
  let best = null, vd = Infinity, persp = false;
  for (const v of views) if (v.s !== null) { persp = true; break; }
  for (const v of views) {
    if (persp && v.s === null) continue;
    const d = viewDistance(v.cam, point, v.s);
    if (d < vd) { vd = d; best = v; }
  }
  return { view: best, vd };
}

notePatch('lod-view-camera', 'update and clone on the THREE.LOD objects of assets.lod: only the engine camera moves the level, and a far full model waits on the batch layer instead of visible = false', () => {},
  { scope: 'LOD objects made by assets.lod and props with lod', lost: 'LOD objects made after it keep three\'s own update and clone: every camera moves the level (the shadow camera too, on WebGPU) and level 0 hides by visible, so far rays miss it. For one object: delete lod.update while level 0 shows (done far off, the full model stays on the batch layer)' });

const LOD_VIEWS = new WeakMap();
/** The views of this engine's render cameras as of now, in one pooled array per engine: what assets.lod measures a model from at each update (a few cameras, so no per-frame cache to go stale) */
function renderViews(engine) {
  let v = LOD_VIEWS.get(engine);
  if (!v) LOD_VIEWS.set(engine, v = []);
  return viewSet(engine.cameras?.renderCameras() ?? [engine.camera], v);
}

/**
 * The level follows what the players see, by viewDistance (the same metres at any lens) from the nearest render camera (split screen). Why only the engine camera calls: WebGPURenderer walks the scene again for each shadow map and calls lod.update with the shadow camera, which stands far
 * off, so every model ended the frame on its lowest level (measured on real WebGPU: main camera level 0, shadow camera level 2). Shadows were always the coarsest,
 * getCurrentLevel() lied, and hysteresis, which reads visible, stopped working. WebGLRenderer's shadow pass does not do this, so the two now agree.
 * three hides level 0 with visible = false, which rays obey, so that is undone here and the model moves to the batch layer. Layers are per object, not inherited, hence
 * the walk; it runs every far frame so that something the game hangs on the model while far goes with it, and costs no more than the walk three now does anyway.
 * clone: the copy would inherit far masks with no record of what they were, and draw nothing when near, so the masks go home first; the next update moves them again.
 */
const restorers = new WeakMap(), pairs = new WeakMap();

/** @internal A reload/release must return original layers before removing full meshes. */
export function releaseLod(lod) { restorers.get(lod)?.bringBack(); }

/** @internal During a managed draw only this exact update is a no-op.
 * A replacement, manual selection or unmanaged view retains Three traversal. */
export function isLevelHeld(lod) {
  const state = restorers.get(lod);
  return state?.held === true && lod.autoUpdate === true && state.update === lod.update;
}

/** @internal Only a managed update that ignores probe cameras can be skipped when flattening. */
export function ignoresProbeCamera(lod) {
  const state = restorers.get(lod);
  return !!state && state.update === lod.update && (state.held || (!state.scaled && !!state.owner?.deref()));
}

/** @internal A managed host can select the authored level once before collecting
 * its ray scene. Keep this exact selection during nested camera passes. */
export function prepareLevel(lod, engine, accepts) {
  const state = restorers.get(lod);
  if (!state || state.held || state.update !== lod.update || !lod.autoUpdate ||
      state.owner?.deref() !== engine || lod.levels.length < 2 || lod.transition ||
      !lod.layers.test(engine.camera.layers)) return null;
  for (let p = lod; p; p = p.parent) {
    if (!p.visible) return null;
    if (p === engine.scene) break;
    if (!p.parent || p.parent.isLOD) return null;
  }
  lod.updateWorldMatrix(true, false);
  state.incompatible = false;
  state.accepts = accepts;
  try { lod.update(engine.camera); }
  finally { state.accepts = null; }
  state.held = true;
  return state;
}

// Three recomputes its active index only while multiple levels still exist.
// Return to level zero before removing far levels, including during a raw reload.
export function resetLevels(lod) {
  releaseLod(lod);
  THREE.LOD.prototype.update.call(lod, levelCamera(_at.setFromMatrixPosition(lod.matrixWorld), 0));
}

/** @internal Shared by file-backed Native and manifest LODs. Model-local thresholds scale with the live placement. */
export function driveLevels(lod, engine, scaled = false, cloneOwned = null) {
  if (!patchOn('lod-view-camera')) return;
  // the objects of the full model this LOD holds on the batch layer (holdFar counts holders: a world stand-in may hold the same ones)
  const owner = engine && new WeakRef(engine), away = new Set();
  const moveAway = o => { if (!away.has(o)) { away.add(o); holdFar(o, lod); } };
  const bringBack = () => { for (const o of away) releaseFar(o, lod); away.clear(); };
  const state = { bringBack, owner, scaled, held: false, update: null, accepts: null, incompatible: false };
  restorers.set(lod, state);
  lod.update = function (camera) {
    if (state.held && this.autoUpdate) return;
    const e = owner?.deref();
    if (e && camera !== e.camera && !scaled) return;
    // the nearest render camera (split screen) picks the level; the call itself comes once from the output camera, the others' calls stay ignored
    _at.setFromMatrixPosition(this.matrixWorld);
    const distance = e ? nearestView(renderViews(e), _at).vd : viewDistance(camera, _at);
    if (!Number.isFinite(distance)) return;
    const scale = scaled ? this.matrixWorld.getMaxScaleOnAxis() || 1 : 1;
    THREE.LOD.prototype.update.call(this, levelCamera(_at, distance / scale));
    if (this.getCurrentLevel() === 0 || (ownedLevels.has(this) && fullOwners.get(this.levels[0]?.object) !== this)) {
      bringBack();
      return;
    }
    const full = this.levels[0].object;
    full.visible = true;
    const active = this.levels[this.getCurrentLevel()].object;
    const match = pairs.get(active);
    if (!match || !state.accepts) full.traverse(moveAway);
    if (match) for (let i = 0; i < match.low.length; i++) syncPart(match.low[i], match.full[i]);
    // The managed validator visits the full hierarchy anyway. Share
    // that walk and return any partial holds if it rejects a descendant.
    if (match && state.accepts && !state.accepts(e, full, active, match, moveAway)) {
      state.incompatible = true;
      resetLevels(this);
    }
  };
  state.update = lod.update;
  lod.clone = function (recursive) {
    bringBack();
    const managed = cloneOwned?.(this);
    if (managed) return managed;
    const engine = owner?.deref(), assets = engine?.assets;
    const copy = assets && !assets._disposed && ownedLevels.has(this)
      ? cloneLevels(assets, this) : THREE.LOD.prototype.clone.call(this, recursive);
    driveLevels(copy, engine, scaled, cloneOwned);
    if (!copy.levels.length || (ownedLevels.has(copy) && fullOwners.get(copy.levels[0].object) !== copy)) return copy;
    const fullMeshes = meshesOf(copy.levels[0].object);
    for (let i = 1; i < copy.levels.length; ++i) {
      cloneLevelPair(copy.levels[i].object, fullMeshes, this.levels[i]?.object);
    }
    return copy;
  };
}

/** @internal The meshes of a tree in traversal order: LOD levels pair by this order (native assets share it) */
export const meshesOf = root => { const out = []; root.traverse(m => { if (m.isMesh) out.push(m); }); return out; };

function syncPart(low, full) {
  low.material = full.material;
  low.castShadow = full.castShadow; low.receiveShadow = full.receiveShadow;
  low.visible = full.visible; low.renderOrder = full.renderOrder; low.frustumCulled = full.frustumCulled;
}

const pose = { matrix: new THREE.Matrix4() };
/** @internal Scratch local transform including Three's pivot. Do not mutate live objects. */
export function levelMatrix(o) {
  if (!o.matrixAutoUpdate) return o.matrix;
  pose.position = o.position; pose.quaternion = o.quaternion;
  pose.scale = o.scale; pose.pivot = o.pivot;
  THREE.Object3D.prototype.updateMatrix.call(pose);
  pose.position = pose.quaternion = pose.scale = pose.pivot = null;
  return pose.matrix;
}

// A provider can deliver reduced files asynchronously. Record the complete
// level before handing it to the project, and share that snapshot across
// every reduced level. Keep no geometry alive through a retired snapshot.
/** @internal */
export function levelLayout(root) {
  const nodes = [], attributes = new WeakMap();
  let mesh = 0;
  root.traverse(o => {
    const g = o.isMesh ? o.geometry : null;
    const local = levelMatrix(o).clone();
    nodes.push({ local, children: o.children.length, slot: o.isMesh ? mesh++ : -1, geometry: g?.id });
    if (g && !attributes.has(g)) attributes.set(g, levelAttributes(g));
  });
  return { nodes, attributes, mesh };
}

/** @internal Immutable vertex inputs of a prepared detail level. */
export function levelAttributes(g) {
  const refs = [];
  for (const key of [null, ...Object.keys(g.attributes)]) {
    const attr = key === null ? g.index : g.attributes[key];
    if (attr?.isInstancedBufferAttribute || attr?.isStorageBufferAttribute ||
        attr?.data?.isInstancedInterleavedBuffer) return null;
    const data = attr?.data ?? attr;
    refs.push({ key, attr, version: data?.version, array: data?.array, count: attr?.count });
  }
  return refs;
}
/** @internal Check the complete vertex streams captured by levelAttributes, including interleaved uploads. */
export function sameLevelAttributes(g, refs) {
  if (!refs) return false;
  let count = 1;
  for (const key in g.attributes) if (Object.hasOwn(g.attributes, key)) count++;
  if (count !== refs.length) return false;
  for (const ref of refs) {
    const a = ref.key === null ? g.index : g.attributes[ref.key];
    const data = a?.data ?? a;
    if (ref.attr !== a || ref.version !== data?.version || ref.array !== data?.array || ref.count !== a?.count) return false;
  }
  return true;
}
function fullLayout(meshes) {
  let root = meshes[0];
  while (root?.parent && !root.parent.isLOD && !root.parent.isScene) root = root.parent;
  return root && levelLayout(root);
}

/** @internal A level is never hit itself. While it is on screen it hands a ray that cannot see the full mesh over to that mesh; a ray that can see it (near, or engine.rays) hits it directly, so never twice */
export function passRays(level, fullMeshes, low = meshesOf(level), source = fullLayout(fullMeshes), reduced = source && levelLayout(level)) {
  if (low.length !== fullMeshes.length) return;
  const restore = [];
  pairs.set(level, { low, full: fullMeshes, restore, source, reduced });
  low.forEach((m, j) => {
    const f = fullMeshes[j];
    syncPart(m, f);
    const original = m.raycast;
    const forward = (ray, out) => { if (level.visible && !f.layers.test(ray.layers)) f.raycast(ray, out); };
    m.raycast = forward;
    restore.push(() => { if (m.raycast === forward) m.raycast = original; delete m.userData.lodLevel; });
  });
}

/** @internal A clone can contain edits. Do not bless them as a new authored pair. */
export function cloneLevelPair(level, full, original) {
  const pair = pairs.get(original);
  passRays(level, full, meshesOf(level), pair?.source, pair?.reduced);
}

/** @internal Release forwarding and snapshots when a file provider retires a level. */
export function unpair(level) {
  const pair = pairs.get(level);
  if (!pair) return;
  for (const restore of pair.restore) restore();
  pairs.delete(level);
}

// After a dev swap, both the full and simplified copies have their final meshes.
// Never mutate the level table while the scene traversal is still visiting it.
export function refreshLevels(assets, lod) {
  const owned = ownedLevels.get(lod);
  if (!owned || owned.levels[0]?.parent !== lod) return;
  const full = owned.levels[0], meshes = meshesOf(full);
  const source = assets._levelLayout?.(full) ?? null;
  lod.animations = full.animations;
  const obsolete = [];
  for (const { object, distance } of lod.levels.slice(1)) {
    const pair = pairs.get(object);
    if (!pair || object.parent !== lod) continue;
    const low = meshesOf(object);
    if (low.length !== meshes.length) { obsolete.push({ object, distance }); continue; }
    if (meshes.some((m, i) => m !== pair.full[i] || low[i] !== pair.low[i])) {
      unpair(object);
      for (const m of low) m.userData.lodLevel = owned.levels.indexOf(object);
      passRays(object, meshes, low, source);
    } else {
      pair.source = source;
      pair.reduced = source && levelLayout(object);
      low.forEach((m, i) => syncPart(m, meshes[i]));
    }
  }
  if (!obsolete.length) return;
  // Three skips the current-level calculation once only one level remains.
  resetLevels(lod);
  for (const { object, distance } of obsolete) {
    unpair(object);
    lod.removeLevel(distance);
    owned.levels = owned.levels.filter(level => level !== object);
    assets.dropCopy(object);
  }
}

/** The level of a model that is fine at `at` metres of viewDistance and its coarsest-first order: the default table assemble() builds (size × FIRST_LENGTHS × STEP^i), the one table */
export const levelAt = (size, i) => size * FIRST_LENGTHS * STEP ** i;

/**
 * @internal The meshes a far stand-in of model `name` is made of: the coarsest level whose default switch distance is at or under `at` (a viewDistance in metres: what
 * a merged proxy is looked at from), else the full model. The same table assets.lod switches by, so a model drawn as a LOD object and as a merged stand-in shows the
 * same level at the same distance. Each part is { geometry, material, matrix } with the matrix in the model's root space (the root's own matrix left out, as
 * the caller places it); materials are the full model's, as in assemble. `level` is 0 for the full model; release() gives the copies back (each holds a lease).
 * @param {any} a the Assets instance  @param {string} name  @param {number} at  @param {number} [scale] the record's scale: sizes the table like assemble does
 * @returns {Promise<{ level: number, parts: { geometry: THREE.BufferGeometry, material: THREE.Material | THREE.Material[], matrix: THREE.Matrix4 }[], release(): void }>}
 */
export async function farParts(a, name, at, scale = 1) {
  const full = await a._bare(name, {}, 'far'), e = a.entries.get(name), copies = [full];
  const release = () => { while (copies.length) a.dropCopy(copies.pop()); };
  try {
    const urls = await lodUrls(a, name, e);
    const size = measureBox(full).getSize(new THREE.Vector3()).length() * scale, fullMeshes = meshesOf(full);
    let level = 0;
    for (let i = urls.length - 1; i >= 0 && !level; i--) if (levelAt(size, i) <= at) level = i + 1;
    let root = full;
    if (level) {
      const low = await a._bare(urls[level - 1], {}, 'lod'); copies.push(low);
      if (meshesOf(low).length === fullMeshes.length) root = low;
      else { level = 0; a.dropCopy(copies.pop()); }   // a level of another version of the model: the full one, as assemble leaves it out
    }
    const parts = [];
    const walk = (o, m, j) => {
      if (o.isMesh) parts.push({ geometry: o.geometry, material: fullMeshes[j.n++].material, matrix: m.clone() });
      for (const c of o.children) { if (c.matrixAutoUpdate) c.updateMatrix(); walk(c, new THREE.Matrix4().multiplyMatrices(m, c.matrix), j); }
    };
    walk(root, new THREE.Matrix4(), { n: 0 });
    return { level, parts, release };
  } catch (err) { release(); throw err; }
}

/**
 * The level files of a model, coarsest last: the manifest's `lods` (`assets optimize --lod`), or for a generated model the ones `bake` wrote beside its baked file
 * (index.json `lods`). A model that fell back shows another file, so its levels would not match: none
 */
async function lodUrls(a, name, e) {
  if (e?.fellBack || (e?.load && e.load.owner !== e)) return [];
  if (e?.opts.lods) return e.opts.lods;
  return a.builder(name) ? ((await bakedIndex(a))[name]?.lods ?? []).map(f => BASE + 'models/baked/' + f) : [];
}

/**
 * @internal The geometry a far stand-in draws for one level mesh (hlod's own geometry, found by the model it is a copy of): the farParts level of the model that mesh
 * belongs to, same mesh order. Null when the mesh is no part of a named model (a level the game built itself, or a game's onModel swapped the geometry) or the model has
 * no level at `at`: the caller keeps its own. held: the caller's Map name → farParts result, so one model is asked once per hlod; it gives each back (release()).
 * @param {any} a  @param {THREE.Mesh} mesh  @param {number} at viewDistance metres  @param {Map<string, any>} held
 */
export async function farGeometry(a, mesh, at, held) {
  let root = mesh, name = null;
  for (let o = mesh; o && !name; o = o.parent) { name = o.userData.modelName ?? null; root = o; }
  if (!name) return null;
  if (!held.has(name)) held.set(name, farParts(a, name, at).catch(() => null));
  const far = await held.get(name);
  if (!far?.level) return null;
  const j = meshesOf(root).indexOf(mesh), part = far.parts[j];
  return part && part.geometry !== mesh.geometry ? part.geometry : null;
}

function readDistances(d) {
  if (d === undefined) return null;
  if (!Array.isArray(d) || d.some((x, i) => !(x > 0) || (i && x <= d[i - 1]))) throw codedError('asset-lod', `assets.lod(): distances must be rising positive meters, like [40, 120] (got ${JSON.stringify(d)})`);
  return d;
}

// The full copy owns the lease. A wrapper is only a lookup path, never a second owner.
const ownedLevels = new WeakMap(), fullOwners = new WeakMap();
// THREE.LOD.copy clones each level as an ordinary Object3D. Managed levels need
// independent skeletons and a lease on the exact build the source still uses.
export function copyLevelTable(source, copy, makeLevel) {
  THREE.Object3D.prototype.copy.call(copy, source, false);
  copy.autoUpdate = source.autoUpdate;
  copy.transition = source.transition;
  for (const { object, distance, hysteresis } of source.levels) {
    copy.addLevel(makeLevel(object), distance, hysteresis);
  }
}

function cloneLevels(assets, source) {
  const copy = new THREE.LOD();
  try {
    const placement = placementOf(source.userData.lease);
    let template = source;
    if (placement) {
      // Three deep-copies userData as JSON. Runtime content handles belong
      // to the original record and may point back into its load or scene.
      const data = { ...source.userData };
      for (const key of ['lease', 'proto', 'holder', 'measure', 'colliders', 'unstatic', 'remeasure', 'refit']) delete data[key];
      template = Object.create(source, { userData: { value: data } });
    }
    copyLevelTable(template, copy, object => {
      const root = clonePlacement(object, false), rec = assets._instances.get(object);
      if (rec) {
        assets._trackCopy(root, rec.e, 'LOD clone', rec.load);
        if (rec.materialLease) {
          const meshes = meshesOf(root), slots = [];
          meshesOf(object).forEach((mesh, i) => {
            if (rec.materialSlots.has(mesh)) slots.push([meshes[i], rec.materialSlots.get(mesh)]);
          });
          const full = rec.materialLoad && { e: assets.entries.get(rec.materialLease.name), load: rec.materialLoad };
          borrowPaint(assets, root, slots, full, placementOf(rec.materialLease)?.proto);
        }
      }
      return root;
    });
    const full = copy.levels[0]?.object;
    if (placement && full && source.levels[0].object === placement.copy) {
      copy.userData.lease = protoLease(assets.engine, placement.proto, 'LOD clone', full);
    }
    rememberLevels(assets, copy, fullOwners.get(source.levels[0]?.object) === source);
    return copy;
  } catch (err) { assets.dropCopy(copy); throw err; }
}

function rememberLevels(assets, lod, hasFull = true) {
  const levels = lod.levels.map(level => level.object);
  if (hasFull && levels.length) fullOwners.set(levels[0], lod);
  ownedLevels.set(lod, { levels, assets: new WeakRef(assets), boot: !!assets._instances.get(levels[0])?.boot });
  lod.addEventListener('childremoved', detached);
  lod.removeLevel = removeLevel;
  lod.addLevel = addLevel;
}

// Three inserts before reparenting. Remove an existing row first, so the
// childremoved listener cannot mistake a new, nearer row for the old one.
function addLevel(object, distance, hysteresis) {
  if (object.parent === this) this.remove(object);
  THREE.LOD.prototype.addLevel.call(this, object, distance, hysteresis);
  const owned = ownedLevels.get(this), full = this.levels[0]?.object;
  if (fullOwners.get(full) !== this) return this;
  const assets = owned.assets.deref();
  if (!assets || assets._disposed) return this;
  const meshes = meshesOf(full);
  for (const { object: level } of this.levels.slice(1)) {
    const index = owned.levels.indexOf(level);
    if (index < 1 || pairs.has(level)) continue;
    const low = meshesOf(level);
    if (low.length !== meshes.length) continue;
    passRays(level, meshes, low, assets._levelLayout?.(full) ?? null);
    for (const mesh of low) mesh.userData.lodLevel = index;
    const rec = assets._instances.get(level);
    if (rec?.materialLease) detachPaint(rec).remove();
  }
  return this;
}

// Three splices before detaching and stops updating the active index at one
// level. Reset while the complete table is still present.
function removeLevel(distance) {
  if (!this.levels.some(level => level.distance === distance)) return false;
  resetLevels(this);
  const removed = THREE.LOD.prototype.removeLevel.call(this, distance);
  if (this.levels.length === 1) this.levels[0].object.visible = true;
  return removed;
}

function detached({ child }) {
  const owned = ownedLevels.get(this);
  if (!owned) return;
  const i = this.levels.findIndex(level => level.object === child);
  if (i >= 0) {
    // Object3D.add elsewhere bypasses removeLevel altogether.
    resetLevels(this);
    this.levels.splice(i, 1);
  } else if (!owned.levels.includes(child)) return;
  const first = this.levels[0]?.object;
  if (first) first.visible = true;
  const assets = owned.assets.deref();
  if (child === owned.levels[0] && assets && !assets._disposed) unpairLevels(assets, this, owned.levels, true);
}

export function modelRoot(root) { return ownedLevels.has(root) ? root.levels[0]?.object ?? root : root; }
export function bootCopy(assets, root) {
  return ownedLevels.get(root)?.boot ?? assets._instances.get(root)?.boot;
}

// THREE.LOD.removeLevel detaches its copy. A new parent takes responsibility
// for that copy. Levels still on the wrapper are handled by the normal traversal.
export function forgetLod(assets, object) {
  // A full level may leave before its wrapper. Break the pairing once,
  // while its load is still available to every surviving low level.
  const owner = fullOwners.get(object);
  if (owner) {
    fullOwners.delete(object);
    if (object.parent === owner) owner.remove(object);
    releaseLod(owner);
    unpairLevels(assets, owner, ownedLevels.get(owner).levels, true);
  }
  if (!object.isLOD) return;
  const lod = object;
  releaseLod(lod);
  const owned = ownedLevels.get(lod);
  if (!owned) return;
  const { levels } = owned, root = levels[0];
  ownedLevels.delete(lod);
  lod.removeEventListener('childremoved', detached);
  if (lod.removeLevel === removeLevel) delete lod.removeLevel;
  if (lod.addLevel === addLevel) delete lod.addLevel;
  const live = fullOwners.delete(root);
  if (live) unpairLevels(assets, lod, levels, false);
  const placement = placementOf(lod.userData.lease);
  // A detached level may now contain this wrapper. The enclosing tree
  // owns that level even when it has no parent itself.
  let enclosing = lod;
  while (enclosing.parent) enclosing = enclosing.parent;
  if (live && placement?.copy === root && (root.parent || root === enclosing) && root.parent !== lod) {
    root.userData.lease = lod.userData.lease;
    delete lod.userData.lease;
  }
  for (const level of levels) {
    if (level !== enclosing && !level.parent && (assets._instances.has(level) || (live && placement?.copy === level))) assets.dropCopy(level);
  }
}

/** @internal Return the previous borrow so hot swaps can delay releasing it until migration finishes. */
export function detachPaint(rec) {
  const lease = rec.materialLease;
  delete rec.materialLease;
  delete rec.materialLoad;
  delete rec.materialSlots;
  return lease;
}

// Generated prototypes are swept by drawn parts, including off-scene
// copies. File-backed ones instead need the exact load and its slots.
function borrowPaint(assets, level, slots, full, proto) {
  const rec = assets._instances.get(level), by = 'adopted LOD material';
  rec.materialSlots = new WeakMap(slots);
  rec.materialLease = full ? assets._lease(full.e, undefined, full.load, by)
    : protoLease(assets.engine, proto, by, level);
  if (full) rec.materialLoad = full.load;
}

function unpairLevels(assets, lod, levels, fullLeaving) {
  // A reparented low level is now independent. It still draws the full build's
  // materials, but must not forward raycasts to a model about to be released.
  const placement = placementOf(lod.userData.lease), proto = placement?.proto;
  const full = assets._instances.get(levels[0]) ?? proto?.from;
  for (const level of levels.slice(1)) {
    const pair = pairs.get(level), rec = assets._instances.get(level);
    if (!pair) continue;
    if ((fullLeaving || (level.parent && level.parent !== lod)) && rec && (full || proto)) {
      borrowPaint(assets, level, pair.low.map((mesh, i) => [mesh, i]), full, proto);
    }
    unpair(level);
  }
}

/**
 * Wrap one copy of a model. scale: what the copy will be scaled by, so default distances follow its size on screen. proto: the model's prototype (namedModel.js protoOf), whose measured size is read.
 * @param {any} a the Assets instance  @param {string} name  @param {THREE.Object3D} full  @returns {Promise<THREE.LOD>}
 */
export async function wrapLod(a, name, full, opts = {}) {
  // `full` is the caller's already (a lease, a clone's bones): a LOD that cannot be made gives it back, so a rejected call leaves nothing counted
  const owned = [full];
  let delivered = false;
  try {
    const lod = await assemble(a, name, owned, opts);
    if (!a._disposed) { delivered = true; return lod; }
  } catch (err) {
    if (!a._disposed) throw err;
  } finally {
    if (!delivered) for (const copy of owned) if (copy) a.dropCopy(copy);
  }
  return NEVER;
}
async function assemble(a, name, owned, { distances, hysteresis = HYSTERESIS, scale = 1, proto = null } = {}) {
  const full = owned[0], asked = readDistances(distances), e = a.entries.get(name), lod = new THREE.LOD();
  lod.name = full.name;
  Object.assign(lod.userData, { batch: false, ...(full.userData.modelName && { modelName: full.userData.modelName }) });
  lod.animations = full.animations;
  driveLevels(lod, a.engine);
  lod.addLevel(full, 0, hysteresis);
  const urls = await lodUrls(a, name, e);
  if (a._disposed) return null;
  if (DEV && !urls.length) warnOnce(coded('asset-lod', `assets.lod('${name}'): no levels for this model, so it draws in full at every distance. Run \`threedog assets optimize --lod\`; its report says when a model is skipped and why`));
  const fullMeshes = meshesOf(full);
  const source = urls.length ? a._levelLayout?.(full) ?? null : null;
  // the size is the prototype's own measurement (protoOf, the one the load distance and collision read); a model asked for by name alone has none and is measured the same way
  const size = (proto?.size ?? measureBox(full).getSize(new THREE.Vector3())).length() * scale;
  // allSettled: one level failing to load must not strand the others that did (each holds a lease)
  const got = await Promise.allSettled(urls.map(u => a._bare(u, {}, 'lod'))), failed = got.find(r => r.status === 'rejected');
  for (const result of got) if (result.status === 'fulfilled') owned.push(result.value);
  if (a._disposed) return null;
  if (failed) throw failed.reason;
  for (let i = 0; i < got.length; i++) {
    const copy = owned[i + 1];
    const low = meshesOf(copy), at = asked ? asked[i] : levelAt(size, i);
    // a level built from another version of the model, or more levels than the game gave distances: leave it out rather than draw the wrong material on it
    if (low.length !== fullMeshes.length || at === undefined) {
      if (DEV && at !== undefined) warnOnce(coded('asset-lod', `assets.lod('${name}'): ${urls[i]} has ${low.length} meshes and the model ${fullMeshes.length}, so that level is left out. Run \`threedog assets optimize --lod --force\``));
      owned[i + 1] = null;
      a.dropCopy(copy);
      continue;
    }
    for (const m of low) m.userData.lodLevel = i + 1;
    passRays(copy, fullMeshes, low, source);
    lod.addLevel(copy, at, hysteresis);
  }
  // shortcut: counts copies ever made, not live ones (a prop's clone is no counted copy of the model); enough for a one-time hint, count live ones if it misfires
  if (e) e.lodCopies = (e.lodCopies ?? 0) + 1;
  if (DEV && e?.lodCopies === MANY_COPIES) warnOnce(coded('asset-lod', `assets.lod('${name}'): ${MANY_COPIES} copies, and a LOD object is never batched, so each one is its own draw calls. Check engine.gfx.batching is not the better fit: drop lod for this model and compare describe().perf`));
  rememberLevels(a, lod);
  return lod;
}
