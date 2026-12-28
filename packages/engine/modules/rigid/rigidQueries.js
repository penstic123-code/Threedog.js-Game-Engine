// Spatial queries, the Rapier half of engine.colliders (tilted solids, sweep, overlap), and collider upkeep mixed into RigidBodies.prototype.
import * as THREE from 'three/webgpu';
import { vec3, xzOf } from '../../core/base/math.js';
import { passesThrough } from '../collision/grid.js';
import { syncStatics, syncLevel, syncFloor, QUERY_FILTER } from './sync.js';
import { refreshQueries, readShapeCastHit } from './rapierCompat.js';
import { ownBox } from './ownBox.js';
import { worldGravity } from '../../core/scene/movement.js';

const NO_TURN = { x: 0, y: 0, z: 0, w: 1 };
const _q = new THREE.Quaternion();
const _eu = new THREE.Euler();
const _bq = new THREE.Quaternion(), _bp = new THREE.Vector3(), _bi = { x: 0, y: 0, z: 0 }, _bw = { x: 0, y: 0, z: 0 };

/** Buoyancy never pushes harder than this many times the body's weight at full submersion: a body of almost no mass would be a spring too stiff for one fixed step */
const BUOY_MAX = 8;
/** A body's buoyancy sample points (the four bottom corners and the middle of its model's box, in the body's own axes), box height, volume and bounding radius; measured once per body */
function floatOf(b) {
  if (b._float) return b._float;
  let box = ownBox(b.mesh);
  if (box.isEmpty()) {   // a model with no geometry (a ragdoll part's proxy): the first collider's own size
    const col = b.body.collider(0), h = col.halfExtents?.(), r = col.radius?.() ?? 0.1;
    box = new THREE.Box3(h ? new THREE.Vector3(-h.x, -h.y, -h.z) : new THREE.Vector3(-r, -r, -r), h ? new THREE.Vector3(h.x, h.y, h.z) : new THREE.Vector3(r, r, r));
  }
  const c = box.getCenter(new THREE.Vector3()), s = box.getSize(new THREE.Vector3()), y = box.min.y;
  const pts = [[box.min.x, box.min.z], [box.max.x, box.min.z], [box.min.x, box.max.z], [box.max.x, box.max.z], [c.x, c.z]].map(([x, z]) => new THREE.Vector3(x, y, z));
  return (b._float = { pts, h: Math.max(s.y, 0.05), vol: Math.max(s.x * s.y * s.z, 1e-6), r: Math.max(box.min.length(), box.max.length()) });
}

export const rigidQueries = {
  /** @internal the collision-module data behind a collider that has a layer, or undefined */
  layerOf(collider) {
    return this._layered.get(collider);
  },

  /** @internal Copies of what others own are current, as any read needs them. Every step runs it; a frozen engine runs no step, and queries still ask */
  _upkeep() {
    if (syncStatics(this) | syncLevel(this) | syncFloor(this)) {
      this._behind = true;
    }
  },

  /**
   * @internal Every query starts here, and answers whether physics can be asked. Rapier has no call that refreshes its query structures alone (rapierCompat.js),
   * so a step of no time does, twice (one leaves a moved body or a reused collider slot out, measured in `refresh while frozen`): nothing moves, and it runs only
   * when something changed, so a ray pays three compares.
   */
  _current() {
    if (!this.ready) return false;
    this._syncGround();
    this._upkeep();
    if (this._behind) {
      refreshQueries(this.world);
      this._behind = false;
    }
    return true;
  },

  /** @internal Whether the physics ground under a position is built (used by mover: 'rapier'; always true without chunked terrain) */
  readyAt(position) {
    if (!this.engine.ground.chunkCollision) return true;
    const [x, z] = xzOf(position);
    return this._chunkReady(x, z);
  },

  /** @internal Cheap pre-filter: can any part of the body be under the water at its own spot (its bounding sphere reaches below the surface). Only a maybe: whether it is wet is what _buoy says @param {any} b a body entry @param {{ x: number, y: number, z: number }} t its position */
  _underWater(b, t) {
    return t.y - floatOf(b).r < this.engine.ground.water(t.x, t.z, t.y);
  },

  /**
   * @internal Buoyancy of one body for one step of dt: the four bottom corners and the middle of its model's box are the sample points. A point's column is submerged by how far the
   * surface is above it, over the box height (0 to 1), and pushes up with its share of the force the full body would feel: waterDensity x volume x g, at most BUOY_MAX x the weight
   * (a body far lighter than water would otherwise be a spring too stiff for a step). The shares are equal, so a hull on a slope of water gets the torque that rights it.
   * Equilibrium of a floating box: submerged fraction = density of the body / density of the water.
   * Returns whether any sample point is really under the water: that, not the bounding sphere, is what makes a body wet (water drag, no sleeping skip).
   * dt 0 only asks that; the step loop pushes once per physics substep (an explicit spring of omega x dt > 2 diverges, and a thin body at x4 time reaches that).
   */
  _buoy(b, t, dt) {
    const f = floatOf(b), m = b.body.mass(), g = -worldGravity(this.engine);
    const k = Math.min(BUOY_MAX, this.waterDensity * f.vol / m), share = k * m * g / f.pts.length * dt;
    const q = b.body.rotation();
    _bq.set(q.x, q.y, q.z, q.w);
    let wet = false;
    for (const p of f.pts) {
      _bp.copy(p).applyQuaternion(_bq);
      const x = t.x + _bp.x, y = t.y + _bp.y, z = t.z + _bp.z, s = Math.min(1, (this.engine.ground.water(x, z, y) - y) / f.h);
      if (s <= 0) continue;
      wet = true;
      if (!(dt > 0)) continue;
      _bi.y = share * s;
      _bw.x = x; _bw.y = y; _bw.z = z;
      b.body.applyImpulseAtPoint(_bi, _bw, true);   // an impulse, not addForce: Rapier keeps forces until reset, and a reset would wipe the game's own thrust / wind on the same body
    }
    return wet;
  },

  /** @internal */
  _chunkReady(x, z) {
    const CH = this.engine.ground.chunkSize ?? 64;
    return !!this.terrain.getAt(Math.floor(x / CH), Math.floor(z / CH))?.ready;
  },

  // ---------- The Rapier half of engine.colliders (collision/Collision.js: add routes tilted boxes and balls here, sweep / overlap ask here too) ----------
  /**
   * @internal A fixed solid turned any way: { position, size: [x, y, z] (box) | radius (ball), rotation: [x, y, z] radians or a quaternion, friction, layer }. Returns { remove() }. Callable before start();
   * newGame and a load keep it. Bodies and the rapier mover hit it; the simple mover does not, so a walker outside the physics region walks through.
   */
  addSolid(o, onRemove) {
    const s = {
      o,
      collider: null,
      remove: () => {
        if (!this._solids.delete(s)) return;
        onRemove();
        if (this.world && s.collider) {
          this._layered.delete(s.collider); this._solidColliders.delete(s.collider);
          this.world.removeCollider(s.collider, false);
          this._behind = true;
        }
      },
    };
    this._solids.add(s);
    if (this.world) this._buildSolid(s);
    return s;
  },

  /** @internal */
  _buildSolid(s) {
    const R = this.rapier;
    const { position, size, radius, rotation, friction = 0.9, layer } = s.o;
    const p = vec3(position);
    const q = Array.isArray(rotation)
      ? _q.setFromEuler(_eu.fromArray(rotation))
      : rotation
        ? _q.set(rotation.x, rotation.y, rotation.z, rotation.w)
        : _q.identity();
    const desc = size
      ? R.ColliderDesc.cuboid(size[0] / 2, size[1] / 2, size[2] / 2)
      : R.ColliderDesc.ball(radius);
    s.collider = this.world.createCollider(
      desc.setTranslation(p.x, p.y, p.z).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }).setFriction(friction),
    );
    this._solidColliders.add(s.collider);
    if (layer !== undefined) this._layered.set(s.collider, { ly: layer });   // the same record the rapier mover and the queries read (layerOf)
    this._behind = true;
  },

  /** @internal Rapier's query predicate for a mover's `passes`: a collider whose layer the mover names is not there for it. undefined when nothing needs filtering */
  _passFilter(passes) {
    if (!passes || !this._layered.size) return undefined;
    return c => { const o = this._layered.get(c); return !(o && passesThrough(o, passes)); };
  },

  /** Only author-placed solids block static walkability. Ground and moving bodies share this world. */
  solidBlocksWalker(x, z, floor, radius, height, passes) {
    if (!this._solidColliders.size || !this._current()) return false;
    const R = this.rapier, half = height / 2, allow = this._passFilter(passes);
    const shape = radius ? new R.Cylinder(half, radius) : new R.Segment({ x: 0, y: -half, z: 0 }, { x: 0, y: half, z: 0 });
    return !!this.world.intersectionWithShape(
      { x, y: (floor ?? this.engine.ground.height(x, z)) + half, z }, NO_TURN, shape,
      R.QueryFilterFlags.EXCLUDE_SENSORS, QUERY_FILTER, undefined, this.playerBody,
      c => this._solidColliders.has(c) && (!allow || allow(c)),
    );
  },

  /** @internal Is a ball here inside something solid in the physics world (false before physics is ready). Sees the world as it stands now, also while frozen; skips the player's capsule and the upright copies */
  solidOverlap(position, radius, passes) {
    if (!this._current()) return false;
    const R = this.rapier;
    const { x, y, z } = vec3(position);
    return !!this.world.intersectionWithShape(
      { x, y, z },
      NO_TURN,
      new R.Ball(radius),
      R.QueryFilterFlags.EXCLUDE_SENSORS,
      QUERY_FILTER,
      undefined,
      this.playerBody,
      this._passFilter(passes),
    );
  },

  /**
   * @internal Move a ball from there to there in the physics world: null when clear, else the first hit { point, normal, distance } (point is the ball's centre at the hit).
   * A ball that starts touching or inside a solid and moves out of it is clear: a flyer taking off from the ground must not be held by the ground it stands on.
   * The upright copies (sync.js) are skipped: the grid half of engine.colliders answers for those, everywhere on the map.
   */
  solidSweep(from, to, radius, passes, only) {
    if (!this._current()) return null;
    const R = this.rapier;
    const a = vec3(from);
    const d = vec3(to).sub(a);
    const len = d.length();
    if (!len) return null;
    d.divideScalar(len);
    const hit = this.world.castShape(
      { x: a.x, y: a.y, z: a.z },
      NO_TURN,
      { x: d.x, y: d.y, z: d.z },
      new R.Ball(radius),
      0,
      len,
      false,
      R.QueryFilterFlags.EXCLUDE_SENSORS,
      QUERY_FILTER,
      undefined,
      this.playerBody,
      only ?? this._passFilter(passes),
    );
    if (!hit) return null;
    const { timeOfImpact, normal: n } = readShapeCastHit(hit);
    return {
      point: a.addScaledVector(d, timeOfImpact),
      normal: new THREE.Vector3(n.x, n.y, n.z),
      distance: timeOfImpact,
    };
  },

  /**
   * @internal Is the line of sight blocked by a tilted solid or a body. The ground is not asked (terrain, the floor plane, level meshes): sight over terrain stays the
   * ground-height path of engine.colliders.lineClear, so a hillside never changes the answer. Same cast as solidSweep, only the predicate differs
   */
  solidBlocksLine(from, to, radius) {
    return !!this.solidSweep(from, to, radius || 0.01, undefined, c => this._solidColliders.has(c) || !!c.parent()?.isDynamic());
  },

  /** @internal body handle -> its entry, built on first use (the same map _raycast reads) */
  _handleMap() {
    let byHandle = this._byHandle;
    if (!byHandle) {
      byHandle = this._byHandle = new Map();
      for (const b of this._bodies) byHandle.set(b.body.handle, b);
    }
    return byHandle;
  },

  /**
   * @internal The ray half of engine.colliders for targets: 'all': a zero-radius sweep that skips the game's rigid bodies, because the rigid provider answers for
   * those with the entry and the object the game can use (kind 'rigid'); a second answer for the same body, as a bare 'collider', would win the tie and hide them
   */
  solidRay(from, to) {
    const bodies = this._handleMap();
    return this.solidSweep(from, to, 0.01, undefined, c => !bodies.has(c.parent()?.handle));
  },

  /** Ray (provider for engine.rays, called by engine.rays.cast when targets: 'all'): hits dynamic bodies only, returns RayHit (with entry, kind: 'rigid') */
  _raycast(origin, dir, far) {
    if (!this._current() || !this._bodies.length) return null;
    const byHandle = this._handleMap();
    const max = Number.isFinite(far) ? far : 1e6;
    const only = c => byHandle.has(c.parent()?.handle);
    let ray = this._ray;
    if (!ray) {
      ray = this._ray = new this.rapier.Ray(
        { x: origin.x, y: origin.y, z: origin.z },
        { x: dir.x, y: dir.y, z: dir.z },
      );
    } else {
      ray.origin.x = origin.x; ray.origin.y = origin.y; ray.origin.z = origin.z;
      ray.dir.x = dir.x; ray.dir.y = dir.y; ray.dir.z = dir.z;
    }
    const hit = this.world.castRayAndGetNormal(ray, max, true, undefined, undefined, undefined, this.playerBody, only);
    if (!hit) return null;
    const entry = byHandle.get(hit.collider.parent()?.handle);
    if (!entry) return null;
    const t = hit.timeOfImpact;
    const point = new THREE.Vector3(origin.x, origin.y, origin.z).addScaledVector(dir, t);
    return {
      point,
      distance: t,
      normal: new THREE.Vector3(hit.normal.x, hit.normal.y, hit.normal.z),
      object: entry.object,
      face: null,
      entry,
      kind: 'rigid',
    };
  },
};
