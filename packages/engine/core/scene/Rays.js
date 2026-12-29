// Rays: engine.rays.cast / engine.rays.pick, with the registry engine.rays.
//   engine.rays.cast(origin, direction, { far, targets: 'static' | 'all' | [objects...], filter })  -> { point, distance, normal, object, face, entry?, kind? } | null
//   engine.rays.pick(ndcX, ndcY)                         // cast from screen coordinates (-1..1)
//   hit.thing                                       // point -> thing (computed when read): { id, kind, template, definedAt, model, mesh, material, fields, edit } (core/inspect/Inspect.js thingOf)
//   engine.rays.addStatic(levelRoot)           // register static objects (builds a BVH for speed); returns a handle { remove() }
//   engine.rays.addProvider((origin, dir, far) => hit | null, { static? })   // a module merges its own hits (rigid adds rigid bodies once installed); asked when targets is 'all',
//                                                                            // and with static: true by the default 'static' cast too (world's records that are not built); never by an occluders cast
//
// By default only visible objects are hit (itself and every parent visible) and they must be in the scene; occluders: true hits only camera blockers (including hidden col_ collision meshes).
// A registered mesh is unregistered automatically when its geometry is disposed; engine.remove unregisters too.
// Terrain chunks and instanced vegetation are not registered (use engine.ground.height for ground height and vegetation.instanceAt for trees).
/** @import { Handle, Vec3Like } from '../../types/common' */
/** @import { RaycastOptions, RayHit, RayProvider } from '../../types/core' */
import * as THREE from 'three/webgpu';
import { faceNormal } from './hitNormal.js';
import { vec3 } from '../base/math.js';
import { isUnder } from '../base/util.js';
import { acceleratedRaycast, computeBoundsTree, ObjectBVH } from 'three-mesh-bvh';
import { thingOf } from '../inspect/Inspect.js';
import { RESERVED_LAYERS } from '../../render/layers.js';
import { notePatch, patchOn } from './threePatches.js';

// No three.js prototype is changed: a registered static mesh gets its own BVH and its own raycast (an own property on that mesh), so the engine's
// rays are fast and the game's own Raycaster stays plain three.js. A game that wants BVH page-wide writes three-mesh-bvh's three documented lines.
// Those two writes on the game's objects are a change to three like any other, so they are listed (threePatches 'ray-bvh') and undone:
// the last registration of a mesh going (remove, forget, geometry dispose, engine.dispose) gives it back the raycast it had, and a
// boundsTree Rays built is dropped once no registered mesh uses that geometry. A boundsTree the game (or another library) built stays theirs.
// Module-level, not per engine: two engines may register one mesh, and only the last one leaving may put it back.
const PATCH = 'ray-bvh';
/** mesh -> { users, own, prev }: own / prev is the raycast as it was (an own property or the class's) @type {Map<THREE.Object3D, any>} */
const fast = new Map();
/** geometry -> { users, tree }: only the trees Rays built @type {Map<THREE.BufferGeometry, any>} */
const built = new Map();
function accelerate(m) {
  const f = fast.get(m); if (f) { f.users++; return; }
  if (!patchOn(PATCH)) return;
  const g = m.geometry;
  if (!plainMesh(m) || m.raycast !== THREE.Mesh.prototype.raycast) return;
  // An indirect tree leaves both indexed and non-indexed geometry intact.
  if (!g.boundsTree && triangles(g) >= BVH_MIN) {
    computeBoundsTree.call(g, { indirect: true });
    built.set(g, { users: 0, tree: g.boundsTree });
  }
  const b = built.get(g); if (b) b.users++;
  // a game's own raycast override wins: only the class's own method is replaced
  if (g.boundsTree) {
    fast.set(m, { users: 1, own: Object.hasOwn(m, 'raycast'), prev: m.raycast, geometry: g });
    m.raycast = acceleratedRaycast;
  }
}
function decelerate(m, g, all = false) {
  const f = fast.get(m); if (!f || (--f.users > 0 && !all)) return;
  fast.delete(m);
  // a raycast the game wrote since is the game's: left alone
  if (f.prev && m.raycast === acceleratedRaycast) { if (f.own) m.raycast = f.prev; else delete m.raycast; }
  const b = built.get(g);
  if (b && --b.users <= 0) { built.delete(g); if (g.boundsTree === b.tree) g.boundsTree = null; }
}
notePatch(PATCH, 'geometry.boundsTree (three-mesh-bvh) and an own mesh.raycast = acceleratedRaycast on each mesh of 256+ triangles registered with engine.rays.addStatic; its last registration going gives the raycast back and drops a boundsTree Rays built (core/scene/Rays.js)',
  () => { for (const [m, f] of [...fast]) decelerate(m, f.geometry, true); },
  { scope: 'objects in the scene', lost: 'engine.rays.cast tests every triangle of a large static mesh: the same hits, slower' });

// Meshes under this many triangles get no BVH (blocky buildings etc.: the per-triangle check is faster)
const BVH_MIN = 256;
const OBJECT_MIN = 128;

// Use the library's world index only for stationary leaves. Gather candidates
// before invoking callbacks so nested pick/cast stays outside shapecast.
// Only an ordinary, unmodified mesh has its complete extent in geometry.boundingSphere.
// Let Three handle instances, skins, morphs and author raycasts with their own bounds.
function plainMesh(m) {
  return !m.isInstancedMesh && !m.isBatchedMesh && !m.isSkinnedMesh && !m.morphTargetInfluences?.length &&
    (m.raycast === THREE.Mesh.prototype.raycast || m.raycast === acceleratedRaycast);
}

function partition(statics) {
  if (statics.size < OBJECT_MIN) return null;
  const fixed = [], others = new Map();
  for (const [m, s] of statics) {
    if (s.fixed === s.refs && m.geometry === s.geometry && !m.children.length && plainMesh(m)) fixed.push(m);
    else others.set(m, s);
  }
  if (fixed.length < OBJECT_MIN || others.size > fixed.length) return null;
  for (const m of fixed) m.updateWorldMatrix(true, false);
  return { tree: new ObjectBVH(fixed), others };
}

function candidates(index, ray, far, statics) {
  const list = Array.from(index.others.values());
  const point = new THREE.Vector3();
  index.tree.shapecast({
    intersectsBounds: box => box.containsPoint(ray.origin) ||
      (ray.intersectBox(box, point) !== null && point.distanceToSquared(ray.origin) <= far * far),
    intersectsObject: m => { list.push(statics.get(m)); },
  });
  // Preserve tie-breaking and filter order across fixed and editable targets.
  return list.sort((a, b) => a.order - b.order);
}
const triangles = g => (g.index ? g.index.count : g.attributes.position.count) / 3;
const _v = new THREE.Vector3(), _d = new THREE.Vector3(), _ndc = new THREE.Vector2(), _sph = new THREE.Sphere();

/** Cheap broadphase per static: does the ray pass the mesh's world bounding sphere within far? (the same test Mesh.raycast starts with, done before the parent walk) */
// Ordinary registrations deliberately stay editable between two calls.
function mayHit(ray, m, far) {
  const g = m.geometry;
  if (!g.boundingSphere) g.computeBoundingSphere();
  _sph.copy(g.boundingSphere).applyMatrix4(m.matrixWorld);
  if (!ray.intersectsSphere(_sph)) return false;
  return far === Infinity || ray.origin.distanceTo(_sph.center) - _sph.radius <= far;
}

/** engine.rays is the ray registry (engine.rays.cast hits whatever is registered here). */
export class Rays {
  /** @internal */
  constructor(engine) {
    /** @internal */ this.engine = engine;
    /** @internal { fn, static } in the order added */ this.providers = [];
    /** @internal how many providers have static: true (the default cast checks this, not the list) */ this._staticProviders = 0;
    /** @internal the tick the statics' world matrices were last brought up to date; -1 = refresh at the next ray (a registration, a new frame) */ this.fresh = -1;
    /** @internal @type {Map<THREE.Object3D, { mesh: any, refs: number, occ: number, fixed: number, geometry: any, order: number, onDispose: () => void }>} */
    this._statics = new Map();
    /** Registered meshes and reference counts. @type {Map<THREE.Object3D, { refs: number, occ: number }>} @experimental */
    this.statics = this._statics;
    /** @internal */ this._index = undefined;
    /** @internal */ this._order = 0;
    /** The three.js Raycaster (firstHitOnly is on) @type {any} @experimental */
    this.ray = new THREE.Raycaster();
    this.ray.firstHitOnly = true;       // only the nearest hit per mesh (faster with a BVH)
    this.ray.layers.enable(RESERVED_LAYERS.batched);   // originals drawn through engine.gfx.batching sit here and must still be hit
    /** @internal reusable scratch array for m.raycast */ this._hits = [];
    /** @internal re-entrancy guard for _hits */ this._hitsBusy = false;
    /** @internal reusable provider origin/dir vectors (keeps _v / _d and multi-provider calls isolated without per-cast clone) */
    this._po = new THREE.Vector3(); this._pd = new THREE.Vector3(); this._so = new THREE.Vector3(); this._sd = new THREE.Vector3();
  }
  /**
   * Register a static object and its meshes (or an array). Plain meshes with 256+ triangles can get a BVH. Instanced, batched and skinned meshes use Three's own raycast, including instanceId or batchId. After changing instance matrices or poses, update bounds as for Three. Set occluder: true also blocks the camera. Returns a handle { remove() }. Matrices are read once per tick and frame: a registered mesh moved between two rays of one step needs updateMatrixWorld() first.
   * Only visible objects are hit. Something that is merely not drawn is still hit: batched originals, far hlod originals and the full model of a far assets.lod sit on a reserved layer, with their visible true.
   * For many fixed buildings, fixed: true permits a shared spatial index. Keep geometry and world transforms fixed until remove(), then register again after editing. Visibility and filters stay live.
   * Unregisters automatically on geometry dispose or engine.remove.
   * @param {THREE.Object3D | THREE.Object3D[]} obj
   * @param {{ occluder?: boolean, fixed?: boolean }} [opts]
   * @returns {Handle}
   * @example engine.rays.addStatic(house, { occluder: true });
   */
  addStatic(obj, opts = {}) {
    const { occluder = false, fixed = false } = opts;
    const added = [];
    this.fresh = -1;
    for (const o of [].concat(obj)) o.traverse(m => {
      if (!m.isMesh || m.userData.lodLevel || !m.geometry?.attributes?.position || this._proxy(m)) return;   // a low level stands in on screen only: rays use the full model
      let s = this._statics.get(m);
      if (!s) {
        s = { mesh: m, refs: 0, occ: 0, fixed: 0, order: this._order++, geometry: m.geometry, onDispose: () => m.geometry === s.geometry ? this._drop(m) : this._rebind(m, s) };
        m.geometry.addEventListener('dispose', s.onDispose);
        if (m.isInstancedMesh || m.isBatchedMesh) m.addEventListener('dispose', s.onDispose);
        accelerate(m);
      }
      s.refs++; if (fixed) s.fixed++; if (occluder) s.occ++;
      this._statics.set(m, s); added.push([m, s]);
      if (s.fixed) this._index = undefined;
      else this._index?.others.set(m, s);
    });
    return { remove: () => {
      for (const [m, mine] of added.splice(0)) {
        const s = this._statics.get(m); if (s !== mine) continue;   // forgotten, or registered again since: that count is not this handle's
        if (s.fixed) this._index = undefined;
        s.refs--; if (fixed) s.fixed--; if (occluder) s.occ--;
        if (s.refs <= 0) this._drop(m);
      }
    } };
  }
  /** Unregister every mesh under the object (engine.remove calls this) @param {THREE.Object3D} obj @internal */
  forget(obj) { if (!this._statics.size) return; obj.traverse(m => this._drop(m)); }
  /** @internal The mesh got another geometry (mesh.geometry = ...) and the old one was disposed: the mesh stays registered, and now follows the new one (listener and BVH) */
  _proxy(m) { return m.isInstancedMesh && this.engine.gfx?.batching?.byMesh?.has(m); }
  /** @internal */
  _rebind(m, s) {
    if (s.fixed) this._index = undefined;
    if (!m.geometry?.attributes?.position) { this._drop(m); return false; }
    s.geometry.removeEventListener('dispose', s.onDispose);
    decelerate(m, s.geometry);
    s.geometry = m.geometry;
    s.geometry.addEventListener('dispose', s.onDispose);
    accelerate(m);
    return true;
  }
  /** @internal */
  _drop(m) {
    const s = this._statics.get(m); if (!s) return;
    s.geometry.removeEventListener('dispose', s.onDispose);
    if (m.isInstancedMesh || m.isBatchedMesh) m.removeEventListener('dispose', s.onDispose);
    if (s.fixed) this._index = undefined;
    else this._index?.others.delete(m);
    this._statics.delete(m);
    decelerate(m, s.geometry);
  }
  /** @internal Clear all registrations (called by engine.dispose) */
  dispose() { for (const m of [...this._statics.keys()]) this._drop(m); this.providers = []; this._staticProviders = 0; }
  /**
   * A module merges its own hits (rigid adds rigid bodies). Asked when targets is 'all'; with static: true also by the default 'static' cast, for hits that stand
   * for static things (world's records that have no model built: what a player can hit must not depend on what is loaded). An occluders cast asks none: a camera
   * blocker is something drawn. Returns a handle { remove() }
   * @param {RayProvider} fn @param {{ static?: boolean }} [opts] @returns {Handle} @experimental
   */
  addProvider(fn, opts = {}) {
    const p = { fn, static: !!opts.static };
    this.providers.push(p); this._staticProviders += p.static ? 1 : 0;
    return { remove: () => { if (!this.providers.includes(p)) return; this.providers = this.providers.filter(x => x !== p); this._staticProviders -= p.static ? 1 : 0; } };
  }
  /**
   * Cast a ray from origin along dir and return the nearest hit or null (same as engine.rays.cast).
   * @param {Vec3Like} origin
   * @param {Vec3Like} dir
   * @param {RaycastOptions} [opts]
   * @returns {RayHit | null}
   */
  cast(origin, dir, opts = {}) {
    const { far = Infinity, targets = 'static', filter = null, occluders = false } = opts;
    const reentrant = this._hitsBusy;
    const o = vec3(origin, reentrant ? new THREE.Vector3() : _v);
    const d = vec3(dir, reentrant ? new THREE.Vector3() : _d).normalize();
    const caster = reentrant ? new THREE.Raycaster() : this.ray;
    if (reentrant) caster.layers.mask = this.ray.layers.mask;
    caster.set(o, d); caster.near = 0; caster.far = far;
    return this._cast(caster.ray.origin, caster.ray.direction, far, targets, filter, occluders, caster);
  }
  /**
   * Cast from screen coordinates (-1..1) through the camera (same as engine.rays.pick).
   * @param {number} ndcX
   * @param {number} ndcY
   * @param {RaycastOptions} [opts]
   * @returns {RayHit | null}
   */
  pick(ndcX, ndcY, opts = {}) {
    const { far = Infinity, targets = 'static', filter = null, occluders = false } = opts;
    const reentrant = this._hitsBusy;
    const caster = reentrant ? new THREE.Raycaster() : this.ray;
    this.engine.camera.updateWorldMatrix(true, false);   // moved in this step: the matrix is only refreshed by the render
    if (reentrant) caster.layers.mask = this.ray.layers.mask;
    caster.setFromCamera(_ndc.set(ndcX, ndcY), this.engine.camera);
    caster.near = 0; caster.far = far;
    return this._cast(caster.ray.origin, caster.ray.direction, far, targets, filter, occluders, caster);
  }

  /** @internal */
  _cast(o, d, far, targets, filter, occluders, caster = this.ray) {
    const scene = this.engine.scene;
    const hits = this._hitsBusy ? [] : this._hits;
    if (hits === this._hits) this._hitsBusy = true;
    const reentrant = caster !== this.ray;
    let best = null, bestRaw = null, hasBest = false, limit = far;
    const takeHit = h => {
      if (!h || h.distance > far || (hasBest && h.distance >= limit)) return false;
      if (filter && !filter(h)) return false;
      best = h; bestRaw = null; hasBest = true; limit = h.distance; caster.far = limit;
      return true;
    };
    try {
      if (Array.isArray(targets)) {
        for (const t of targets) t.updateWorldMatrix(true, true);
        caster.firstHitOnly = false;
        try {
          for (const h of caster.intersectObjects(targets, true)) {
            const m = h.object;
            // Explicit targets need not be in the scene. Camera blockers are registered independently of visibility.
            if (this._proxy(m) || (occluders ? !this._statics.get(m)?.occ || m.userData.lodLevel : !shown(m))) continue;
            if (h.distance > far || (hasBest && h.distance >= limit)) break;
            if (!filter) { bestRaw = h; hasBest = true; limit = h.distance; break; }
            if (takeHit(toHit(h, this.engine))) break;
          }
        } finally { caster.firstHitOnly = true; }
      } else {
        const ray = caster.ray, tick = this.engine.time.tick, amb = this.engine.time._amb;
        // matrices are refreshed by the render, and a fixed step runs before it: what moved or was added since would answer from where it was.
        // Once per tick or frozen ambient step, not per ray: a static moved between two rays of one step needs updateMatrixWorld() on it first (docs/api/rays.md)
        if (this._index === undefined) this._index = partition(this._statics);
        const index = this._index;
        if (this.fresh !== tick || this._freshAmb !== amb) {
          this.fresh = tick; this._freshAmb = amb;
          for (const m of (index?.others ?? this._statics).keys()) m.updateWorldMatrix(true, false);
        }
        caster.firstHitOnly = !filter;   // BVH keeps one hit per mesh: a filter running after that would lose the hit it accepts behind the one it refuses
        try {
          for (const s of (index ? candidates(index, ray, far, this._statics) : this._statics.values())) {
            const m = s.mesh;
            if (index && this._statics.get(m) !== s) continue;
            if (occluders && !s.occ) continue;   // first: a camera ray then pays one flag check for every mesh that is no blocker
            if (m.geometry !== s.geometry && !this._rebind(m, s)) continue;
            if (plainMesh(m) && !mayHit(ray, m, limit)) continue;   // most statics are nowhere near the ray: skip them before walking parents
            if (occluders ? !isUnder(m, scene) : !shown(m, scene)) continue;
            if (!m.layers.test(caster.layers)) continue;
            hits.length = 0; m.raycast(caster, hits);
            for (let i = 0; i < hits.length; i++) {
              const h = hits[i];
              if (h.distance > far || (hasBest && h.distance >= limit)) continue;
              if (!filter) { bestRaw = h; best = null; hasBest = true; limit = h.distance; caster.far = limit; }
              else takeHit(toHit(h, this.engine));
            }
          }
        } finally { caster.firstHitOnly = true; }
        if (!occluders && this.providers.length && (targets === 'all' || this._staticProviders > 0)) {
          const so = reentrant ? new THREE.Vector3().copy(o) : this._so.copy(o);
          const sd = reentrant ? new THREE.Vector3().copy(d) : this._sd.copy(d);
          const po = reentrant ? new THREE.Vector3() : this._po;
          const pd = reentrant ? new THREE.Vector3() : this._pd;
          // Registration appends and removal replaces the list. Keep this cast's original bounds.
          const providers = this.providers;
          for (let i = 0, n = providers.length; i < n; i++) {
            const p = providers[i];
            if (providers !== this.providers && !this.providers.includes(p)) continue;
            if (targets !== 'all' && !p.static) continue;
            po.copy(so); pd.copy(sd);
            takeHit(p.fn(po, pd, limit));
          }
        }
      }
    } finally {
      hits.length = 0;
      if (hits === this._hits) this._hitsBusy = false;
    }
    if (bestRaw) return toHit(bestRaw, this.engine);
    if (best && !(best instanceof HitResult)) {
      const wrapped = Object.assign(new HitResult(), best);
      wrapped[_hitEngine] = this.engine;
      return wrapped;
    }
    return best;
  }
}

const _hitEngine = Symbol('hitEngine');
/** Raycast hit wrapper: fixed prototype getter for lazy hit.thing avoids per-hit Object.defineProperty */
class HitResult {
  get thing() { return thingOf(this[_hitEngine], this.object, this); }
}

// Shown: itself and all parents visible; with a scene given it must also be in that scene
function shown(o, scene) {
  if (o.userData.lodLevel) return false;   // a low level of a THREE.LOD (assetLod.js) stands in on screen only: the full model answers for it
  for (let p = o; p; p = p.parent) { if (!p.visible) return false; if (p === scene) return true; }
  return !scene;
}
/** three's hit as it came (instanceId, batchId, uv stay on it), with the normal in the world: an instance has a matrix of its own, and an uneven scale needs the normal matrix */
function toHit(h, engine) {
  const normal = faceNormal(h);
  const hit = Object.assign(new HitResult(), h);
  hit.normal = normal;
  hit[_hitEngine] = engine;
  return hit;
}

export const handRolled = [{ kind: 'picking', docRef: 'recipes/15-combat.md', seen: 'a pointer-to-object raycast of its own', use: 'engine.rays.pick(x, y), or engine.rays.cast / engine.rays: colliders and moving things are in the same query', quiet: /\b(engine|e|eng|ctx)\.(rays|raycast|pick)\b/, code: /\.setFromCamera\s*\(/ }];
