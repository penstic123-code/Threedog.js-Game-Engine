// Real physics (Rapier): objects that topple, roll, get pushed and float on water.
//
// Split from colliders() (engine.colliders, cheap walking collision covering the whole map): this is dynamic-body physics, more costly, simulated only for
// chunks within +-terrainRing of each physics engine.stream source (the player, a teleport destination; never a camera-only source).
// The player is a kinematic capsule: it pushes crates and balls but is not pushed by them.
//
// const crate = engine.rigid.add(mesh, { shape: 'box', mass: 5 });     // crate
// const ball  = engine.rigid.add(mesh, { shape: 'ball', radius: 0.4, restitution: 0.6 });
// engine.rigid.impulse(ball, [0, 3, 5]);                     // kick (impulse vector: Vector3 / [x, y, z] / { x, y, z })
// Returns an entry (handle) { body, collider, mesh (= object, position written by physics), remove() }: remove only deletes the body; the model is yours
// (shadow settings are untouched too). The other way round a body follows its model: engine.remove of the model, or of a parent such as a level's root, takes the body too
// const car = engine.rigid.addWheeled(carMesh, { wheels: [...] });   // vehicle, see Vehicles.js; engine.players.local.character.enter(car) to board; car.remove()
// Ray: once installed, engine.rays.cast(origin, direction, { targets: 'all' }) also hits rigid bodies (hit carries entry, kind: 'rigid'); no separate entry point.
//
// Rapier is downloaded on demand at start() (about 1.5MB); games without physics never load it.
import * as THREE from 'three/webgpu';
import { vec3 } from '../../core/base/math.js';
import { attachBorrowed } from '../../core/scene/ownedTree.js';
import { worldGravity } from '../../core/scene/movement.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { cellsChanged } from '../../core/stream/streamCells.js';
import { createVehicle, VEHICLE_KEYS } from './Vehicles.js';
import { ownBox } from './ownBox.js';
import { syncTerrain, syncTrees, treesChanged, syncGroundTrees, resetGroundCopies, restandStatics, inRegion, wantsFloor, recordLocks } from './sync.js';
import { loadRapier, warmRapier, refreshQueries } from './rapierCompat.js';
import { Ragdolls } from './ragdoll.js';
import { codedError, coded } from '../../core/base/errorHints.js';
import { warnOnce, DEV } from '../../core/base/validate.js';
import { follows } from '../../core/base/follows.js';
import { substeps, autoCcd, MAX_SUBSTEPS } from './stepping.js';
import { rigidQueries } from './rigidQueries.js';
import { rigidWorld, TerrainMap, setLocalPose, _I, _p, _q, _s, _pq } from './rigidWorld.js';

// Params of add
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
   * terrainRing = chunk rings around each physics stream source that get terrain collision; waterDensity = kg/m3 of the water buoyancy pushes with (a body's own density is its
   * mass over the volume of its model's box, so a heavier body sinks deeper and iron sinks); waterDrag = drag in water;
   * fallbackFloor = the flat plane at y = 0 when the ground has no collision of its own (default true; false for a game with only its own bodies and solids)
   */
  constructor(engine, { terrainRing = 1, buoyancy = true, waterDensity = 1000, waterDrag = 2.5,
    fallbackFloor = true } = {}) {
    const mv = engine.movement;   // default capsule uses the shared character radius / height: total height = 2 * halfHeight + 2 * radius
    const playerCapsule = { halfHeight: Math.max(0.05, (mv.height - 2 * mv.radius) / 2), radius: mv.radius };   // the local player's collider, resized to its character's radius (fitPlayerCapsule)
    this.engine = engine;
    this.terrainRing = terrainRing;
    this.buoyancy = buoyancy;
    this.waterDensity = waterDensity;
    this.waterDrag = waterDrag;
    this.playerCapsule = playerCapsule;
    this.fallbackFloor = fallbackFloor;
    this.rapier = null;
    this.world = null;
    this._bodies = [];                 // { body, mesh, enabled }
    this._swimmers = [];               // the bodies in water this step, pushed up once per substep
    /** @internal body handle -> entry for rays, rebuilt only after bodies changed (null): a ray cast every frame (aim, a camera probe) built a new Map each time */
    this._byHandle = null;
    /** @internal a session:end asked for a rebuild that world:load / afterLoad has not run yet (one rebuild per new game or load) */
    this._freshDue = false;
    this.terrain = new TerrainMap();  // chunk key -> { colliders: [] }, indexed by packed 20-bit int for O(1) zero-alloc step lookup
    /** @internal reused Rapier Ray for _raycast */
    this._ray = null;
    this.trees = new Map();           // chunk key -> { token, colliders }: trunk cylinders of the chunks in the physics region (see sync.js)
    this._anchors = [];
    this._treeMemo = [];
    /** @internal anchors at the last look at which statics are in range, and a number that goes up when they moved (sync.js regionStamp) */
    this._regionAt = [];
    this._regionStamp = 0;
    this.groundTrees = new Map();     // 'x,z,r' -> cylinder collider: circles from ground.forEachCollider when the ground has no chunked collision
    /** @internal houses / pillars of the colliders module as colliders (engine.colliders.mirror, built on the first step: sync.js syncStatics) */
    this._statics = null;
    /** @internal mirror data -> collider, for those standing on the ground */
    this._onGround = new Map();
    /** @internal collider -> mirror data, for those with a layer: the rapier mover lets a body that passes it through */
    this._layered = new Map();
    this._solidColliders = new Set();   // the Rapier colliders of tilted solids (colliders.add), the lineClear half that is not ground
    /** @internal the sources of the copies above, checked on every read (_current) */
    this._collision = follows(() => engine.colliders);
    this._level = follows(() => engine.ground.staticTrimeshes ?? null, () => engine.ground.staticVersion?.() ?? 0);
    this._standOn = follows(() => engine.ground, G => G.revision());
    this._resetGround = () => resetGroundCopies(this);
    this._floor = follows(() => wantsFloor(this));
    /** @internal the world changed since Rapier last built its query structures, which it does only in a step */
    this._behind = false;
    /** @internal fixed solids of engine.colliders (tilted boxes and balls): what they are, so every new world (init, _fresh) builds them; a collider only lives as long as its world */
    this._solids = new Set();
    this.vehicles = [];
    this._vehicleObserver = null;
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

  /** @internal Is (x, z) inside the physics region (within REGION of an anchor; `was` widens it by REGION_KEEP so a body on the border does not flip): the engine's pick between the grid and Rapier movers (characters/movers/auto.js) */
  inRegion(x, z, was = false) { return inRegion(this, x, z, was); }

  /** @internal The rapier mover asks for the local player's capsule to follow its character's radius */
  fitPlayerCapsule(radius) {
    if (radius === this.playerCapsule.radius) return;
    // Written back, so a rebuilt world (_newWorld) makes the same capsule
    this.playerCapsule = { ...this.playerCapsule, radius };
    this.playerCollider.setRadius(radius);
    this.playerCollider.setTranslationWrtParent({ x: 0, y: this.playerCapsule.halfHeight + radius, z: 0 });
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

  _add(mesh, desc, { id, mass = 1, friction = 0.7, restitution = 0.1, damping = 0.05, angularDamping = 0.1, fixed = false } = {}, setup) {
    // id names the body in the save part 'rigid': two live bodies with one id would load into each other
    if (id != null && this._bodies.some(b => b.id === id)) {
      throw codedError('rigid-misuse', `rigid: id '${id}' is already used by another body or vehicle; ids name the body in saves, pick a unique one (e.g. the world record id)`);
    }
    const R = this.rapier;
    const { p, q } = worldPose(mesh, 'rigid');
    // the pose registration comes first: a mesh another body or a character already owns throws here, before any Rapier body exists to leak
    const pending = this._saved.get(id);
    const start = pending && [mesh.position.clone(), mesh.quaternion.clone()];
    let entry, body, detach;
    const pose = this.engine._poses.add(
      mesh,
      at => { if (this.world) this.setPosition(entry, entry.place?.(at) ?? at); },
      () => entry.remove(),
      () => id != null ? `rigid body '${id}'` : 'a rigid body',
    );
    try {
      const bd = (fixed ? R.RigidBodyDesc.fixed() : R.RigidBodyDesc.dynamic())
        .setTranslation(p.x, p.y, p.z)
        .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
        .setLinearDamping(damping)
        .setAngularDamping(angularDamping)
        .setCanSleep(true);
      body = this.world.createRigidBody(bd);
      desc.setFriction(friction).setRestitution(restitution).setMass(mass);
      const collider = this.world.createCollider(desc, body);   // desc is kept on the entry (_desc): _fresh rebuilds the collider from it
      entry = {
        id, body, collider, mesh, object: mesh, enabled: true, volume: 0,
        damping, angularDamping, fixed, _x: p.x, _z: p.z, _desc: desc,
      };   // _x / _z: where sync.js looks for trunks to give it
      entry.remove = () => this._remove(entry);
      recordLocks(entry, body);
      this._bodies.push(entry);
      this._byHandle = null;
      this._behind = true;
      // a write to the record of this model lands here (world/views.js placed); with rigid gone first at dispose the model is on its own
      // entry.place: a template's copy says what a written place means for it (content/templates.js)
      entry._pose = pose;
      if (!mesh.parent) detach = attachBorrowed(this.engine, mesh, 'engine:rigid');
      if (entry.removed) throw codedError('rigid-misuse', 'The model was removed while its body was being added');
      this._claim(entry);
      setup?.(entry);
      return entry;
    } catch (error) {
      if (entry && this._bodies.includes(entry)) entry.remove();
      else if (!entry?.removed) {
        if (body) this.world.removeRigidBody(body);
        pose.remove();
      }
      detach?.();
      if (pending) {
        this._saved.set(id, pending);
        mesh.position.copy(start[0]);
        mesh.quaternion.copy(start[1]);
      }
      throw error;
    }
  }

  /**
   * One dynamic body for a model: shape 'box' (size [w, h, d], default the model's bounding box), 'ball' (radius, default from the box) or 'hull' (convex hull
   * wrapped around the model's visible meshes: rocks, barrels). Default shape 'box'. null only when physics is not ready in a release build.
   */
  add(mesh, o = {}) {
    const { shape = 'box' } = o;
    if (!['box', 'ball', 'hull'].includes(shape)) throw codedError('rigid-misuse', `rigid.add(): shape must be 'box', 'ball' or 'hull', got ${JSON.stringify(shape)}`);
    readParams('rigid.add()', keysSchema([...BODY_KEYS, 'shape', ...(shape === 'box' ? ['size'] : shape === 'ball' ? ['radius'] : [])]), o);
    if (!this._ready('add')) return null;
    if (shape === 'hull') return this._add(mesh, this._hull(mesh), o);
    if (shape === 'ball') return this._add(mesh, this.rapier.ColliderDesc.ball(o.radius ?? ownSize(mesh)[0] / 2), o);
    const s = o.size || ownSize(mesh);
    return this._add(mesh, this.rapier.ColliderDesc.cuboid(s[0] / 2, s[1] / 2, s[2] / 2), o);
  }

  /** @internal The convex hull collider desc around a model's visible meshes */
  _hull(obj) {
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
      throw codedError('rigid-misuse', `rigid.add({ shape: 'hull' }): '${obj.name || obj.type}' has no visible mesh vertices to build a convex hull from`);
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
      throw codedError('rigid-misuse', `rigid.add({ shape: 'hull' }): '${obj.name || obj.type}' has degenerate/coplanar vertices that cannot form a convex hull; use shape: 'box' instead`);
    }
    return desc;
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
    const seq = this._vehicleSeq;
    const { id = 'vehicle' + ++this._vehicleSeq, ...rest } = o;
    try { return createVehicle(this, mesh, rest, id); }
    catch (err) {
      if (o.id === undefined && this._vehicleSeq === seq + 1) this._vehicleSeq = seq;
      throw err;
    }
  }

  _bindVehicle(v) {
    v.remove = () => this._removeVehicle(v);
    this.vehicles.push(v);
    const observer = this._vehicleObserver?.(v, v._seatRadius);
    if (v.removed) {
      observer?.remove(false);
      throw codedError('rigid-misuse', 'The vehicle was removed while its seats were being attached');
    }
    v._observer = observer;
  }

  /** @internal Attach a consumer for existing and future chassis, without importing gameplay. */
  observeVehicles(bind) {
    const remove = () => {
      if (this._vehicleObserver !== bind) return;
      this._vehicleObserver = null;
      for (const v of this.vehicles) { v._observer?.remove(false); v._observer = null; }
    };
    if (this._vehicleObserver) throw codedError('rigid-misuse', 'rigid.observeVehicles(): remove the previous observer before attaching another');
    this._vehicleObserver = bind;
    try { for (const v of this.vehicles) v._observer = bind(v, v._seatRadius); }
    catch (err) { remove(); throw err; }
    return { remove };
  }

  /** Remove a vehicle (the occupant exits first): called by vehicle.remove() */
  _removeVehicle(v) {
    if (!this.vehicles.includes(v)) return;
    v._observer?.remove();
    v.gone = true;
    this.vehicles = this.vehicles.filter(x => x !== v);
    this.world.removeVehicleController(v.controller);
    this._remove(v);
  }

  /**
   * Turn a skinned character limp, one call; rd.remove() returns it to animation. Its mover, animation, capsule and camera yield until then. @experimental
   * @param {any} who a Character, an NPC handle, a character id or a skinned Object3D
   * The rule 'ragdoll.graph' says which parts it has: 'humanoid' (default), a graph { part: { bone, parent, limits, mass } }, or false for none (returns null).
   * @param {{ impulse?: any, position?: any, bones?: Record<string, any>, limits?: Record<string, any>, mass?: number }} [o] impulse: a push (kg*m/s) on the part nearest position, else on the root part; bones: humanoid part -> bone name or bone, over the auto-detection; limits: part or kind ('lowerLeg') -> { bend, side, twist } as [min, max] radians from the bind pose; mass: whole body, default the graph's (humanoid 70 kg)
   * @example const rd = engine.rigid.ragdoll(player, { impulse: [0, 200, -300], position: hit.point }); engine.time.after(4, () => rd.remove(), { channel: 'real' });
   */
  ragdoll(who, o) {
    if (!this._ready('ragdoll')) return null;
    return (this._ragdolls ??= new Ragdolls(this)).start(who, o);
  }

  /** Delete the body (called by entry.remove()); the model stays */
  _remove(entry) {
    const i = this._bodies.indexOf(entry);
    if (i < 0) return;
    entry.removed = true;
    this.world?.removeRigidBody(entry.body);   // no world: rigid left first at dispose and freed its bodies with it
    this._bodies.splice(i, 1);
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

  /**
   * @internal Terrain and trunk colliders around the physics stream sources: sync at once when their chunks change, otherwise check every 0.5 s (tree felling etc.).
   * Run every fixed step, and once after a load (afterLoad): movers run before this in a step, and a rebuilt world has no ground yet, so without it the first step
   * after a load walked on the grid mover (readyAt false) and "save, load, walk on" differed from "walk on". all: build every chunk and trunk now, no per-step budget (after a load)
   */
  _syncGround(dt, all = false) {
    // A query without a step only refreshes a replaced ground. Do not spend the chunk budget on each ray.
    const changed = this._standOn.sync(this._resetGround);
    if (dt === undefined && !changed) return;
    const e = this.engine, G = e.ground;
    const CH = G.chunkSize ?? 64;
    const chunked = !!G.chunkCollision;
    // compared in place against last step's cells (no array, no string key while nothing crosses a chunk border); the list is built only when syncing
    const memo = this._srcMemo || (this._srcMemo = []);
    const moved = cellsChanged(e.stream, memo, CH, this.terrainRing, PHYSICS);
    const n = memo.length;
    const treesMoved = chunked && treesChanged(this, CH);
    this._syncT = (this._syncT || 0) + (dt ?? 0);
    if (moved || treesMoved || this._srcPending || this._syncT > 0.5) {
      const src = [];
      for (let i = 0; i < n; i += 3) src.push([memo[i], memo[i + 1], memo[i + 2]]);
      let pending = false;
      if (chunked) {
        pending = syncTerrain(this, src, all);
        pending = syncTrees(this, CH, all) || pending;
      } else {
        syncGroundTrees(this, src, CH);
      }
      this._srcPending = pending;   // pending: chunks still waiting for their turn, sync again next step
      this._syncT = 0;
    }
  }

  get terrainRing() { return this._terrainRing; }
  set terrainRing(terrainRing) { this._terrainRing = readParams('rigid', RIGID_PARAMS, { terrainRing }).terrainRing; }

  // ---------- Every fixed step ----------
  /** @internal module hook */
  step(dt) {
    if (!this.ready) return;
    const e = this.engine;
    const G = e.ground;
    const CH = G.chunkSize ?? 64;
    const chunked = !!G.chunkCollision;
    // the simulation runs on the world channel, like characters, walks and swarms: slow motion slows bodies and a hit-stop holds them. Collider upkeep below stays on real time
    // the substeps decide how much simulated time this step covers: past MAX_SUBSTEPS that is less than the channel asked, and forces (vehicles, buoyancy) are applied per substep so they match what the world really advances
    const sub = substeps(e.time.dt('world'), dt), worldDt = sub.count * sub.dt;
    this._sub = sub;
    const me = e.players?.local?.character, focus = me ? me.position : e.view.focus;   // the local player's kinematic body follows its character
    this._syncGround(dt);
    this._upkeep();
    if (this._jointsGone) {   // dev only (set in _fresh): the old world had the game's joints and nothing re-created one since the rebuild
      if (!this.world.impulseJoints.len()) {
        warnOnce(coded(
          'rigid-misuse',
          `rigid: ${this._jointsGone} joint(s) were freed with the old physics world by newGame / load and none was re-created. The engine rebuilds the world and does not copy joints: re-create them in a rigid:rebuilt listener ({ world }), between entry.body of the rebuilt bodies (recipes/13-physics.md, Joints)`,
        ));
      }
      this._jointsGone = 0;
    }
    // player capsule follows the player (the rapier mover computes collision and writes the position itself); turned off while driving to avoid colliding with the car
    if (me) {
      _v3.x = focus.x;
      _v3.y = focus.y;
      _v3.z = focus.z;
      this.playerBody.setNextKinematicTranslation(_v3);
    }
    // no player, no capsule: with no player nothing moves it, and it would sit as an invisible solid body at the origin
    const onFoot = !!me && !me.vehicle && !this._ragdolls?.holds(me);
    if (this.playerCollider.isEnabled() !== onFoot) this.playerCollider.setEnabled(onFoot);
    
    // freeze bodies without terrain collision under them (unfrozen they would fall through)
    const waterCheck = worldDt > 0 && this.buoyancy;
    const swimmers = this._swimmers; swimmers.length = 0;   // the wet bodies, pushed up once per substep below
    for (const b of this._bodies) {
      // a sleeping dry body is skipped (hot path), unless water has risen to it: a sleeper is never woken by Rapier for that, so it would never float
      if (b.enabled && b.body.isSleeping() && !b.wet && !(waterCheck && b.body.isDynamic() && this._underWater(b, b.body.translation()))) {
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
      // buoyancy (pushed per substep below): each sample point under the bottom of the body is pushed up by how far under the surface its column is, so a long hull gets a torque from the waves; water adds drag
      if (waterCheck) {
        const near = ok && b.body.isDynamic() && this._underWater(b, t);
        if (near) swimmers.push(b);   // a body that bobs up out of the water or dips back in within this step still gets its push in the substeps it is under
        if (near && this._buoy(b, t, 0)) {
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
      autoCcd(this, sub.dt);
      this.world.timestep = sub.dt;
      this.world.gravity = { x: 0, y: worldGravity(e), z: 0 };   // engine.mod('world.gravity') may have changed since the last step
      for (let i = 0; i < sub.count; i++) {
        // the vehicle controller runs once per substep with the substep's dt (Rapier: updateVehicle(dt) goes before the world.step() of that same dt), so suspension and tyres
        // are updated as often as the chassis moves: the same car drives the same at any time scale
        for (const v of this.vehicles) if (v.enabled) v._update(sub.dt);
        for (const b of swimmers) this._buoy(b, b.body.translation(), sub.dt);
        this.world.step();
      }
      this._behind = false;
    }

    const scene = e.scene;
    scene.updateWorldMatrix(true, false);
    const sceneIdentity = scene.matrixWorld.equals(_I);
    for (const b of [...this._bodies]) {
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
    const active = this._bodies.filter(b => b.enabled && !b.body.isSleeping()).length;
    return { bodies: this._bodies.length, active, colliders: this.world ? this.world.colliders.len() : 0 };
  }
}

Object.assign(RigidBodies.prototype, rigidQueries, rigidWorld);

// One source enumerates (2n+1)^2 candidates synchronously, including during save restoration.
const RIGID_PARAMS = keysSchema(['terrainRing', 'buoyancy', 'waterDensity', 'waterDrag', 'fallbackFloor'], {}, {
  terrainRing: { type: 'int', min: 0, max: 32, default: 1, desc: 'Collision chunk rings per physics stream source' },
});

/** Real physics module (Rapier). Installs as engine.rigid. Requires colliders() to be installed first */
export function rigid(opts = {}) {
  readParams('rigid', RIGID_PARAMS, opts);
  let r = null;
  return {
    name: 'rigid', skipKind: 'none', type: 'world', provides: ['rigid'], params: RIGID_PARAMS, options: opts, label: 'Physics', noSkip: 'bodies rest while time jumps (stepping seconds of physics would only scatter them)', optional: ['characters', 'world'], requires: ['colliders', '@streaming'],
    install(e, ctx) {
      e.i18n.set({ 'zh-CN': { 'module.rigid': '物理引擎' }, en: { 'module.rigid': 'physics' } });
      r = new RigidBodies(e, opts);
      r._fall = ctx.rule('fall', false, ['rescue']);   // shared with characters: one rule for everything that falls out of the world; no rescue unless the game chose it
      r._graph = ctx.rule('ragdoll.graph', 'humanoid');
      e.colliders.solids = r;   // tilted boxes and balls (colliders.add), and the Rapier half of colliders.sweep / overlap, are held here
      ctx.track({ remove() { if (e.colliders.solids === r) e.colliders.solids = null; } });
      r._wasm().catch(() => {});   // start loading now (see _wasm); a failure surfaces in init, which awaits the same promise
      ctx.budget?.metric('rigidBodies', () => r._bodies.length);
      ctx.stream.addReadyCheck('rigid', s => !s.physics || r.ready && r.readyAt(s));   // a physics stream source waits for the collider under it
      if (e.rays) ctx.track(e.rays.addProvider((o, d, far) => r._raycast(o, d, far)));   // engine.rays.cast(..., { targets: 'all' }) includes rigid bodies
      // A refused load (session:failed) leaves the game as it was, physics included: no afterLoad runs after a rollback, so the state its rigid part read back is claimed here.
      ctx.track(e.events.on('ground:change', b => { r._srcPending = true; restandStatics(r, b); }));   // dug or raised ground: colliders follow on the next step, not at the half-second check a body could fall through
      ctx.track(e.events.on('session:failed', () => { r._freshDue = false; r._claimSaved(); }));
      ctx.saves?.define('rigid', { scope: 'local', initial: {}, notAtomic: 'the physics world is stepped, not written: a load cannot rewind what the bodies did', save: () => r._saveState(), load: d => r._loadState(d) });
      return r;
    },
    // a new playthrough / a load is a fresh page for physics too (_fresh), rebuilt once per load: sessionEnd only marks it due. With the world
    // module the rebuild runs in worldLoad, after the load removed the records' bodies, so the rebuilt world gets them back in view order; without
    // it, afterLoad (newGame / load / quit all apply a save) runs it. Rebuilding in both steps built the world twice per new game.
    sessionEnd() { r._freshDue = true; },
    worldLoad() { r._fresh(); },
    afterLoad() { if (r._freshDue) r._fresh(); r._ragdolls?.load(); r._claimSaved(); r._syncGround(0, true); refreshQueries(r.world); },   // after every part loaded and _fresh rebuilt the world (world:load is emitted inside the world part's load)
    async init(e, ctx) { await r.init(ctx.signal); ctx.whileCompiling(() => warmRapier(r.rapier)); },
    counts() { return r._bodies.length; },   // engine.dev.counts().rigid
    // bodies by type and what they are doing: sleeping = at rest (normal), frozen = disabled because no terrain collider is under them yet (they wait, not fall)
    describe() {
      const B = r._bodies, n = f => B.filter(f).length;
      return {
        ready: r.ready, ...(r._sub?.count > 1 && { substeps: r._sub.count }), ...(r._sub?.slowed && { slowed: 'world time scale is above ' + MAX_SUBSTEPS + ' substeps; the simulation runs slower than asked' }), bodies: B.length, dynamic: n(b => !b.fixed), fixed: n(b => b.fixed), sleeping: n(b => b.enabled && b.body.isSleeping()),
        frozen: n(b => !b.enabled), vehicles: r.vehicles.length, colliders: r.world ? r.world.colliders.len() : 0,
        ...(r._ragdolls?.live.size && { ragdolls: r._ragdolls.live.size }), ...(r._solids.size && { solids: r._solids.size }),
      };
    },
    fixed(dt) { r.step(dt); },
    // a vehicle lives in this world: its riders get out while the seat and the exit can still be read, or they would read a freed solver every step
    dispose() {
      for (const v of [...r.vehicles]) r._removeVehicle(v);
      r._ragdolls?.dispose();
      for (const b of [...r._bodies]) r._remove(b);
      r.world?.free();
      r.world = null;
    },   // every body lets go of its mesh's pose, or a new rigid could not take the same mesh
  };
}

export const handRolled = [{ kind: 'physics', docRef: 'recipes/13-physics.md §3', seen: 'a physics library of its own', use: 'rigid(): bodies, joints and vehicles on the engine step, shared with colliders and saves', quiet: /\b(engine|e|eng|ctx)\.rigid\b|\brigid\(\s*[{)]/, raw: /\bfrom\s+['"](?:cannon-es|cannon|ammo\.js|@dimforge\/rapier3d(?:-compat)?|oimo|matter-js)['"]/ }];
