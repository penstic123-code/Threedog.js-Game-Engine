// The collider registry and its queries (engine.colliders): characters are upright cylinders, trees/rocks are circles, houses etc. are rotated rectangles.
// Upright shapes live in a grid (whole map, tens of thousands of trees are fine); tilted boxes and balls are held by Rapier (rigid() attaches itself as `solids`).
// Every query (walkable, lineClear, sweep, overlap) answers from both, so it does not matter where the asker stands.
// Once installed: engine.colliders (real physics is another module, rigid() → engine.rigid).
// Positions are always a single argument (Vector3 / Object3D / [x, y, z] / { x, z }); sizes go in the options object:
//   const h = engine.colliders.add({ shape: 'box', position: house, size: [6, 6, 4], rotation: 0.3 });   h.remove();
import { Box3, Vector3 } from 'three/webgpu';
import { xzOf, yOf, vec3 } from '../../core/base/math.js';
import { surfaceOr } from '../../core/scene/ground.js';

import { readParams, keysSchema } from '../../core/base/params.js';
import { climbable, PATH_SLOPE_MARGIN } from '../../core/scene/movement.js';
import { CollisionGrid, gridBlocks, bodyHits, passesThrough, passesOf } from './grid.js';
import { segHitsCollider, segHitsCylinder, SPAN } from '../../core/base/sweep.js';
import { codedError } from '../../core/base/errorHints.js';

const SHAPES = ['circle', 'box', 'segment', 'ball', 'field'];
const CIRCLE_KEYS = keysSchema(['shape', 'position', 'radius', 'height', 'occluder', 'layer']), BOX_KEYS = keysSchema(['shape', 'position', 'size', 'rotation', 'y', 'occluder', 'layer', 'friction', 'rays']);
const SEG_KEYS = keysSchema(['shape', 'position', 'to', 'thickness', 'height', 'y', 'occluder', 'layer']), BLOCK_KEYS = keysSchema(['shape', 'fn', 'bounds']), BALL_KEYS = keysSchema(['shape', 'position', 'radius', 'friction']);

/** A collider's layer option: one name, or undefined for "stops every mover" */
function layerOf(where, v) {
  if (v === undefined || (typeof v === 'string' && v)) return v;
  throw codedError('collision-misuse', `${where}: layer is one name, e.g. { layer: 'gate' } (movers with passes: ['gate'] go through it, every other mover is stopped); got ${JSON.stringify(v)}`, TypeError);
}

export class Colliders {
  /**
   * The steepest walkable slope is not an option here: it is engine.control.movement.maxSlope (core/scene/movement.js climbable), one for every mover and path. canopyHeight: a camera above this height is not blocked by trees
   * cameraPad: camera margin from obstacles; cameraMin: closest camera distance; walkableWaterMargin: how far above the water surface counts as walkable
   * cameraOcclusion: what camera occlusion tests: 'both' (default) | 'colliders' circles and boxes only | 'meshes' only meshes registered as camera blockers (level buildings, col_ meshes,
   * engine.rays.addStatic(mesh, { occluder: true })). Why both: a collider is a footprint for walkers, so a crown or an eave above it never stopped the arm, and a registered mesh was ignored
   * unless the game also found this option. The ray skips every mesh that is no blocker on one flag check, so 'both' costs only for the blockers
   */
  constructor(engine, { canopyHeight = 5, cameraPad = 0.5, cameraMin = 1.5, walkableWaterMargin = 0.2, cameraOcclusion = 'both' } = {}) {
    this.engine = engine;
    Object.assign(this, { canopyHeight, cameraPad, cameraMin, walkableWaterMargin, cameraOcclusion });
    // Sets, not arrays: they keep insertion order (forEachStatic and every consumer see colliders in the order added) and delete in O(1),
    // where an array filter per remove made unloading n colliders O(n^2)
    /** manually added circle colliders {x, z, r, h} @type {Set<any>} */ this._circles = new Set();
    /** rectangles {x, z, hw, hd, rot, h} @type {Set<any>} */ this._boxes = new Set();
    /** @internal the physics module (rigid attaches itself): holds tilted boxes and balls, answers the Rapier half of sweep / overlap / lineClear. null = no tilted shapes */
    this.solids = null;
    this._grid = new CollisionGrid();   // grid index: resolve / camera look only nearby instead of scanning all (circles / boxes change only via add)
    this._blocked = [];   // addBlocked fields {fn, bounds}; empty = zero cost
    /** @internal */ this.blockedVersion = 0;   // +1 on addBlocked / remove: async paths re-sample their cached ground rasters
    /** @internal */ this.version = 0;   // +1 on every static collider add/remove; the physics module syncs on it
    this._onGroundCircle = (cx, cz, r) => this._pushCircle(this._rPos, cx, cz, r, this._rRad);   // built once: ground.forEachCollider callback
    this._camS = { from: null, to: null, ux: 0, uz: 0, len: 0, len3: 0, pad: 0, want: 0, best: 0 };   // cameraDistance scratch for its callbacks
    this._onCamCircle = (a, b, c) => this._camCircle(a, b, c);
    this._camFloor = (x, z) => this.engine.ground.height(x, z, this._camS.from.y);   // the ground a collider without its own y stands on, seen from the head's floor
    this._gb = { x: 0, z: 0, radius: 0, hit: false };   // _groundBlocks scratch: it runs in the inner loop of A*
    this._onBlockCircle = (cx, cz, r) => { const G = this._gb; if (Math.hypot(G.x - cx, G.z - cz) < G.radius + r) G.hit = true; };
  }
  /** @internal Iterate all manually added static colliders (for the physics module): fn('box' | 'circle', data) */
  forEachStatic(fn) { for (const b of this._boxes) fn('box', b); for (const c of this._circles) fn('circle', c); }
  /**
   * @internal Keep an outside copy of the static colliders (boxes and circles) in step, e.g. physics colliders or navmesh obstacles. add(type, data) builds the
   * copy of one collider and returns it; remove(piece, data) drops one. where(data, had) (optional) says whether a collider belongs in the copy (had = it is there now, for a keep margin);
   * sync(stamp) does the work only when `version` moved or the caller's stamp changed (the outside area `where` reads moved) since the last sync, then adds
   * what is new (in forEachStatic order) and removes what is gone; returns whether anything was compared. clear() forgets every piece without calling
   * remove (the outside world they lived in was thrown away) so the next sync builds all again; clear(true) calls remove on each (this collision module is leaving, the
   * outside world stays).
   * Why one shared mirror: nav and rigid each had their own copy of this diff, and the two copies drifted (one checked readiness, the other a version
   * field of its own); a third consumer would copy it a third time.
   * @param {{ add: (type: 'box' | 'circle', data: any) => any, remove: (piece: any, data: any) => void }} fns
   */
  mirror({ add, remove, where }) {
    const pieces = new Map(), col = this;
    const seen = new Set();
    let version = -1, stamp = 0;
    return {
      sync(at = 0) {
        if (col.version === version && at === stamp) return false;
        version = col.version; stamp = at; seen.clear();
        col.forEachStatic((type, o) => { if (where && !where(o, pieces.has(o))) return; seen.add(o); if (!pieces.has(o)) pieces.set(o, add(type, o)); });
        for (const [o, p] of pieces) if (!seen.has(o)) { pieces.delete(o); remove(p, o); }
        seen.clear();
        return true;
      },
      clear(drop = false) { if (drop) for (const [o, p] of pieces) remove(p, o); pieces.clear(); version = -1; },
      get size() { return pieces.size; },
    };
  }

  /**
   * The one way to register a collider; returns a handle { remove() }. `shape` picks the form, `position` is the position (Vector3 / Object3D / [x, y, z] / { x, z }).
   *   'circle'  { position, radius = 0.5, height = 6 }                        upright cylinder (pillar, statue, campfire); stands on the ground, stops walkers on every floor
   *   'box'     { position, size = [2, 6, 2], rotation = 0, y }               a box: rotation a number = about Y (upright, a house or fence); [x, y, z] radians or a quaternion = tilted.
   *                                                                     y is the bottom height (omit: sits on the ground; set it for walls on platforms in levels)
   *   'segment' { position, to, thickness = 0.3, height = 6, y }              a thin wall from `position` to `to` (an upright box; a gap between two segments is a gate)
   *   'ball'    { position, radius, friction }                                a sphere (tilted class, held by the physics module)
   *   'field'   { fn, bounds }                                          ground that stops walkers where fn(x, z) is true (river, lava, cliff edge); fn pure and deterministic;
   *                                                                     bounds { minX, maxX, minZ, maxZ } skips fn outside it (paths sample fn into a 1 m raster, so give bounds)
   * Common: occluder: false keeps an upright shape from pulling the follow camera in (walkers are still stopped); layer: one name, movers whose passes list it go through
   * (walking, paths, navmesh), every other mover is stopped (left out: it stops every mover; sight lines and the camera ignore it; tilted shapes take no layer).
   * Which backend holds it is decided by the shape, not by the game: upright shapes and fields live in the engine's grid (whole map, cheap); tilted boxes and balls need the rigid module
   * and are held by Rapier (without it this throws); a tilted shape also takes friction (default 0.9). Queries (walkable, lineClear, sweep, overlap) answer from both.
   * @example engine.colliders.add({ shape: 'box', position: gate, size: [4, 6, 0.6], layer: 'gate' });   // a character made with passes: ['gate'] walks through, the rest are stopped
   * @example engine.colliders.add({ shape: 'box', position: [0, 2, 0], size: [8, 0.5, 3], rotation: [0, 0, 0.4] });   // a ramp
   */
  add(o) {
    if (!o || typeof o !== 'object') throw codedError('collision-misuse', `colliders.add({ shape, position, ... }): shape is one of ${SHAPES.join(' | ')}; got ${JSON.stringify(o)}`, TypeError);
    const where = `colliders.add({ shape: ${JSON.stringify(o.shape)} })`;
    if (o.position != null) vec3(o.position);   // NaN / Infinity in any coordinate is refused by name here, not found later inside Rapier
    switch (o.shape) {
      case 'circle': return this._addCircle(readParams(where, CIRCLE_KEYS, o));
      case 'segment': return this._addSegment(readParams(where, SEG_KEYS, o));
      case 'field': return this._addBlocked(readParams(where, BLOCK_KEYS, o));
      case 'box': readParams(where, BOX_KEYS, o); return typeof (o.rotation ?? 0) === 'number' ? this._addBox(o) : this.addSolid(o, where);
      case 'ball': return this.addSolid(readParams(where, BALL_KEYS, o), where);
      default: throw codedError('collision-misuse', `${where}: shape is one of ${SHAPES.join(' | ')}`, TypeError);
    }
  }
  /** @internal a tilted box or a ball goes to the physics module that attached itself as `solids` (rigid does on install) */
  addSolid(o, where) {
    if (!this.solids) throw codedError('collision-misuse', `${where}: a tilted box or a ball is held by the physics module, which is not installed. Fix: engine.use(colliders(), rigid()), or give the box a rotation number (about Y) to keep it upright`);
    if (o.layer !== undefined) layerOf(where, o.layer);
    const solid = this.solids.addSolid(o, () => { this.version++; });
    this.version++;
    return solid;
  }
  _addCircle(o) {
    const [x, z] = xzOf(o.position), c = { x, z, r: o.radius ?? 0.5, h: o.height ?? 6, occ: o.occluder !== false, ly: layerOf('colliders.add()', o.layer) };
    this._circles.add(c); this._grid.add(c, false); this.version++;
    return { remove: () => { if (!this._circles.delete(c)) return; this._grid.remove(c); this.version++; } };
  }
  _addBox(o) {
    const [x, z] = xzOf(o.position), [sx, sy, sz] = o.size ?? [2, 6, 2], hw = sx / 2, hd = sz / 2, rot = o.rotation ?? 0;
    const b = { x, z, hw, hd, rot, h: sy, y: o.y, c: Math.cos(rot), s: Math.sin(rot), r: Math.hypot(hw, hd), occ: o.occluder !== false, ly: layerOf('colliders.add()', o.layer), noRay: o.rays === false };
    this._boxes.add(b); this._grid.add(b, true); this.version++;
    return { remove: () => { if (!this._boxes.delete(b)) return; this._grid.remove(b); this.version++; } };
  }
  _addSegment(o) {
    const [ax, az] = xzOf(o.position), [bx, bz] = xzOf(o.to);
    // box-local +x is (cos r, -sin r) in world, so r = -atan2(dz, dx)
    return this._addBox({ position: [(ax + bx) / 2, 0, (az + bz) / 2], size: [Math.hypot(bx - ax, bz - az), o.height ?? 6, o.thickness ?? 0.3], rotation: -Math.atan2(bz - az, bx - ax), y: o.y, occluder: o.occluder, layer: o.layer });
  }
  _addBlocked(o) {
    if (typeof o.fn !== 'function') throw codedError('collision-misuse', `colliders.add({ shape: 'field', fn }): fn is (x, z) => boolean, got ${typeof o.fn}`);
    const f = { fn: o.fn, bounds: o.bounds ?? null }; this._blocked.push(f); this.version++; this.blockedVersion++;
    return { remove: () => { if (!this._blocked.includes(f)) return; this._blocked = this._blocked.filter(x => x !== f); this.version++; this.blockedVersion++; } };
  }
  /** @internal Is a character of `radius` standing at (x, z) touching blocked ground (centre and four points on its rim). Free when addBlocked was never used */
  blockedAt(x, z, radius = this.engine.movement.radius) {
    const L = this._blocked; if (!L.length) return false;
    for (let i = 0; i < L.length; i++) {
      const { fn, bounds: bd } = L[i];
      if (bd && (x + radius < bd.minX || x - radius > bd.maxX || z + radius < bd.minZ || z - radius > bd.maxZ)) continue;
      if (fn(x, z) || fn(x + radius, z) || fn(x - radius, z) || fn(x, z + radius) || fn(x, z - radius)) return true;
    }
    return false;
  }

  // The per-frame walkers below pass state through fields instead of building callbacks: resolve() and cameraDistance() run every step / frame.
  // resolve saves and restores its fields, so a nested call (from a ground collider callback) stays safe.
  _pushCircle(pos, a, b, c, radius) {
    let dx = pos.x - a, dz = pos.z - b, d = Math.hypot(dx, dz);
    const min = radius + c;
    if (d >= min) return;
    if (d <= 1e-5) { dx = 1; dz = 0; d = 1; }   // dead centre has no direction: always leave towards +x, so the same input gives the same exit
    pos.x = a + dx / d * min; pos.z = b + dz / d * min; this._rHit = true;
  }
  _pushBox(pos, bx, radius) {
    const lx0 = pos.x - bx.x, lz0 = pos.z - bx.z;
    const lx = lx0 * bx.c - lz0 * bx.s, lz = lx0 * bx.s + lz0 * bx.c;   // to box-local coordinates
    const qx = Math.max(-bx.hw, Math.min(bx.hw, lx)), qz = Math.max(-bx.hd, Math.min(bx.hd, lz));
    const dx = lx - qx, dz = lz - qz, d = Math.hypot(dx, dz);
    if (d >= radius && !(Math.abs(lx) < bx.hw && Math.abs(lz) < bx.hd)) return;
    let nx, nz;
    if (d > 1e-5) { nx = dx / d; nz = dz / d; nx = lx + nx * (radius - d); nz = lz + nz * (radius - d); }
    else { // centre is inside the box: push out along the nearest edge
      const px = bx.hw - Math.abs(lx), pz = bx.hd - Math.abs(lz);
      if (px < pz) { nx = (lx < 0 ? -1 : 1) * (bx.hw + radius); nz = lz; } else { nx = lx; nz = (lz < 0 ? -1 : 1) * (bx.hd + radius); }
    }
    pos.x = bx.x + nx * bx.c + nz * bx.s; pos.z = bx.z - nx * bx.s + nz * bx.c; this._rHit = true;
  }

  /**
   * @internal Push a character of radius `radius` out of obstacles; edits pos.x / pos.z directly. Returns whether a collision happened.
   * A box with an explicit `y` occupies y .. y + height, and stops only a body (pos.y .. + movement.height) that overlaps that span: a wall upstairs leaves the floor below free.
   * A box without `y` is a footprint, as is every box when pos has no y: those stop at any height. walkableAt and A* read boxes the same way (bodyHits).
   * passes: the mover's layer list (passesOf); a collider whose layer it names does not push it
   */
  resolve(pos, radius = this.engine.movement.radius, passes) {
    const sPos = this._rPos, sRad = this._rRad;
    this._rPos = pos; this._rRad = radius; this._rHit = false;
    const g = this.engine.ground, y = pos.y, body = this.engine.movement.height;
    for (let iter = 0; iter < 2; iter++) {
      g.forEachCollider?.(pos.x, pos.z, radius + 2, this._onGroundCircle);
      const list = this._grid.query(pos.x, pos.z, radius + 2);
      for (let i = 0; i < list.length; i++) {
        const it = list[i];
        if (passesThrough(it, passes)) continue;
        if (!it._b) this._pushCircle(pos, it.x, it.z, it.r, radius);
        else if (bodyHits(it, y, body)) this._pushBox(pos, it, radius);
      }
      if (!this._rHit) break;   // nothing pushed: a second pass would ask the same questions at the same spot (most steps of most walkers)
    }
    const hit = this._rHit;
    this._rPos = sPos; this._rRad = sRad;
    return hit;
  }

  /** Can anyone stand here (for pathfinding): not in water, not too steep, not inside an obstacle. radius is the character radius (m, default engine.control.movement.radius), passes its layer list (addBox { layer }). A position with y asks about the floor that height picks */
  walkable(position, { radius = this.engine.movement.radius, passes } = {}) { const [x, z] = xzOf(position); return this.walkableAt(x, z, radius, yOf(position), passesOf('collision.walkable()', passes)); }
  /**
   * Is a ball of `radius` (default 0.01) at `position` inside something solid: an upright collider (circle, box, segment, terrain trunk) or a tilted one / the physics world. Answers from the grid and Rapier together.
   * Layers: movers with `passes` are not stopped by a collider whose layer they name, and the answer skips it too.
   * @param {any} position @param {{ radius?: number, passes?: string[] }} [opts]
   */
  overlap(position, { radius = 0.01, passes } = {}) {
    const A = this._vec(position);
    const through = passesOf('colliders.overlap()', passes);
    return !!this._sweepGrid(A, A, radius, through) || !!this.solids?.solidOverlap(A, radius, through);
  }
  /**
   * Move a ball of `radius` (default 0.01, a ray) from `from` to `to`: null when clear, else the first hit { point, normal, distance }: point is the ball's centre at the hit,
   * normal points out of what it hit. Sees upright colliders and terrain trunks anywhere on the map, and the physics world (tilted solids, bodies, level meshes) where it is built;
   * the nearest of the two wins. A ball that starts touching a tilted / physics solid and moves out is clear. Allocates a little.
   * @param {any} from @param {any} to @param {{ radius?: number, passes?: string[] }} [opts]
   * @returns {{ point: Vector3, normal: Vector3, distance: number } | null}
   * @example const hit = engine.colliders.sweep(drone.position, next, { radius: 0.4 }); if (hit) drone.position.copy(hit.point);
   */
  sweep(from, to, { radius = 0.01, passes } = {}) {
    const A = this._vec(from), B = this._vec(to);
    const through = passesOf('colliders.sweep()', passes);
    const g = this._sweepGrid(A, B, radius, through), r = this.solids?.solidSweep(A, B, radius, through) ?? null;
    return r && (!g || r.distance < g.distance) ? r : g;
  }
  /** @internal sweep() as a ray (radius 0.01) for engine.rays, without the game's rigid bodies: the rigid provider answers for those, with their entry and object */
  _rayHit(from, to) {
    const g = this._sweepGrid(from, to, 0.01, undefined, true), r = this.solids?.solidRay(from, to) ?? null;
    return r && (!g || r.distance < g.distance) ? r : g;
  }
  /** @internal first hit of the segment A -> B (fattened by rad) on the upright colliders and trunks, or null. Distance is the segment length up to the entry; a start inside counts as a hit at 0 */
  _sweepGrid(A, B, rad, passes, asRay = false) {
    const dx = B.x - A.x, dz = B.z - A.z, dy = B.y - A.y, len3 = Math.hypot(dx, dy, dz), lenXZ = Math.hypot(dx, dz);
    const mx = A.x + dx / 2, mz = A.z + dz / 2, reach = lenXZ / 2 + rad + 1, floorAt = (x, z) => this.engine.ground.height(x, z, A.y);
    let bestT = Infinity, nx = 0, ny = 0, nz = 0;
    const take = (t, ux, uz) => { if (t < bestT) { bestT = t; ny = SPAN.ny; nx = ny ? 0 : ux; nz = ny ? 0 : uz; } };
    const circleHit = (cx, cz) => { const t = SPAN.t0, px = A.x + dx * t - cx, pz = A.z + dz * t - cz, d = Math.hypot(px, pz); take(t, d ? px / d : 1, d ? pz / d : 0); };
    this.engine.ground.forEachCollider?.(mx, mz, reach, (cx, cz, r) => { const g = this.engine.ground.height(cx, cz); if (segHitsCylinder(A.x, A.y, A.z, B.x, B.y, B.z, cx, cz, r, g, g + this.canopyHeight, rad)) circleHit(cx, cz); });
    for (const it of this._grid.query(mx, mz, reach)) {
      if (passesThrough(it, passes) || (asRay && it.noRay)) continue;
      if (!segHitsCollider(it, !!it._b, A.x, A.y, A.z, dx, dy, dz, rad, floorAt)) continue;
      if (!it._b) { circleHit(it.x, it.z); continue; }
      // the normal is the closest box face at entry (also for starts inside), turned back to the world
      const t = SPAN.t0, ox = A.x + dx * t - it.x, oz = A.z + dz * t - it.z, lx = ox * it.c - oz * it.s, lz = ox * it.s + oz * it.c;
      const ex = it.hw + rad - Math.abs(lx), ez = it.hd + rad - Math.abs(lz), ax = ex <= ez ? Math.sign(lx) || 1 : 0, az = ex <= ez ? 0 : Math.sign(lz) || 1;
      take(t, ax * it.c + az * it.s, -ax * it.s + az * it.c);
    }
    if (bestT === Infinity) return null;
    return { point: new Vector3(A.x + dx * bestT, A.y + dy * bestT, A.z + dz * bestT), normal: new Vector3(nx, ny, nz), distance: bestT * len3 };
  }
  /**
   * Line of sight with height: is the 3D segment a -> b free of colliders (boxes, circles, terrain trees)? Positions like addBox ([x, y, z] / Vector3 / Object3D).
   * Heights count: a 1 m wall does not block a sight line passing 3 m above it; a collider's `y` and `height` are honoured (no `y` = sits on the ground).
   * Give real eye heights in a and b (`[x, 1.6, z]`); a plain { x, z } counts as y = 0. opts.radius (default 0) fattens the line, e.g. the character radius for "can I walk straight there".
   * Tilted solids and physics bodies block it too (the Rapier half); terrain, the floor plane and level meshes do not, a hillside never changes the answer. Ignores addBlocked fields (water is not a wall). Terrain trees have no stored height and block below `canopyHeight` above the ground. Allocates a little: not for hundreds of pairs per frame.
   * opts.who: world record id of the asker; with events.traceSize > 0 every query is noted as a `sight` trace entry (data: from, to, clear), in full for who === events.traceFocus.
   * @param {any} a @param {any} b @param {{ radius?: number, who?: string }} [opts]
   * @returns {boolean} true = nothing in the way
   * @example if (engine.colliders.lineClear(guard.position, player.position, { who: 'guard-1' })) alert();   // guard sees the player
   */
  lineClear(a, b, opts = {}) {
    const clear = this._lineClear(a, b, opts), ev = this.engine.events;
    if (ev.traceSize > 0) { const A = this._vec(a), B = this._vec(b), r = x => Math.round(x * 10) / 10; ev.note('sight', { obj: opts.who, verbose: clear, data: { from: [r(A.x), r(A.y), r(A.z)], to: [r(B.x), r(B.y), r(B.z)], clear } }); }   // a clear line is the common case: only kept for the focused object; a blocked one is always kept
    return clear;
  }
  /** @internal */
  _lineClear(a, b, opts) {
    readParams('collision.lineClear()', keysSchema(['radius', 'who']), opts); if (typeof opts !== 'object') opts = {};
    const rad = opts.radius ?? 0;
    const A = this._vec(a), B = this._vec(b), dx = B.x - A.x, dz = B.z - A.z, dy = B.y - A.y;
    const len = Math.hypot(dx, dz), mx = A.x + dx / 2, mz = A.z + dz / 2;
    // what stands on the ground stands on the floor the line passes over, not on a deck far above it
    const floorAt = (x, z) => this.engine.ground.height(x, z, A.y + dy * (len > 1e-6 ? Math.min(1, Math.max(0, ((x - A.x) * dx + (z - A.z) * dz) / (len * len))) : 0));
    const list = this._grid.query(mx, mz, len / 2 + rad + 1);
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      if (segHitsCollider(it, !!it._b, A.x, A.y, A.z, dx, dy, dz, rad, floorAt)) return false;
    }
    let treeHit = false;
    this.engine.ground.forEachCollider?.(mx, mz, len / 2 + rad + 1, (cx, cz, r) => {   // plants grow on the top ground: that is where their trunks stand
      if (!treeHit) { const g = this.engine.ground.height(cx, cz); treeHit = segHitsCylinder(A.x, A.y, A.z, B.x, B.y, B.z, cx, cz, r, g, g + this.canopyHeight, rad); }
    });
    return !treeHit && !this.solids?.solidBlocksLine(A, B, rad);   // tilted solids and bodies too; the ground (terrain, floor, level meshes) is not asked
  }
  /** @internal position argument -> { x, y, z } (y 0 when only x, z are given) */
  _vec(p) {
    return vec3(p);   // the shared entry: NaN and Infinity are refused by name, a missing position is the origin
  }
  /** @internal The collider grid (boxes and circles added through this module), read by async pathfinding on the main thread */
  get grid() { return this._grid; }
  /**
   * @internal Same as walkable but takes plain numbers (inner loop of A* pathfinding and spawn search, allocation-free without tilted solids; like engine.ground.height(x, z)). radius defaults to engine.control.movement.radius.
   * y picks the floor as in surface(), and only the floor it picks counts, so [x, 0, z] on raised ground asks about that ground. Left out: the top ground, and every box blocks at any height.
   * passes: the mover's layer list as passesOf returns it (the inner loop of A* does not read it again)
   */
  walkableAt(x, z, radius = this.engine.movement.radius, y, passes) {
    const f = y === undefined ? y : surfaceOr(this.engine, x, z, y, y);
    return this.groundWalkable(x, z, f) && !this.blockedAt(x, z, radius) && !this._groundBlocks(x, z, radius) && !gridBlocks(this._grid, x, z, radius, f, this.engine.movement.height, passes)
      && !this.solids?.solidBlocksWalker(x, z, f, radius, this.engine.movement.height, passes);
  }
  /** @internal Ground shape half of walkableAt (water, slope): a smooth field, so async pathfinding samples it on a raster; colliders are tested exactly there */
  groundWalkable(x, z, y) {
    const e = this.engine;
    // the void of terrain({ shape }): -Infinity is not below a water level of -Infinity, so it must be asked directly
    return e.ground.has(x, z) && !(e.ground.height(x, z, y) < e.ground.water(x, z, y) + this.walkableWaterMargin || !climbable(e, x, z, y, PATH_SLOPE_MARGIN));
  }
  /** Does one of the ground's own colliders (terrain trees) block this spot */
  _groundBlocks(x, z, radius) {
    const G = this._gb;
    G.x = x; G.z = z; G.radius = radius; G.hit = false;
    this.engine.ground.forEachCollider?.(x, z, radius + 1, this._onBlockCircle);
    return G.hit;
  }

  /** A camera above the canopy is not blocked by trees: is the line of sight at distance tc above it over (x, z) */
  _yAbove(x, z, tc) { const S = this._camS; return S.from.y + (S.to.y - S.from.y) * (tc / S.len) - this.engine.ground.height(x, z) > this.canopyHeight; }
  _camCircle(a, b, c) {
    const S = this._camS, from = S.from, tc = (a - from.x) * S.ux + (b - from.z) * S.uz;
    if (tc <= 0.3 || tc >= S.len) return;
    const px = from.x + S.ux * tc - a, pz = from.z + S.uz * tc - b, rr = c + S.pad;
    if (px * px + pz * pz > rr * rr) return;
    const t = tc - Math.sqrt(rr * rr - (px * px + pz * pz));   // distance at which the line of sight (character to camera) hits the obstacle
    if (this._yAbove(a, b, tc)) return;
    S.best = Math.min(S.best, S.want * t / S.len);
  }
  /** Manual shapes use the same height test as lineClear. Only terrain trees use canopyHeight. */
  _camCollider(it) {
    const S = this._camS, from = S.from, to = S.to;
    if (!segHitsCollider(it, !!it._b, from.x, from.y, from.z, to.x - from.x, to.y - from.y, to.z - from.z, S.pad, this._camFloor)) return;
    const d = SPAN.t0 * S.len3;
    if (d <= 0.3) return;   // the collider is around the head: not an obstacle between head and camera
    S.best = Math.min(S.best, S.want * SPAN.t0);
  }

  /** @internal Camera occlusion: if the line from the character's head to the camera passes through a trunk or house, pull the camera closer. Returns the max allowed distance */
  cameraDistance(from, to, want, pad = this.cameraPad) {
    const mode = this.cameraOcclusion;
    let best = want;
    const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z, len3 = Math.hypot(dx, dy, dz);
    if (len3 < 1e-3) return want;
    if (mode !== 'colliders') {   // meshes: cast a ray from the head toward the camera, pull closer if it hits a camera-blocking mesh
      const hit = this.engine.rays?.cast(from, { x: dx, y: dy, z: dz }, { far: len3, occluders: true });
      if (hit) best = Math.min(best, want * Math.max(0, hit.distance - pad) / len3);
      if (mode === 'meshes') return Math.min(want, Math.max(this.cameraMin, best));
    }
    const sx = dx, sz = dz, len = Math.hypot(sx, sz);
    const S = this._camS;
    S.from = from; S.to = to; S.ux = sx / (len || 1); S.uz = sz / (len || 1); S.len = len; S.len3 = len3; S.pad = pad; S.want = want; S.best = best;
    this.engine.ground.forEachCollider?.(from.x + sx / 2, from.z + sz / 2, len / 2 + pad, this._onCamCircle);
    const list = this._grid.query(from.x + sx / 2, from.z + sz / 2, len / 2 + pad);
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      if (!it.occ) continue;   // occluder: false (addCircle / addBox)
      this._camCollider(it);
    }
    best = S.best;
    S.from = S.to = null;   // do not keep the caller's vectors alive
    return Math.min(want, Math.max(this.cameraMin, best));
  }
}

const COLLIDERS_PARAMS = keysSchema(['canopyHeight', 'cameraPad', 'cameraMin', 'walkableWaterMargin', 'cameraOcclusion']);

/** Colliders module: the one registry of what stops things, and its queries, covering the whole map. Once installed: engine.colliders */
export function colliders(opts = {}) {
  readParams('colliders', COLLIDERS_PARAMS, opts);
  let c = null;
  return { name: 'colliders', skipKind: 'none', type: 'world', provides: ['colliders'], params: COLLIDERS_PARAMS, options: opts, label: 'Colliders', install(e, ctx) {
      e.i18n.set({ 'zh-CN': { 'module.colliders': '碰撞' }, en: { 'module.colliders': 'colliders' } });
      c = new Colliders(e, opts);
      // engine.rays.cast(..., { targets: 'all' }) also hits colliders: a ray is a sweep of radius 0 (grid and Rapier together)
      if (e.rays) ctx.track(e.rays.addProvider((o, d, far) => {
        const f = Number.isFinite(far) ? far : 5000, h = c._rayHit(c._vec(o), c._vec({ x: o.x + d.x * f, y: o.y + d.y * f, z: o.z + d.z * f }));
        return h && { point: h.point, distance: h.distance, normal: h.normal, object: null, face: null, kind: 'collider' };
      }));
      return c;
    },
    // counts of what blocks walking, and whether the player's own spot is walkable: answers "why can the player not go there" without stepping
    describe(e) {
      const p = e.players?.local?.character?.position;
      return { circles: c._circles.size, boxes: c._boxes.size, fields: c._blocked.length, tilted: !!c.solids, cameraOcclusion: c.cameraOcclusion,
        ...(p ? { atPlayer: { walkable: c.groundWalkable(p.x, p.z), blocked: c.blockedAt(p.x, p.z) } } : {}) };
    } };
}

export const handRolled = [{ kind: 'collision', seen: 'a hand-written box overlap', use: 'engine.colliders.add({ shape }) for walls and props (movement, rays and physics read them); engine.colliders.walkable to ask', quiet: /\b(engine|e|eng|ctx)\.colliders\b/, notRaw: /Math\.abs\([^)]*\)\s*<=?\s*\.?\d/, code: /Math\.abs\([^)]*\w\s*-\s*[\w.(][^)]*\)\s*<=?[^&|;]*&&\s*Math\.abs\([^)]*\w\s*-\s*[\w.(][^)]*\)\s*<=?|[<>]=?\s*[\w.]*\bmin[XYZ]?\b[^;]*&&[^;]*[<>]=?\s*[\w.]*\bmax[XYZ]?\b/i }];
