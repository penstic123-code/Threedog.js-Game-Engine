// Real physics (Rapier): objects that topple, roll, get pushed and float on water.
//
// Split from collision() (engine.collision, cheap walking collision covering the whole map): this is dynamic-body physics, more costly, simulated only for
// chunks within +-terrainRing of each physics engine.stream source (the player, a teleport destination; never a camera-only source).
// The player is a kinematic capsule: it pushes crates and balls but is not pushed by them.
//
// const crate = engine.rigid.addBox(mesh, { mass: 5 });     // crate
// const ball  = engine.rigid.addBall(mesh, { radius: 0.4, restitution: 0.6 });
// engine.rigid.impulse(ball, [0, 3, 5]);                     // kick (impulse vector: Vector3 / [x, y, z] / { x, y, z })
// Returns an entry (handle) { body, collider, mesh (= object, position written by physics), remove() }: remove only deletes the body; the model is yours
// (shadow settings are untouched too). The other way round a body follows its model: engine.remove of the model, or of a parent such as a level's root, takes the body too
// const car = engine.rigid.addWheeled(carMesh, { wheels: [...] });   // vehicle, see Vehicles.js; engine.player.enter(car) to board; car.remove()
// Ray: once installed, engine.raycast(origin, direction, { targets: 'all' }) also hits rigid bodies (hit carries entry, kind: 'rigid'); no separate entry point.
//
// Rapier is downloaded on demand at start() (about 1.5MB); games without physics never load it.
import * as THREE from 'three';
import { vec3 } from '../../core/base/math.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { cellsChanged } from '../../core/stream/streamCells.js';
import { createVehicle, VEHICLE_KEYS, STRINGS } from './Vehicles.js';
import { ownBox } from './ownBox.js';
import { syncTerrain, syncTrees, treesChanged, syncGroundTrees, restandStatics, wantsFloor, recordLocks } from './sync.js';
import { loadRapier, warmRapier } from './rapierCompat.js';
import { Ragdolls } from './ragdoll.js';
import { codedError, coded } from '../../core/base/errorHints.js';
import { warnOnce, DEV } from '../../core/base/validate.js';
import { follows } from '../../core/base/follows.js';
import { rigidQueries } from './rigidQueries.js';
import { rigidWorld, TerrainMap, setLocalPose, _I, _p, _q, _s, _pq } from './rigidWorld.js';

// Params of addBox / addBall / addHull
// A body lives in world space, a mesh's position in its parent's: register the world pose and write the pose back through the parent. A parent whose scale differs
// between axes would shear the rotation (and no body can follow it), so that is refused by name instead of drifting.
const _inv = new THREE.Matrix4();
const _rel = new THREE.Matrix4();
const _v3 = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _zero = { x: 0, y: 0, z: 0 };

function worldPose(mesh, who) {
  const P = mesh.parent;
  if (P) {
    P.updateWorldMatrix(true, false);
    P.matrixWorld.decompose(_p, _pq, _s);
    if (Math.abs(_s.x - _s.y) > 1e-4 || Math.abs(_s.x - _s.z) > 1e-4) {
      throw codedError(
        'rigid-misuse',
        `${who}: '${mesh.name || mesh.type}' sits under '${P.name || P.type}' whose world scale (${_s.x.toFixed(3)}, ${_s.y.toFixed(3)}, ${_s.z.toFixed(3)}) differs between axes; a body cannot follow a sheared parent. Make the parent's scale equal on all axes, or give the body a mesh outside it`,
      );
    }
  }
  mesh.updateWorldMatrix(true, false);
  mesh.matrixWorld.decompose(_p, _q, _s);
  return { p: _p, q: _q };
}

const ownSize = mesh => ownBox(mesh).getSize(_p).toArray();
const PHYSICS = { physics: true };   // stream source filter (shared, not rebuilt every step)
const BODY_KEYS = ['id', 'mass', 'friction', 'restitution', 'damping', 'angularDamping', 'fixed'];

export class RigidBodies {
  /**
   * terrainRing = chunk rings around each physics stream source that get terrain collision; buoyancyForce = buoyancy strength (1 = exactly floats); waterDrag = drag in water;
   * floatLine / floatDepth: buoyancy starts when the body center is below floatLine meters above the surface and peaks floatDepth meters deeper;
   * treeColliderHeight = trunk collision cylinder height; treeRadius = trunks get cylinders only in chunks within this many meters of the player or a non-fixed body;
   * playerCapsule { halfHeight, radius } = player capsule size (default derived from engine.movement radius / height);
   * fallbackFloor = the flat plane at y = 0 when the ground has no collision of its own (default true; false for a game with only its own bodies and solids)
   */
  constructor(engine, { gravity = -9.81, terrainRing = 1, buoyancy = true, buoyancyForce = 1.6, waterDrag = 2.5, floatLine = 0.3, floatDepth = 0.8,
    treeColliderHeight = 6, treeRadius = 16, playerCapsule, fallbackFloor = true } = {}) {
    const mv = engine.movement;   // default capsule uses the shared character radius / height: total height = 2 * halfHeight + 2 * radius
    this._capsuleRadiusGiven = playerCapsule?.radius != null;   // the mover follows the character's radius only when the game did not set one here
    playerCapsule ??= { halfHeight: Math.max(0.05, (mv.height - 2 * mv.radius) / 2), radius: mv.radius };
    this.engine = engine;
    this.gravity = gravity;
    this.terrainRing = terrainRing;
    this.buoyancy = buoyancy;
    this.buoyancyForce = buoyancyForce;
    this.waterDrag = waterDrag;
    this.playerCapsule = playerCapsule;
    this.floatLine = floatLine;
    this.floatDepth = floatDepth;
    this.treeColliderHeight = treeColliderHeight;
    this.treeRadius = treeRadius;
    this.fallbackFloor = fallbackFloor;
    this.rapier = null;
    this.world = null;
    this.bodies = [];                 // { body, mesh, enabled }
    /** @internal body handle -> entry for rays, rebuilt only after bodies changed (null): a ray cast every frame (aim, a camera probe) built a new Map each time */
    this._byHandle = null;
    /** @internal a session:end asked for a rebuild that world:load / afterLoad has not run yet (one rebuild per new game or load) */
    this._freshDue = false;
    this.terrain = new TerrainMap();  // chunk key -> { colliders: [] }, indexed by packed 20-bit int for O(1) zero-alloc step lookup
    /** @internal reused Rapier Ray for _raycast */
    this._ray = null;
    this.trees = new Map();           // chunk key -> { token, colliders }: trunk cylinders of the chunks near the player / bodies (see sync.js)
    this._anchors = [];
    this._treeMemo = [];
    this.groundTrees = new Map();     // 'x,z,r' -> cylinder collider: circles from ground.forEachCollider when the ground has no chunked collision
    /** @internal houses / pillars of the collision module as colliders (engine.collision.mirror, built on the first step: sync.js syncStatics) */
    this._statics = null;
    /** @internal mirror data -> collider, for those standing on the ground */
    this._onGround = new Map();
    /** @internal collider -> mirror data, for those with a layer: the rapier mover lets a body that passes it through */
    this._layered = new Map();
    /** @internal the sources of the copies above, checked on every read (_current) */
    this._collision = follows(() => engine.collision);
    this._level = follows(() => engine.ground.staticTrimeshes ?? null, () => engine.ground.staticVersion?.() ?? 0);
    this._standOn = follows(() => engine.ground, G => G.staticVersion?.() ?? 0);
    this._floor = follows(() => wantsFloor(this));
    /** @internal the world changed since Rapier last built its query structures, which it does only in a step */
    this._behind = false;
    /** @internal fixed solids of the collider3d contract: what they are, so every new world (init, _fresh) builds them; a collider only lives as long as its world */
    this._solids = new Set();
    this.vehicles = [];
    /** @internal numbers vehicles added without an id */
    this._vehicleSeq = 0;
    /** @internal id -> saved physics state of a body not built yet (the save part 'rigid'; claimed when a body with that id is added) */
    this._saved = new Map();
    this.ready = false;
  }

  /**
   * @internal Import and instantiate Rapier once. Started at install: the import plus WASM compile takes 0.8-1.1 s on a cold start;
   * beginning at install overlaps it with the world build instead of blocking start() behind it.
   */
  _wasm() {
    return (this._rapier ??= loadRapier());
  }

  /** @internal module hook */
  async init(signal) {
    if (this.ready) return;
    this.rapier = await this._wasm();
    if (signal?.aborted) return;   // unloaded while the WASM loaded: dispose ran with no world to free, so none may be made now (ctx.signal)
    this._newWorld();
    this.ready = true;
  }

  /** @internal some collider has a collision layer: the rapier mover only builds its pass-through filter then */
  get layered() {
    return this._layered.size > 0;
  }

  /** @internal The rapier mover asks for the player capsule to follow the character's radius; a radius the game set in rigid({ playerCapsule }) wins. Returns the radius in use */
  fitPlayerCapsule(radius) {
    if (this._capsuleRadiusGiven || radius === this.playerCapsule.radius) return this.playerCapsule.radius;
    // Written back, so a rebuilt world (_newWorld) makes the same capsule
    this.playerCapsule = { ...this.playerCapsule, radius };
    this.playerCollider.setRadius(radius);
    this.playerCollider.setTranslationWrtParent({ x: 0, y: this.playerCapsule.halfHeight + radius, z: 0 });
    return radius;
  }

  // ---------- Add bodies ----------
  /**
   * @internal Rapier loads during engine.start(): a body added before has no world. Dev throws at the call instead of letting
   * a null handle fail far away at crate.body.applyImpulse; release warns once and the add returns null.
   */
  _ready(call) {
    if (this.ready) return true;
    const msg = `engine.rigid.${call}() ran before physics was ready (Rapier loads during engine.start()). Add bodies after it: `
      + `\`await engine.start(); engine.rigid.${call}(mesh, { ... })\`, or inside engine.events.on('engine:ready', () => { ... })`;
    if (DEV) throw codedError('module-needs', msg);
    warnOnce(coded('module-needs', msg));
    return false;
  }

  _add(mesh, desc, { id, mass = 1, friction = 0.7, restitution = 0.1, damping = 0.05, angularDamping = 0.1, fixed = false } = {}) {
    // id names the body in the save part 'rigid': two live bodies with one id would load into each other
    if (id != null && this.bodies.some(b => b.id === id)) {
      throw codedError('rigid-misuse', `rigid: id '${id}' is already used by another body or vehicle; ids name the body in saves, pick a unique one (e.g. the world record id)`);
    }
    const R = this.rapier;
    const { p, q } = worldPose(mesh, 'rigid');
    // the pose registration comes first: a mesh another body or a character already owns throws here, before any Rapier body exists to leak
    let entry;
    const pose = this.engine._poses.add(
      mesh,
      at => { if (this.world) this.setPosition(entry, entry.place?.(at) ?? at); },
      () => entry.remove(),
      () => id != null ? `rigid body '${id}'` : 'a rigid body',
    );
    const bd = (fixed ? R.RigidBodyDesc.fixed() : R.RigidBodyDesc.dynamic())
      .setTranslation(p.x, p.y, p.z)
      .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
      .setLinearDamping(damping)
      .setAngularDamping(angularDamping)
      .setCanSleep(true);
    const body = this.world.createRigidBody(bd);
    desc.setFriction(friction).setRestitution(restitution).setMass(mass);
    const collider = this.world.createCollider(desc, body);   // desc is kept on the entry (_desc): _fresh rebuilds the collider from it
    if (!mesh.parent) this.engine.add(mesh, { owner: 'engine:rigid' });   // shadow casting/receiving follows the model's own settings (not forced)
    entry = {
      id, body, collider, mesh, object: mesh, enabled: true, volume: 0,
      damping, angularDamping, fixed, _x: p.x, _z: p.z, _desc: desc,
    };   // _x / _z: where sync.js looks for trunks to give it
    entry.remove = () => this._remove(entry);
    recordLocks(entry, body);
    this.bodies.push(entry);
    this._byHandle = null;
    this._behind = true;
    // a write to the record of this model lands here (world/views.js placed); with rigid gone first at dispose the model is on its own
    // entry.place: a template's copy says what a written place means for it (content/templates.js)
    entry._pose = pose;
    // a loaded save holds this body's state (it is built after the load, e.g. by a world presenter): it continues from there, not from the record's pose
    this._claim(entry);
    return entry;
  }

  /** Box. When size is omitted it is computed from the model bounding box */
  addBox(mesh, o = {}) {
    readParams('rigid.addBox()', keysSchema([...BODY_KEYS, 'size']), o);
    if (!this._ready('addBox')) return null;
    const s = o.size || ownSize(mesh);
    return this._add(mesh, this.rapier.ColliderDesc.cuboid(s[0] / 2, s[1] / 2, s[2] / 2), o);
  }

  /** Ball */
  addBall(mesh, o = {}) {
    readParams('rigid.addBall()', keysSchema([...BODY_KEYS, 'radius']), o);
    if (!this._ready('addBall')) return null;
    const r = o.radius ?? ownSize(mesh)[0] / 2;
    return this._add(mesh, this.rapier.ColliderDesc.ball(r), o);
  }

  /** Convex hull: auto-wrapped around the model shape (irregular objects such as rocks, barrels) */
  addHull(obj, o = {}) {
    readParams('rigid.addHull()', keysSchema(BODY_KEYS), o);
    if (!this._ready('addHull')) return null;
    obj.updateWorldMatrix(true, true);
    obj.matrixWorld.decompose(_p, _q, _s);
    const scale = _s.clone();
    _inv.copy(obj.matrixWorld).invert();
    const meshes = [];
    const collect = node => {
      if (node !== obj && !node.visible) return;
      if (node.isMesh && node.geometry?.attributes?.position) meshes.push(node);
      for (const child of node.children) collect(child);
    };
    collect(obj);
    let total = 0;
    for (const m of meshes) total += m.geometry.attributes.position.count;
    if (!total) {
      throw codedError('rigid-misuse', `rigid.addHull(): '${obj.name || obj.type}' has no visible mesh vertices to build a convex hull from`);
    }
    const pts = new Float32Array(total * 3);
    const v = new THREE.Vector3();
    let offset = 0;
    for (const m of meshes) {
      const pos = m.geometry.attributes.position;
      _rel.multiplyMatrices(_inv, m.matrixWorld);
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(_rel).multiply(scale);
        pts[offset++] = v.x;
        pts[offset++] = v.y;
        pts[offset++] = v.z;
      }
    }
    const desc = this.rapier.ColliderDesc.convexHull(pts);
    if (!desc) {
      throw codedError('rigid-misuse', `rigid.addHull(): '${obj.name || obj.type}' has degenerate/coplanar vertices that cannot form a convex hull; use addBox() instead`);
    }
    return this._add(obj, desc, o);
  }

  /**
   * Wheeled vehicle (Rapier ray-cast vehicle controller): id (stable, for saves; default vehicle1, vehicle2... in creation order), wheels, mass,
   * engineForce, brakeForce, maxSteer, suspension, seats (local seat positions, the first drives; default one at the chassis center), hideDriver
   * (default true; false keeps riders visible on their seats: bikes, open carts), camera; see Vehicles.js
   * @example const kart = engine.rigid.addWheeled(mesh, { wheels, seats: [[-0.4, 0.6, 0], [0.4, 0.6, 0]], hideDriver: false });
   */
  addWheeled(mesh, o) {
    readParams('rigid.addWheeled()', keysSchema(VEHICLE_KEYS), o);
    if (!this._ready('addWheeled')) return null;
    const { id = 'vehicle' + ++this._vehicleSeq, ...rest } = o;
    // id: the player's save names the vehicle it sits in by it, and the save part 'rigid' its body state (the unique check is _add's)
    const v = createVehicle(this, mesh, rest, id);
    v.remove = () => this._removeVehicle(v);
    this.vehicles.push(v);
    return v;
  }

  /** Remove a vehicle (the occupant exits first): called by vehicle.remove() */
  _removeVehicle(v) {
    if (!this.vehicles.includes(v)) return;
    for (const p of [...v.passengers]) p.exit({ force: true });
    v.driver?.exit({ force: true });
    v._use?.remove();
    v.gone = true;
    v._seatBook?.remove();
    this.vehicles = this.vehicles.filter(x => x !== v);
    this.world.removeVehicleController(v.controller);
    this._remove(v);
  }

  /**
   * Turn a skinned character limp, one call; rd.remove() returns it to animation. Its mover, animation, capsule and camera yield until then. @experimental
   * @param {any} who a Character, an NPC handle, a character id or a skinned Object3D
   * The rule 'ragdoll.graph' says which parts it has: 'humanoid' (default), a graph { part: { bone, parent, limits, mass } }, or false for none (returns null).
   * @param {{ impulse?: any, position?: any, bones?: Record<string, any>, limits?: Record<string, any>, mass?: number }} [o] impulse: a push (kg*m/s) on the part nearest position, else on the root part; bones: humanoid part -> bone name or bone, over the auto-detection; limits: part or kind ('lowerLeg') -> { bend, side, twist } as [min, max] radians from the bind pose; mass: whole body, default the graph's (humanoid 70 kg)
   * @example const rd = engine.rigid.ragdoll(player, { impulse: [0, 200, -300], position: hit.point }); engine.clock.after(4, () => rd.remove(), { channel: 'real' });
   */
  ragdoll(who, o) {
    if (!this._ready('ragdoll')) return null;
    return (this._ragdolls ??= new Ragdolls(this)).start(who, o);
  }

  /** Delete the body (called by entry.remove()); the model stays */
  _remove(entry) {
    const i = this.bodies.indexOf(entry);
    if (i < 0) return;
    entry.removed = true;
    this.world?.removeRigidBody(entry.body);   // no world: rigid left first at dispose and freed its bodies with it
    this.bodies.splice(i, 1);
    this._byHandle = null;
    this._behind = true;
    entry._pose.remove();
  }

  /** Push: impulse vector v (Vector3 / [x, y, z] / { x, y, z }) */
  impulse(entry, v) {
    if (!entry || entry.removed || !entry.body) return;
    const { x, y, z } = vec3(v);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
    _v3.x = x;
    _v3.y = y;
    _v3.z = z;
    entry.body.wakeUp();
    entry.body.applyImpulse(_v3, true);
  }

  /** Teleport to position (velocity zeroed) */
  setPosition(entry, position) {
    if (!entry || entry.removed || !entry.body) return;
    const { x, y, z } = vec3(position);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
    entry._x = x;
    entry._z = z;
    _v3.x = x;
    _v3.y = y;
    _v3.z = z;
    entry.body.setTranslation(_v3, true);
    entry.body.setLinvel(_zero, true);
    this._behind = true;
  }

  // ---------- Every fixed step ----------
  /** @internal module hook */
  step(dt) {
    if (!this.ready) return;
    const e = this.engine;
    const G = e.ground;
    const CH = G.chunkSize ?? 64;
    const chunked = !!G.chunkCollision;
    // the simulation runs on the world channel, like characters, walks and swarms: slow motion slows bodies and a hit-stop holds them. Collider upkeep below stays on real time
    const worldDt = e.time.dt('world');
    const focus = e.player ? e.player.position : e.focus;   // player-body: the player's own kinematic body follows the character, not engine.actor
    // terrain collision around physics stream sources: sync at once when their chunks change, otherwise check every 0.5 s (tree felling etc.)
    // compared in place against last step's cells (no array, no string key while nothing crosses a chunk border); the list is built only when syncing
    const memo = this._srcMemo || (this._srcMemo = []);
    const moved = cellsChanged(e.stream, memo, CH, this.terrainRing, PHYSICS);
    const n = memo.length;
    const treesMoved = chunked && treesChanged(this, focus, CH);
    this._syncT = (this._syncT || 0) + dt;
    if (moved || treesMoved || this._srcPending || this._syncT > 0.5) {
      const src = [];
      for (let i = 0; i < n; i += 3) src.push([memo[i], memo[i + 1], memo[i + 2]]);
      let pending = false;
      if (chunked) {
        pending = syncTerrain(this, src);
        pending = syncTrees(this, focus, CH) || pending;
      } else {
        syncGroundTrees(this, src, CH);
      }
      this._srcPending = pending;   // pending: chunks still waiting for their turn, sync again next step
      this._syncT = 0;
    }
    this._upkeep();
    if (this._jointsGone) {   // dev only (set in _fresh): the old world had the game's joints and nothing re-created one since the rebuild
      if (!this.world.impulseJoints.len()) {
        warnOnce(coded(
          'rigid-misuse',
          `rigid: ${this._jointsGone} joint(s) were freed with the old physics world by newGame / load and none was re-created. The engine rebuilds the world and does not copy joints: re-create them in a rigid:rebuilt listener ({ world }), between entry.body of the rebuilt bodies (recipes/11-physics.md, Joints)`,
        ));
      }
      this._jointsGone = 0;
    }
    // player capsule follows the player (the rapier mover computes collision and writes the position itself); turned off while driving to avoid colliding with the car
    if (e.player) {
      _v3.x = focus.x;
      _v3.y = focus.y;
      _v3.z = focus.z;
      this.playerBody.setNextKinematicTranslation(_v3);
    }
    // no player, no capsule: with no player nothing moves it, and it would sit as an invisible solid body at the origin
    const onFoot = !!e.player && !e.player.vehicle && !this._ragdolls?.holds(e.player);
    if (this.playerCollider.isEnabled() !== onFoot) this.playerCollider.setEnabled(onFoot);
    if (worldDt > 0) for (const v of this.vehicles) if (v.enabled) v._update(worldDt);

    // freeze bodies without terrain collision under them (unfrozen they would fall through)
    const waterCheck = worldDt > 0 && this.buoyancy;
    for (const b of this.bodies) {
      // a sleeping dry body is skipped (hot path), unless water has risen to it: a sleeper is never woken by Rapier for that, so it would never float
      if (b.enabled && b.body.isSleeping() && !b.wet && !(waterCheck && b.body.isDynamic() && this._underWater(b.body.translation()))) {
        if (chunked && !this._chunkReady(b._x, b._z)) {
          if (DEV) this._tellFrozen(b, b.body.translation(), CH);
          b.body.setEnabled(false);
          b.enabled = false;
        }
        continue;
      }
      const t = b.body.translation();
      b._x = t.x;
      b._z = t.z;
      const ok = !chunked || this._chunkReady(t.x, t.z);
      if (ok !== b.enabled) {
        if (DEV && !ok) this._tellFrozen(b, t, CH);
        b.body.setEnabled(ok);
        b.enabled = ok;
      }
      // buoyancy: the submerged part gets an upward force, and water adds drag
      if (waterCheck) {
        if (ok && b.body.isDynamic() && this._underWater(t)) {
          const depth = Math.min(1, (e.waterAt(t.x, t.z, t.y) + this.floatLine - t.y) / this.floatDepth);
          const m = b.body.mass();
          _imp.x = 0;
          _imp.y = -this.gravity * m * (this.buoyancyForce * depth) * worldDt;
          _imp.z = 0;
          b.body.applyImpulse(_imp, true);   // an impulse, not addForce: Rapier keeps forces until reset, and a reset would wipe the game's own thrust / wind on the same body
          if (!b.wet) {
            b.body.setLinearDamping(this.waterDrag);
            b.body.setAngularDamping(this.waterDrag);
            b.wet = true;
          }
        } else if (b.wet) {
          b.body.setLinearDamping(b.damping);
          b.body.setAngularDamping(b.angularDamping);
          b.wet = false;
        }
      }
    }

    if (worldDt > 0) {
      this.world.timestep = worldDt;
      this.world.step();
      this._behind = false;
    }

    const scene = e.scene;
    const sceneIdentity = scene.matrixWorld.equals(_I);
    for (const b of [...this.bodies]) {
      if (b.removed || !b.enabled || b.body.isSleeping() || b.ragdoll) continue;   // ragdoll parts are drawn by ragdoll.js, through the bones
      const t = b.body.translation();
      const r = b.body.rotation();
      setLocalPose(b.mesh, t, r, scene, sceneIdentity);
      this._fallen(b, t);
      if (b.removed) continue;
      // fell off terrain({ shape }): one terrain:void per fall, the game decides what next
      const under = t.y < e.ground.voidY();
      if (under && !b._void) e.events.emit('terrain:void', { who: b, position: { x: t.x, y: t.y, z: t.z } });
      if (!b.removed) b._void = under;
    }
    for (const v of this.vehicles) v._sync();
    this._ragdolls?.sync();
  }

  get stats() {
    const active = this.bodies.filter(b => b.enabled && !b.body.isSleeping()).length;
    return { bodies: this.bodies.length, active, colliders: this.world ? this.world.colliders.len() : 0 };
  }
}

Object.assign(RigidBodies.prototype, rigidQueries, rigidWorld);

const RIGID_PARAMS = keysSchema(['gravity', 'terrainRing', 'buoyancy', 'buoyancyForce', 'waterDrag', 'floatLine', 'floatDepth', 'treeColliderHeight', 'treeRadius', 'playerCapsule', 'fallbackFloor']);

/** Real physics module (Rapier). Installs as engine.rigid. Requires collision() to be installed first */
export function rigid(opts = {}) {
  readParams('rigid', RIGID_PARAMS, opts);
  let r = null;
  return {
    name: 'rigid', skipKind: 'none', type: 'world', provides: ['rigid', 'collider3d'], params: RIGID_PARAMS, options: opts, label: 'Physics', noSkip: 'bodies rest while time jumps (stepping seconds of physics would only scatter them)', optional: ['interactions', 'cameraRig', 'characters', 'world'], requires: ['collision'],
    install(e, ctx) {
      e.i18n.add(STRINGS);
      e.i18n.add({ 'zh-CN': { 'module.rigid': '物理引擎' }, en: { 'module.rigid': 'physics' } });
      r = new RigidBodies(e, opts);
      r._fall = ctx.rule('fall', false, ['rescue']);   // shared with characters: one rule for everything that falls out of the world; no rescue unless the game chose it
      r._graph = ctx.rule('ragdoll.graph', 'humanoid');
      r._wasm().catch(() => {});   // start loading now (see _wasm); a failure surfaces in init, which awaits the same promise
      ctx.budget.metric('rigidBodies', () => r.bodies.length);
      ctx.stream.addReadyCheck('rigid', s => !s.physics || r.ready && r.readyAt(s));   // a physics stream source waits for the collider under it
      ctx.feeds('interactions', () => { for (const v of r.vehicles) v._offerSeat?.(); });
      ctx.track(e.rays.addProvider((o, d, far) => r._raycast(o, d, far)));   // engine.raycast(..., { targets: 'all' }) includes rigid bodies
      // A refused load (session:failed) leaves the game as it was, physics included: no afterLoad runs after a rollback, so the state its rigid part read back is claimed here.
      ctx.track(e.events.on('ground:change', b => { r._srcPending = true; restandStatics(r, b); }));   // dug or raised ground: colliders follow on the next step, not at the half-second check a body could fall through
      ctx.track(e.events.on('session:failed', () => { r._freshDue = false; r._claimSaved(); }));
      ctx.saves.define('rigid', { notAtomic: 'the physics world is stepped, not written: a load cannot rewind what the bodies did', save: () => r._saveState(), load: d => r._loadState(d) });
      return r;
    },
    // a new playthrough / a load is a fresh page for physics too (_fresh), rebuilt once per load: sessionEnd only marks it due. With the world
    // module the rebuild runs in worldLoad, after the load removed the records' bodies, so the rebuilt world gets them back in view order; without
    // it, afterLoad (newGame / load / quit all apply a save) runs it. Rebuilding in both steps built the world twice per new game.
    sessionEnd() { r._freshDue = true; },
    worldLoad() { r._fresh(); },
    afterLoad() { if (r._freshDue) r._fresh(); r._ragdolls?.load(); r._claimSaved(); },   // after every part loaded and _fresh rebuilt the world (world:load is emitted inside the world part's load)
    async init(e, ctx) { await r.init(ctx.signal); ctx.whileCompiling(() => warmRapier(r.rapier)); },
    counts() { return r.bodies.length; },   // engine.counts().rigid
    // bodies by type and what they are doing: sleeping = at rest (normal), frozen = disabled because no terrain collider is under them yet (they wait, not fall)
    describe() {
      const B = r.bodies, n = f => B.filter(f).length;
      return {
        ready: r.ready, bodies: B.length, dynamic: n(b => !b.fixed), fixed: n(b => b.fixed), sleeping: n(b => b.enabled && b.body.isSleeping()),
        frozen: n(b => !b.enabled), vehicles: r.vehicles.length, colliders: r.world ? r.world.colliders.len() : 0,
        ...(r._ragdolls?.live.size && { ragdolls: r._ragdolls.live.size }), ...(r._solids.size && { solids: r._solids.size }),
      };
    },
    fixed(dt) { r.step(dt); },
    // a vehicle lives in this world: its riders get out while the seat and the exit can still be read, or they would read a freed solver every step
    dispose() {
      for (const v of [...r.vehicles]) r._removeVehicle(v);
      r._ragdolls?.dispose();
      for (const b of [...r.bodies]) r._remove(b);
      r.world?.free();
      r.world = null;
    },   // every body lets go of its mesh's pose, or a new rigid could not take the same mesh
  };
}

export const handRolled = [{ kind: 'physics', docRef: 'recipes/11-physics.md §3', seen: 'a physics library of its own', use: 'rigid(): bodies, joints and vehicles on the engine step, shared with collision and saves', quiet: /\b(engine|e|eng|ctx)\.rigid\b|\brigid\(\s*[{)]/, raw: /\bfrom\s+['"](?:cannon-es|cannon|ammo\.js|@dimforge\/rapier3d(?:-compat)?|oimo|matter-js)['"]/ }];
