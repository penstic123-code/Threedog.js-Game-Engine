// Physics world lifecycle, rebuild, save/load state, terrain chunk index, and fall handling mixed into RigidBodies.prototype.
import { worldGravity } from '../../core/scene/movement.js';
import * as THREE from 'three/webgpu';
import { FALL_Y } from '../../core/scene/ground.js';
import { syncFloor, carryBody, carryCollider, carryWorld } from './sync.js';
import { coded } from '../../core/base/errorHints.js';
import { refuseSave, saveNumberOk, SAVE_MAX } from '../../core/base/saveValues.js';
import { warnOnce, DEV } from '../../core/base/validate.js';

export const _I = new THREE.Matrix4();
export const _p = new THREE.Vector3();
export const _q = new THREE.Quaternion();
export const _s = new THREE.Vector3();
export const _pq = new THREE.Quaternion();

const parentInverse = new THREE.Matrix4();
const CHUNK_OFF = 524288;
const CHUNK_MUL = 1048576;
const inPackRange = (cx, cz) => cx >= -CHUNK_OFF && cx < CHUNK_OFF && cz >= -CHUNK_OFF && cz < CHUNK_OFF;
const packChunk = (cx, cz) => (cx + CHUNK_OFF) * CHUNK_MUL + (cz + CHUNK_OFF);
const parseChunkKey = k => {
  if (typeof k !== 'string') return null;
  const i = k.indexOf(',');
  if (i <= 0) return null;
  const cx = Number(k.slice(0, i));
  const cz = Number(k.slice(i + 1));
  return inPackRange(cx, cz) ? packChunk(cx, cz) : null;
};

/** Chunk key -> terrain collider entry, indexed by packed 20-bit int for O(1) zero-alloc step lookup. @internal */
export class TerrainMap extends Map {
  constructor() {
    super();
    this._byInt = new Map();
  }
  set(k, v) {
    const p = parseChunkKey(k);
    if (p !== null) this._byInt.set(p, v);
    return super.set(k, v);
  }
  delete(k) {
    const p = parseChunkKey(k);
    if (p !== null) this._byInt.delete(p);
    return super.delete(k);
  }
  clear() {
    this._byInt.clear();
    return super.clear();
  }
  getAt(cx, cz) {
    return inPackRange(cx, cz) ? this._byInt.get(packChunk(cx, cz)) : this.get(cx + ',' + cz);
  }
  hasAt(cx, cz) {
    return inPackRange(cx, cz) ? this._byInt.has(packChunk(cx, cz)) : this.has(cx + ',' + cz);
  }
}

/** Write world pose back into mesh local transform relative to its parent. @internal */
export function setLocalPose(mesh, t, r, scene = null, sceneIdentity = false) {
  const P = mesh.parent;
  // The step refreshes the scene once. Other parents may have moved since the last draw.
  if (P && P !== scene) P.updateWorldMatrix(P.parent !== scene, false, true);
  if (!P || (P === scene ? sceneIdentity : P.matrixWorld.equals(_I))) {
    mesh.position.set(t.x, t.y, t.z);
    mesh.quaternion.set(r.x, r.y, r.z, r.w);
    return;
  }
  P.matrixWorld.decompose(_p, _pq, _s);
  mesh.position.set(t.x, t.y, t.z).applyMatrix4(parentInverse.copy(P.matrixWorld).invert());
  mesh.quaternion.copy(_pq.invert().multiply(_q.set(r.x, r.y, r.z, r.w)));
}

// A body's state in the save: [x, y, z, qx, qy, qz, qw, vx, vy, vz, wx, wy, wz, asleep]. Rapier stores f32, which JSON keeps exactly
function stateOf(b) {
  const t = b.translation();
  const q = b.rotation();
  const v = b.linvel();
  const w = b.angvel();
  return [t.x, t.y, t.z, q.x, q.y, q.z, q.w, v.x, v.y, v.z, w.x, w.y, w.z, b.isSleeping() ? 1 : 0];
}

function putState(entry, s) {
  const b = entry.body;
  const m = entry.mesh;
  entry.atRest = false;
  // sleep first: Rapier's sleep() clears speed, and a body falls asleep with the speed it last had, which it moves off with when woken
  if (s[13]) b.sleep(); else b.wakeUp();
  b.setTranslation({ x: s[0], y: s[1], z: s[2] }, false);
  b.setRotation({ x: s[3], y: s[4], z: s[5], w: s[6] }, false);
  b.setLinvel({ x: s[7], y: s[8], z: s[9] }, false);
  b.setAngvel({ x: s[10], y: s[11], z: s[12] }, false);
  setLocalPose(m, { x: s[0], y: s[1], z: s[2] }, { x: s[3], y: s[4], z: s[5], w: s[6] });
  entry._pose?.changed(); // loading can draw a sleeping body before the next fixed step
  entry._x = s[0];
  entry._z = s[2];
}

export const rigidWorld = {
  /** @internal A fresh Rapier world with the player capsule (and the flat plane without chunked ground): what init builds, and what _fresh rebuilds */
  _newWorld() {
    const R = this.rapier;
    this.world = new R.World({ x: 0, y: worldGravity(this.engine), z: 0 });
    // Player capsule (kinematic: the character controller decides position; physics only pushes other things away)
    this.playerBody = this.world.createRigidBody(R.RigidBodyDesc.kinematicPositionBased());
    const pc = this.playerCapsule;
    this.playerCollider = this.world.createCollider(
      R.ColliderDesc.capsule(pc.halfHeight, pc.radius).setTranslation(0, pc.halfHeight + pc.radius, 0),
      this.playerBody,
    );
    // the one fixed body every vertical static copy (trunks, houses) hangs on
    this._copies = this.world.createRigidBody(R.RigidBodyDesc.fixed());
    this._floorCollider = null;
    this._floor.reset();
    syncFloor(this);   // a new world has none. Here, so colliders keep the order a fresh page builds them in
    for (const s of this._solids) this._buildSolid(s);
  },

  /**
   * @internal New playthrough or a load (world:load, else afterLoad after a session:end): physics starts over like a fresh page. Velocities, sleep and the solver's warm
   * start live inside the Rapier world, and so does the order bodies were created in (freed handles are reused last-in first-out), so the same
   * crate pushed the same way after newGame landed a few millimetres off the fresh-page result (durability audit). The world is rebuilt: the
   * player capsule first, every body still here (bodies of world records were already removed by the load and come back with their views) at its
   * pose with no velocity, and terrain / tree / static colliders after it (afterLoad builds them all at once, no per-step budget), the order a fresh page builds them in. What the game wrote on a
   * body or collider itself (gravityScale, axis locks, ccd, dominance, sensor, groups, enabled) is carried onto the rebuilt one (carryBody / carryCollider in sync.js),
   * and so are the world's solver settings (carryWorld). Joints are not carried: Rapier has no getters for a joint's whole description (rope length, motor settings),
   * and copying one would mean patching Rapier. The game re-creates its own joints on rigid:rebuilt, emitted once the bodies are back (the coordination point);
   * a dev warning names a game whose joints vanished with no re-creation. Movers' character controllers are freed with the old world (World.free frees them;
   * movers/rapier.js sees another world object and builds new ones). Vehicles hold a controller built for one world: with a vehicle present only the bodies are
   * stopped and put to sleep (no rebuild).
   */
  _fresh() {
    this._freshDue = false;
    if (!this.ready) return;
    if (this.vehicles.length) {
      for (const v of this.vehicles) v._reset?.();
      for (const b of this._bodies) {
        const y = b.body;
        y.setLinvel({ x: 0, y: 0, z: 0 }, false);
        y.setAngvel({ x: 0, y: 0, z: 0 }, false);
        y.resetForces(false);
        y.resetTorques(false);
        if (b.wet) {
          y.setLinearDamping(b.damping);
          y.setAngularDamping(b.angularDamping);
        }
        b.wet = false;
        b._void = false;
        b._fell = false;
        if (y.isDynamic()) y.sleep();
      }
      return;
    }
    const old = this.world;
    const R = this.rapier;
    const hadJoints = old.impulseJoints.len() - (this._ragdolls?.jointCount() ?? 0);   // the game's: a ragdoll's own joints are rebuilt by ragdoll.js on rigid:rebuilt
    // Clear old-world collider maps BEFORE _newWorld() so solids rebuilt inside _newWorld() keep their entries in _layered and _solidColliders.
    this.terrain.clear();
    this.trees.clear();
    this.groundTrees.clear();
    this._statics?.clear();
    this._onGround.clear();
    this._layered.clear();
    this._solidColliders.clear();
    this._newWorld();
    carryWorld(old.integrationParameters, this.world.integrationParameters);   // solver settings are the game's, like what it wrote on a body
    this._level.reset();
    this._levelColliders = [];
    this._srcMemo = null;
    this._srcPending = false;
    this._syncT = 0;
    this._anchors = [];
    this._treeMemo = [];
    this._regionAt = [];
    for (const b of this._bodies) {
      const t = b.body.translation();
      const q = b.body.rotation();
      const bd = (b.fixed ? R.RigidBodyDesc.fixed() : R.RigidBodyDesc.dynamic())
        .setTranslation(t.x, t.y, t.z)
        .setRotation(q)
        .setLinearDamping(b.damping)
        .setAngularDamping(b.angularDamping)
        .setCanSleep(true);
      const ob = b.body;
      const oc = b.collider;
      b.body = this.world.createRigidBody(bd);
      b.collider = this.world.createCollider(b._desc, b.body);
      // what the game wrote on the Rapier body / collider (gravityScale, locks, ccd, sensor, groups, enabled...) is its own and survives the rebuild
      carryBody(b, ob, b.body);
      carryCollider(oc, b.collider);
      // b.enabled stays: it is the engine's own freeze flag (no ground under it), which the step loop compares with; a game's setEnabled(false) was carried
      b.wet = false;
      b._void = false;
      b._fell = false;
    }
    old.free();
    this._byHandle = null;   // every body has a new handle
    this._behind = true;
    // the old world's joints went with it. The game re-creates its own here, between the rebuilt bodies (ragdolls rebuild theirs on the same event)
    const bodies = {};
    for (const b of this._bodies) if (b.id != null) bodies[b.id] = b.body;
    this.engine.events.emit('rigid:rebuilt', { world: this.world, player: this.playerBody, bodies });
    // checked on the next step, not here: on a load, a presenter's build re-adds its bodies (and their joints) after world:load
    if (DEV && hadJoints) this._jointsGone = hadJoints;
  },

  // ---------- Save part 'rigid' ----------
  /**
   * @internal What a save keeps of each body with an id (addBox / addBall / addHull({ id }), vehicles always): pose, velocities, asleep. Without it a
   * load put a toppling crate back upright and at rest wherever its record was, so the game after the load was not the game that was saved. A template
   * body carries its record id, and atRest (content/templates.js): while it stands where content put it, content is its state and it stays out of the save.
   * Bodies not built yet keep their loaded state (it is still the saved game). Not kept: Rapier's contact / warm-start caches (docs/recipes/13-physics.md, section 3).
   */
  _saveState() {
    const out = {};
    for (const [id, s] of this._saved) if (!this._outrun(id, s)) out[id] = s;
    for (const b of this._bodies) if (b.id != null && !b.atRest) out[b.id] = stateOf(b.body);
    // sorted by id: the order bodies are built or claimed in is not part of the saved game, and two saves of one state must be the same bytes
    return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  },

  /** @internal Load: bodies here now take their state in afterLoad (after _fresh rebuilt them); the rest when they are added */
  _loadState(d) {
    // a body past float precision (x = -1e308) sends the ground loops around it spinning and the page never comes back: damage, refused like a damaged world record (world/persist.js)
    for (const [id, s] of Object.entries(d ?? {})) {
      if (!Array.isArray(s) || s.length !== 14 || !s.every(v => typeof v === 'boolean' || saveNumberOk(v))) {
        refuseSave('rigid', `body '${id}'`, `must be a list of 14 numbers within ±${SAVE_MAX}`, s);
      }
    }
    this._saved = new Map(Object.entries(d ?? {}));
  },

  /** @internal afterLoad: hand the loaded state to the bodies that exist (vehicles, bodies the game keeps across a load) */
  _claimSaved() {
    for (const b of this._bodies) this._claim(b);
  },

  /** @internal A body takes its loaded state, the one way in */
  _claim(entry) {
    if (entry.id == null) return;
    const s = this.stateFor(entry.id);
    this._saved.delete(entry.id);
    if (s) putState(entry, s);
  },

  /** @internal The loaded state a body built now with this id takes, or null. Asked before the build too: a copy about to take a state is not where content put it (content/templates.js addBody) */
  stateFor(id) {
    const s = this._saved.get(id);
    return s && !this._outrun(id, s) ? s : null;
  },

  /** @internal The world record of a body not built yet was moved after this state was saved (no body was there to take the write): the newer write wins, as in views.pull */
  _outrun(id, s) {
    const W = this.engine.world;
    const rec = W?.records.get(id);
    const p = rec?.position;
    // presented: a record that only shares its id with a game's body follows nothing
    return !!p && W.presents(rec.kind) && Math.max(Math.abs(p.x - s[0]), Math.abs(p.y - s[1]), Math.abs(p.z - s[2])) > 1e-3;
  },

  /** @internal A moving body left the terrain colliders. Told once in dev; not told: a body at rest left behind (normal), a chunk still waiting for its collider */
  _tellFrozen(b, t, CH) {
    if (this._srcPending || !b.body.isDynamic() || b.body.isSleeping() || this.terrain.hasAt(Math.floor(t.x / CH), Math.floor(t.z / CH))) return;
    warnOnce(coded(
      'rigid-misuse',
      `rigid: body '${b.id ?? (b.mesh.name || 'unnamed')}' froze at x ${t.x.toFixed(0)}, z ${t.z.toFixed(0)} (entry.enabled is false): `
      + `it left rigid({ terrainRing: ${this.terrainRing} }), the ${CH} m chunks around the player that have terrain colliders, and would fall through the ground. `
      + 'It stays frozen until the player comes near. A body that must keep moving out there needs a larger terrainRing (recipe 13 section 3)',
    ), 'rigid-frozen');
  },

  /**
   * @internal Fell through the ground: the rule 'fall' decides (nothing happens until the game sets one; 'rescue' is the built-in), asked once per fall so a game's function sees one event, not one per step; b._fell stays set
   * while a body it left down there is still down. Only over ground: out past the map edge there is nothing to put it back on.
   */
  _fallen(b, t) {
    const e = this.engine;
    const out = t.y < FALL_Y && e.ground.has(t.x, t.z);
    if (!out) {
      b._fell = false;
      return;
    }
    if (b._fell) return;
    b._fell = this._fall.decide(b.id, { kind: 'body', who: b, position: { x: t.x, y: t.y, z: t.z } }) !== 'rescue';
    // from below every floor the height picks the lowest: the one it went through, not a deck or a mountain over a cave
    if (!b._fell) this.setPosition(b, [t.x, e.ground.height(t.x, t.z, t.y) + 2, t.z]);
  },
};
