// Spatial queries, collider3d contract methods, and collider upkeep mixed into RigidBodies.prototype.
import * as THREE from 'three';
import { vec3, xzOf } from '../../core/base/math.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { codedError } from '../../core/base/errorHints.js';
import { syncStatics, syncLevel, syncFloor, dropChunks } from './sync.js';
import { refreshQueries, readShapeCastHit } from './rapierCompat.js';

const SOLID_PARAMS = keysSchema(['position', 'size', 'radius', 'rotation', 'friction']);
const NO_TURN = { x: 0, y: 0, z: 0, w: 1 };
const _q = new THREE.Quaternion();
const _eu = new THREE.Euler();

export const rigidQueries = {
  /** @internal the collision-module data behind a collider that has a layer, or undefined */
  layerOf(collider) {
    return this._layered.get(collider);
  },

  /** @internal Copies of what others own are current, as any read needs them. Every step runs it; a frozen engine runs no step, and queries still ask */
  _upkeep() {
    if (syncStatics(this) | syncLevel(this) | syncFloor(this) | dropChunks(this)) {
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

  /** @internal Below the float line of the water at its own height (buoyancy on, floatDepth > 0) @param {{ x: number, y: number, z: number }} t */
  _underWater(t) {
    return this.floatDepth > 0 && t.y < this.engine.waterAt(t.x, t.z, t.y) + this.floatLine;
  },

  /** @internal */
  _chunkReady(x, z) {
    const CH = this.engine.ground.chunkSize ?? 64;
    return !!this.terrain.getAt(Math.floor(x / CH), Math.floor(z / CH))?.ready;
  },

  // ---------- The collider3d contract (collider3d.contract.js): engine.collider3d is this object ----------
  /**
   * A fixed solid turned any way: size [x, y, z] for a box or radius for a ball, rotation [x, y, z] radians or a quaternion. Returns { remove() }. Callable before start();
   * newGame and a load keep it. Bodies and the rapier mover hit it; engine.collision does not know it, so a simple-mover walker walks through.
   * @example const ramp = engine.collider3d.addSolid({ position: [0, 2, 0], size: [8, 0.5, 3], rotation: [0, 0, 0.4] });
   */
  addSolid(o) {
    readParams('collider3d.addSolid()', SOLID_PARAMS, o);
    if ((o.size == null) === (o.radius == null)) {
      throw codedError('rigid-misuse', 'collider3d.addSolid(): give exactly one of size ([x, y, z], a box) or radius (a ball)');
    }
    const s = {
      o,
      collider: null,
      remove: () => {
        if (this._solids.delete(s) && this.world && s.collider) {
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
    const { position, size, radius, rotation, friction = 0.9 } = s.o;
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
    this._behind = true;
  },

  /** Is a ball here inside something solid (false before physics is ready). Sees the world as it stands now, also while frozen; skips the player's capsule */
  overlap(position, radius = 0.01) {
    if (!this._current()) return false;
    const R = this.rapier;
    const { x, y, z } = vec3(position);
    return !!this.world.intersectionWithShape(
      { x, y, z },
      NO_TURN,
      new R.Ball(radius),
      R.QueryFilterFlags.EXCLUDE_SENSORS,
      undefined,
      undefined,
      this.playerBody,
    );
  },

  /**
   * Move a ball from there to there: null when clear, else the first hit { point, normal, distance }: point is the ball's center at the hit, normal the world direction out of what it hit.
   * A ball that starts touching or inside a solid and moves out of it is clear: a flyer taking off from the ground must not be held by the ground it stands on.
   * @example const hit = engine.collider3d.sweep(drone.position, next, 0.4); if (hit) drone.position.copy(hit.point);
   */
  sweep(from, to, radius = 0.01) {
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
      undefined,
      undefined,
      this.playerBody,
    );
    if (!hit) return null;
    const { timeOfImpact, normal: n } = readShapeCastHit(hit);
    return {
      point: a.addScaledVector(d, timeOfImpact),
      normal: new THREE.Vector3(n.x, n.y, n.z),
      distance: timeOfImpact,
    };
  },

  /** Ray (provider for engine.rays, called by engine.raycast when targets: 'all'): hits dynamic bodies only, returns RayHit (with entry, kind: 'rigid') */
  _raycast(origin, dir, far) {
    if (!this._current() || !this.bodies.length) return null;
    let byHandle = this._byHandle;
    if (!byHandle) {
      byHandle = this._byHandle = new Map();
      for (const b of this.bodies) byHandle.set(b.body.handle, b);
    }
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
