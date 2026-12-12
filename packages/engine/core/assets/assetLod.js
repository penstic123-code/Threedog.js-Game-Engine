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
import { measureBox } from './namedModel.js';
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
  return c.isOrthographicCamera ? null : Math.tan(c.fov * Math.PI / 360) / (c.zoom * TAN_REF);
}

/**
 * @internal Distance from the camera to a world point, as the reference lens would see it (see above). LOD thresholds in metres compare against this.
 * Orthographic: everything is drawn at one size whatever its distance, set by the view box, so the answer is the same for every point: the distance at which
 * the reference lens shows a view as tall as the box ((top - bottom) / 2 / zoom over tan 25°). A caller looping over many points passes scale = lensScale(camera) once.
 * @param {THREE.Camera} camera  @param {THREE.Vector3} point world position  @param {number | null} [scale] lensScale(camera), if already known
 */
export function viewDistance(camera, point, scale = lensScale(camera)) {
  const c = /** @type {any} */ (camera);
  if (c.isOrthographicCamera) return (c.top - c.bottom) / (2 * c.zoom) / TAN_REF;
  return _eye.setFromMatrixPosition(camera.matrixWorld).distanceTo(point) * scale;
}
const _eye = new THREE.Vector3(), _at = new THREE.Vector3();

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
  return viewSet(engine.cameras.renderCameras(), v);
}

/**
 * The level follows what the players see, by viewDistance (the same metres at any lens) from the nearest render camera (split screen). Why only the engine camera calls: WebGPURenderer walks the scene again for each shadow map and calls lod.update with the shadow camera, which stands far
 * off, so every model ended the frame on its lowest level (measured on real WebGPU: main camera level 0, shadow camera level 2). Shadows were always the coarsest,
 * getCurrentLevel() lied, and hysteresis, which reads visible, stopped working. WebGLRenderer's shadow pass does not do this, so the two now agree.
 * three hides level 0 with visible = false, which rays obey, so that is undone here and the model moves to the batch layer. Layers are per object, not inherited, hence
 * the walk; it runs every far frame so that something the game hangs on the model while far goes with it, and costs no more than the walk three now does anyway.
 * clone: the copy would inherit far masks with no record of what they were, and draw nothing when near, so the masks go home first; the next update moves them again.
 */
function driveLevels(lod, engine) {
  if (!patchOn('lod-view-camera')) return;
  // the objects of the full model this LOD holds on the batch layer (holdFar counts holders: a world stand-in may hold the same ones)
  const pick = lod.update, away = new Set();
  const moveAway = o => { if (!away.has(o)) { away.add(o); holdFar(o, lod); } };
  const bringBack = () => { for (const o of away) releaseFar(o, lod); away.clear(); };
  // three measures metres / zoom; a stand-in camera whose zoom folds the lens in makes three's own switching (levels, hysteresis) go by viewDistance.
  // Orthographic has no factor: the stand-in's zoom is then this model's distance over its viewDistance, which three divides back out
  const view = { matrixWorld: null, zoom: 1 };
  lod.update = function (camera) {
    if (camera !== engine.camera) return;
    // the nearest render camera (split screen) picks the level; the call itself comes once from the output camera, the others' calls stay ignored
    _at.setFromMatrixPosition(this.matrixWorld);
    const { view: v, vd } = nearestView(renderViews(engine), _at);
    if (!v) return;
    view.matrixWorld = v.cam.matrixWorld;
    if (v.s) view.zoom = 1 / v.s;
    else view.zoom = Math.max(1e-6, _eye.setFromMatrixPosition(v.cam.matrixWorld).distanceTo(_at)) / vd;
    pick.call(this, view);
    if (this.getCurrentLevel() === 0) { bringBack(); return; }
    const full = this.levels[0].object;
    full.visible = true;
    full.traverse(moveAway);
  };
  lod.clone = function (recursive) {
    bringBack();
    const copy = THREE.LOD.prototype.clone.call(this, recursive), fullMeshes = meshesOf(copy.levels[0].object);
    driveLevels(copy, engine);
    for (const { object } of copy.levels.slice(1)) passRays(object, fullMeshes);
    return copy;
  };
}

/** @internal The meshes of a tree in traversal order: LOD levels pair by this order (native assets share it) */
export const meshesOf = root => { const out = []; root.traverse(m => { if (m.isMesh) out.push(m); }); return out; };

/** A level is never hit itself. While it is on screen it hands a ray that cannot see the full mesh over to that mesh; a ray that can see it (near, or engine.rays) hits it directly, so never twice */
function passRays(level, fullMeshes) {
  meshesOf(level).forEach((m, j) => {
    const f = fullMeshes[j];
    m.raycast = (ray, out) => { if (level.visible && !f.layers.test(ray.layers)) f.raycast(ray, out); };
  });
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
  const release = () => { for (const c of copies) a.dropCopy(c); };
  try {
    const urls = await lodUrls(a, name, e);
    const size = measureBox(full).getSize(new THREE.Vector3()).length() * scale, fullMeshes = meshesOf(full);
    let level = 0;
    for (let i = urls.length - 1; i >= 0 && !level; i--) if (levelAt(size, i) <= at) level = i + 1;
    let root = full;
    if (level) {
      const low = await a._bare(urls[level - 1], {}, 'lod'); copies.push(low);
      if (meshesOf(low).length === fullMeshes.length) root = low; else level = 0;   // a level of another version of the model: the full one, as assemble leaves it out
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
  if (e?.load && e.load.owner !== e) return [];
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

/**
 * Wrap one copy of a model. scale: what the copy will be scaled by, so default distances follow its size on screen. proto: the model's prototype (namedModel.js protoOf), whose measured size is read.
 * @param {any} a the Assets instance  @param {string} name  @param {THREE.Object3D} full  @returns {Promise<THREE.LOD>}
 */
export async function wrapLod(a, name, full, opts = {}) {
  // `full` is the caller's already (a lease, a clone's bones): a LOD that cannot be made gives it back, so a rejected call leaves nothing counted
  try { return await assemble(a, name, full, opts); } catch (err) { a.dropCopy(full); throw err; }
}
async function assemble(a, name, full, { distances, hysteresis = HYSTERESIS, scale = 1, proto = null } = {}) {
  const asked = readDistances(distances), e = a.entries.get(name), lod = new THREE.LOD();
  lod.name = full.name;
  Object.assign(lod.userData, { batch: false, ...(full.userData.modelName && { modelName: full.userData.modelName }) });
  lod.animations = full.animations;
  driveLevels(lod, a.engine);
  lod.addLevel(full, 0, hysteresis);
  const urls = await lodUrls(a, name, e);
  if (DEV && !urls.length) warnOnce(coded('asset-lod', `assets.lod('${name}'): no levels for this model, so it draws in full at every distance. Run \`threedog assets optimize --lod\`; its report says when a model is skipped and why`));
  // shortcut: counts copies ever made, not live ones (a prop's clone is no counted copy of the model); enough for a one-time hint, count live ones if it misfires
  if (e) e.lodCopies = (e.lodCopies ?? 0) + 1;
  if (DEV && e?.lodCopies === MANY_COPIES) warnOnce(coded('asset-lod', `assets.lod('${name}'): ${MANY_COPIES} copies, and a LOD object is never batched, so each one is its own draw calls. Check engine.gfx.batching is not the better fit: drop lod for this model and compare describe().perf`));
  const fullMeshes = meshesOf(full);
  // the size is the prototype's own measurement (protoOf, the one the load distance and collision read); a model asked for by name alone has none and is measured the same way
  const size = (proto?.size ?? measureBox(full).getSize(new THREE.Vector3())).length() * scale;
  // allSettled: one level failing to load must not strand the others that did (each holds a lease)
  const got = await Promise.allSettled(urls.map(u => a._bare(u, {}, 'lod'))), failed = got.find(r => r.status === 'rejected');
  if (failed) { for (const r of got) if (r.status === 'fulfilled') a.dropCopy(r.value); throw failed.reason; }
  const copies = got.map(r => r.value);   // bare: a level is part of the LOD, which is what gets the onModel setup
  copies.forEach((copy, i) => {
    const low = meshesOf(copy), at = asked ? asked[i] : levelAt(size, i);
    // a level built from another version of the model, or more levels than the game gave distances: leave it out rather than draw the wrong material on it
    if (low.length !== fullMeshes.length || at === undefined) {
      if (DEV && at !== undefined) warnOnce(coded('asset-lod', `assets.lod('${name}'): ${urls[i]} has ${low.length} meshes and the model ${fullMeshes.length}, so that level is left out. Run \`threedog assets optimize --lod --force\``));
      a.forget(copy);
      return;
    }
    low.forEach((m, j) => {
      const f = fullMeshes[j];
      m.material = f.material; m.castShadow = f.castShadow; m.receiveShadow = f.receiveShadow;
      m.userData.lodLevel = i + 1;
    });
    passRays(copy, fullMeshes);
    lod.addLevel(copy, at, hysteresis);
  });
  return lod;
}
