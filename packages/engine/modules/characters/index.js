// Characters module: the character body of a player (players.add({ body: { ... } }): keyboard/stick drive, camera follow, footsteps, enter/exit vehicles) and NPCs (schedule, pathfinding, dialogue).
// The pathfinding entry for game code is engine.characters.findPath (asynchronous): uses the navmesh if nav is installed and ready, else A* (astar.js is an internal fallback, not
// exported) over the portal graph of pathCoarse.js for long ways.
// NPC facts live in engine.world (kind 'npc'), the model is just a presentation when near (see the top of NPC.js).
// A player's character body is also a world record (kind 'player', id 'player' by default): position, facing, motion state and current vehicle live in the record and are saved with world;
// world splits near / far by it by default.
// Only the mover changes the player's position (Character.move / placeAt / enter / exit), then writes back to the record; loading places the player back by the
// record. Both are world records, so the module requires world(): use() says so at install, not players.add at runtime (openWorld() installs both).
// Vehicles are used through an interface (the { object, speed, drive(), seatPosition(), exitPosition() } returned by rigid.addWheeled); rigid is not imported
// here.
import { Character } from './Character.js';
import { rideCamera } from './rideCamera.js';
import { checkBody, makeBody, holdBody, walkDrive } from './player.js';
import { NPCManager, NPC } from './NPC.js';
import { releaseStandMaterials } from './npcView.js';
import { findSpawn, moveInput } from './moveHelpers.js';
import { AsyncPaths } from './pathAsync.js';
import { alongRoute } from './routeWalk.js';
import { needMaterial } from '../../core/base/validate.js';
import { builtInSounds } from '../../core/assets/assetManifest.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { codedError } from '../../core/base/errorHints.js';
import { addSupport, clearSupports, carryRiders, beginMove, endMove, groundAt } from './movers/support.js';
import { moveStacks, ownState } from './movers/common.js';
import { STRINGS } from './playerStrings.js';
import { addVehicle, stepSeats, vehicleById } from './seat.js';
import { footstepSynth, stepSound } from './footsteps.js';
import { isEngineMade } from '../../render/patches.js';
import { keepPart } from '../../core/base/freeParts.js';
import { capsuleDefault, capsuleMaterial } from './proceduralRig.js';
export { Character, NPC };

/**
 * Characters module. Once installed:
 *   engine.players.add({ body: { spawn: {x, z}, colors, model, clips } })  → player (engine.players.local.character is its Character)
 *   engine.characters.npcs.add({ id, name, schedule, interact, ... })                       → NPC handle (needs npcs: true, on by default; data lives in engine.world)
 *   npc.remove() (the handle add returned; or engine.world.remove(id)); player.remove()
 *   three.js object of player and NPC: .root (Group), position .position (Vector3); spawn / position accept a Vector3 directly
 *   When an NPC is far it has no model: npc.root is null, npc.position is the data position
 */

const CHARACTERS_PARAMS = keysSchema(['npcs', 'npcTiers', 'animation', 'fall']);

/**
 * The object behind engine.characters
 * @param {any} e engine
 * @param {any} st the module's state (characters() below)
 * @param {any} animation characters({ animation })
 */
function charactersApi(e, st, animation) {
  // keepPart: every capsule draws with this material, so removing one character must not dispose it. The hold goes when the material is replaced or the
  // module unloads (dispose below), and a default one is then freed here, as no asset load owns it; a game's is ordinary again for engine.remove
  const hold = m => { st.keep?.remove(); st.keep = keepPart(m); return (st.material = m); };
  const api = {
    /** NPC management: add / get / list / behavior / tiers / avoid / character. null with characters({ npcs: false }) */
    get npcs() { return st.mgr ?? null; },
    /** @internal characters({ animation }): what every model's Animator starts from (useModel.js) */
    _animation: animation,
    /** @internal live capsule mesh -> its colors.body (undefined: none), what a swap of .material walks */
    _capsules: new Map(),
    /**
     * The three.js material of every placeholder capsule. Set it to swap the look of all of them at once; it is used as given, with no patches added.
     * A character with colors.body draws with a copy of it in that color. A model's own materials are the model's: this never touches them.
     * @example engine.characters.material = new THREE.MeshLambertMaterial({ color: 0xd9a066 });
     * @type {THREE.Material}
     */
    get material() { return st.material ?? hold(capsuleDefault()); },
    set material(m) {
      needMaterial('character-option', 'engine.characters.material', m, '. Example: engine.characters.material = new THREE.MeshStandardMaterial({ color: 0xd9a066 })');
      const old = api.material;
      if (m === old) return;
      hold(m);
      for (const [mesh, color] of api._capsules) {
        if (mesh.material !== old) mesh.material.dispose();   // the copy in a character's own color
        mesh.material = capsuleMaterial(m, color);
      }
      releaseStandMaterials(old);
      if (isEngineMade(old)) old.dispose();   // a material the game gave stays the game's
    },
    /**
     * Find a spawn point: the nearest walkable ground (no obstacles, gentle slope) that is not in water, searched in rings outward from position (default origin), each ring
     * sampled at about a tenth of its radius (at least 1 m), so the answer is the nearest such spot to within that. Returns a Vector3 (y is ground height).
     * Assumes no terrain: height range minH / maxH is unbounded by default (open worlds pass their own to avoid beaches and peaks); waterMargin minimum
     * height above water in meters (default 0.5)
     */
    findSpawn(position = { x: 0, z: 0 }, opts = {}) { return findSpawn(e, position, opts); },
    /**
     * Something characters can stand on and ride: a moving platform, lift, raft. Move the object any way (onFixed before or after the player,
     * a timeline, physics); riders are carried by how its matrix changed, so the order does not matter. Returns { id, remove() }.
     * safe: false = never a respawn spot; carry: 'position+yaw' turns riders with it; inherit: false = jumping off keeps none of its speed.
     * The simple mover stands on its measured box top; with mover 'rapier' give it a collider too (the support only carries).
     * @param {import('three/webgpu').Object3D} object @param {{ id?: string, safe?: boolean, carry?: 'position' | 'position+yaw', inherit?: boolean }} [o]
     * @example const lift = engine.characters.support(liftMesh); engine.onFixed(() => { liftMesh.position.y = 2 + Math.sin(engine.time.now('real')); });
     */
    support(object, o) { return addSupport(e, object, o); },
    /** @internal Path request state: { queued, blocks, built } (requests waiting, portal blocks held, portal blocks built so far) */
    _pathStats() { return st.paths.stats(); },
    /** @internal may a nav crowd agent walk for this NPC: not with passes (the crowd's one mesh stops at every collider) or a 'characters.path' entry of its own (a game's source or false) */
    _crowdFits(id, passes) { return !passes?.length && st.path.value(id) === 'walk'; },
    /**
     * Pathfinding (the only entry, asynchronous): the path comes to done(path, status) on a fixed step a few steps later (solved in engine.threads workers, committed on a fixed step; threads
     * on / off give the same paths, the step may differ). path is [{ x, y, z }...] (every point has its height; a y on from / to picks the floor), null when there is none. status: 'ok' the whole way |
     * 'partial' the first stretch of a long way (a goal more than ~100 m off is planned over 64 m blocks and the first two stretches are refined: ask again from the end of the path) |
     * 'noPath' unreachable | 'notReady' nav installed but no mesh and none being built (path is the A* stand-in, may be inaccurate; null without collision); while a level mesh is being built the request waits for it.
     * Navmesh if nav is ready, else A* (needs the collision module). { passes: ['gate'] }: the path goes through colliders of those layers (colliders.add { layer }), as the body does
     * (walkTo and NPCs pass their character's passes themselves). done is a callback on purpose: it runs inside the fixed step (a Promise's then would run after all of a frame's steps).
     * Where paths come from is the rule 'characters.path' (walkTo and NPCs follow it too; o.id picks an entry for one character): default 'walk' is the above, false is no path,
     * a function ({ from, to, o }, engine) => [{ x, y?, z }…] | null | 'walk' is your own source, for flight, swimming or anything off the ground. It must be deterministic; it is not saved
     * @param {any} from
     * @param {any} to
     * @param {(path: { x: number, y: number, z: number }[] | null, status: 'ok' | 'partial' | 'noPath' | 'notReady') => void} done
     * @param {{ radius?: number, passes?: string[], id?: string, coarse?: boolean }} [opts]  coarse: answer with the route over the 64 m block graph (the portals, then the goal; 'ok' or 'noPath') and no fine legs, for bodies nobody sees (characters.walkAlong)
     * @returns {{ remove: () => void }}
     * @example const req = engine.characters.findPath(guard.position, target, (path, status) => { guard.path = path; });
     * req.remove();   // target changed before the answer came
     * @example engine.mod('characters.path', { owner: 'birds', id: 'hawk', set: ({ from, to }) => [from, { x: to.x, y: 40, z: to.z }, to] });
     */
    findPath(from, to, done, opts) { return st.paths.request(from, to, done, opts); },
    /** @internal findPath answered before it returns where it can (routeWalk.js during engine.time.skip's jump, when no fixed step comes to land it); the rest of the request lands like findPath's */
    findPathNow(from, to, done, opts) { return st.paths.requestNow(from, to, done, opts); },
    /**
     * Walk a world record `meters` along the route to a goal, the way round walls and water instead of through them: the route is asked once per goal (findPath over the 64 m block graph,
     * `coarse`), kept in rec.nav.route and saved, and the record stands until it arrives (a few fixed steps). Within ~100 m the route is the fine search itself (a wall in between is gone round); with no collision module it is the straight line.
     * For what is simulated without a body (a far or modelless enemy); a record with a model walks with its character. Returns where it stands now.
     * @example engine.characters.walkAlong(rec.id, engine.control.position('player'), TUNE.enemySpeed * dt)
     * @param {string} id
     * @param {any} goal  { x, z }
     * @param {number} meters  how far to go this step (speed * dt)
     * @returns {{ x: number, z: number }}
     */
    walkAlong(id, goal, meters) {
      const rec = e.world.get(id);
      if (!rec) throw codedError('character-option', `characters.walkAlong(): no world record "${id}"`);
      const p = rec.position, q = alongRoute(e, e.world, rec, p.x, p.z, goal, meters);
      if (q.x !== p.x || q.z !== p.z) e.world.move(id, q);
      return q;
    },
    /** @internal the path lane (pathWorker.js): nav cuts its terrain tiles there too, one worker set for every path job */
    pathLane() { return st.paths.laneOf(); },
    /**
     * Bends a link crossing away from its straight line: (t, position, crossing, character) with t 0-1, called each step after position is set on the line, write to position.
     * Depends only on its arguments, so a crossing saved halfway resumes on the same curve. null = the straight line
     * @example engine.characters.linkPose = (t, p) => { p.y += Math.sin(t * Math.PI) * 1.2; };   // every crossing is a hop
     * @experimental
     */
    linkPose: null,
    /**
     * The walking drive's movement as a value: movement keys / stick relative to the camera (world axes, up = -Z, without a camera module), the 'run' action
     * when the game bound one, input.autopilot.
     * Returns a reused { x, z, run } (do not keep it). Call it from your own drive to wrap the default instead of rewriting it. seat: read an engine.input.addSeat() instead of engine.input
     * @example players.add({ body: presets.player.thirdPerson, drive: () => busy ? null : engine.characters.moveInput() }) // no movement while
     * attacking
     */
    moveInput(seat) { return moveInput(e, seat); },
    /**
     * What a game's mover calls to take part in contact, each optional: a mover that calls none owns contact itself.
     * beginMove(c): first in move(), a platform under the feet carries it, true when something outside moved it. groundAt(c, x, z, y): ground height at a spot, supports included.
     * endMove(c, dt, hit, ground): last in move(), keeps support, safeGround and the fall check (hit: the support under the feet, or null). ownState(c, base, speed): the game's states hook, then the state.
     * The mover contract and an example: recipe 06
     */
    kit: { beginMove, endMove, groundAt, ownState },
    /**
     * Join the vehicles characters can be seated in again: a saved rider finds its vehicle here by id, also when the vehicle is built after the load. rigid.addWheeled joins its cars;
     * a game's own boat or mount joins here, before or after the load. Returns { remove() }.
     * @param {any} vehicle anything with the vehicle contract and an id
     * @returns {{ remove(): void }}
     * @example engine.characters.addVehicle(boat);
     */
    addVehicle(vehicle) { return e.ops.allow(() => addVehicle(e, vehicle)); },
    /** @internal outside a fixed step: the rig calls it before it reads a rider's position (camera/common.js) */
    carryRiders() { carryRiders(e, true); },
  };
  return api;
}

/** The player's actions, declared once by the module (gone with it); the game binds their keys (presets.bindings.walk / .brake), so no option takes keys.
 * optional: a player without jump or brake still works, reading them unbound stays silent */
function declareActions(ctx) {
  ctx.input.define('jump', { label: 'input.jump', optional: true });
  ctx.input.define('run', { label: 'input.run', optional: true });
  ctx.input.define('brake', { label: 'input.brake', context: 'vehicle', optional: true });
}

/** What the module listens to, all through ctx.track */
function listen(e, ctx, st) {
  // the players' footsteps: plain listeners, so a game's own listener adds to them instead of taking the one slot (silent until audio.sounds names a sound)
  const isPlayer = c => st.bodies.get(c.id)?.character === c;   // a body players.add made
  ctx.track(e.events.on('character:step', ({ character }) => { if (isPlayer(character)) e.audio.playSfx(stepSound(e, character.groundType())); }));
  ctx.track(e.events.on('character:land', ({ character, impact }) => { if (isPlayer(character) && impact > 3) e.audio.playSfx(stepSound(e, character.groundType()), { volume: Math.min(2, impact / 6) }); }));
  ctx.track(e.events.on('ground:change', b => st.paths.dropTiles(b)));   // dug or raised ground: resample the path rasters there
  for (const n of ['level:loaded', 'level:unloaded']) ctx.track(e.events.on(n, () => { st.paths.tiles.clear(); e.control.endTasks(null, 'level'); }));   // another level, or none: no cached raster and no path planned on it applies
}

/**
 * The npcs section of content data. The key is the NPC's stable id (saves and quest targets use it). Every documented npcs.add option can be written; the same
 * option table checks the spelling. The content form owns start / schedule (clock strings, places) and the id, so those are translated, not passed as written
 */
const NPC_CONTENT = {
  desc: 'NPCs (id -> name, schedule, interact)',
  validate(d, { engine: e, ids }) {
    if (!e.characters.npcs) throw codedError('module-needs', 'content npcs: characters({ npcs: false }) has no NPCs: drop npcs: false');
    const keys = keysSchema([...e.characters.npcs.optionKeys.filter(k => !['id', 'position', 'zone', 'initial'].includes(k)), 'start']);
    for (const [id, n] of Object.entries(d)) { ids.claim(id, `npcs.${id}`); readParams(`content npcs.${id}`, keys, n); }
  },
  undo: (d, { engine: e }) => e.characters.npcs.undoPoint(),   // the records go back with the world (modules/content/loader.js keepLoad)
  commit(d, { engine: e, where, zone, origin }) {
    for (const [id, n] of Object.entries(d)) {
      const plan = n.schedule ?? [], { start: _s, schedule: _p, ...rest } = n;
      e.characters.npcs.add({ ...rest, id, schedule: plan.map(s => ({ at: s.at, position: where(s) })), position: where(n.start || plan[0]), zone: zone(n.start, ...plan), initial: true });
      origin(id, d, id);
    }
  },
};

/** describe(): the NPCs near the focus and the player's character state */
function describeCharacters(e, ctx, mgr) {
  // with a model report by the model (merged with interaction points and world's own report for the same object into one), without a model report by data
  // position
  for (const r of mgr ? e.world.query({ kind: 'npc', near: ctx.center, radius: ctx.radius, where: r => e.world.inZone(r) }) : []) {
    ctx.near(e.world.view(r.id) ?? r.position, { id: r.id, name: r.name, kind: 'npc', state: r.state });
  }
  // without nav() paths come from grid A*, which finds a passage only down to a quarter of its cell (about 0.4 m): say so where a game looks for why an NPC will not go through a gap
  if (!e.nav) ctx.out.pathing = { using: 'grid A*', note: 'a passage narrower than a quarter of a path cell (0.4 m for a 0.4 m radius walker) can be missed; tight or winding interiors want nav()' };
  const me = e.players.local?.character;
  if (ctx.out.player) Object.assign(ctx.out.player, { swimming: me.swimming, grounded: me.grounded, facing: Math.round(me.facing * 100) / 100,
    control: e.control.of(me)?.owner ?? null, faceMode: me.faceMode, mover: me.mover.name, ...(me.anim && { anim: me.anim.describe() }), ...(me.vehicle && { vehicle: { speed: Math.round(me.vehicle.speed * 10) / 10 } }) });
}

export function characters(opts = {}) {
  readParams('characters', CHARACTERS_PARAMS, opts);
  const { npcs = true, npcTiers, animation, fall } = opts;
  // bodies: the characters players.add made, by record id. Their per-frame animation and per-step drive run in this module's own fixed / frame hooks (not
  // engine.onFixed), so a game onFixed sees the same player position whether it was registered before or after players.add (phase 'early' = before the move,
  // 'late' = after)
  const st = { mgr: null, paths: null, path: null, bodies: new Map(), material: null, keep: null };
  return {
    // before rigid: the player's move this step is in the physics step that follows (as when control was an onFixed)
    content: { npcs: NPC_CONTENT },
    name: 'characters', skipKind: 'none', type: 'actor', provides: ['characters'], params: CHARACTERS_PARAMS, options: opts, label: 'Characters', before: ['rigid'], noSkip: 'fixed steps paths, control holders and riders, none of which a time jump moves; schedules read the calendar clock', requires: ['world'], optional: ['calendar', 'interactions', 'dialogue', 'nav', 'colliders', 'rigid'],
    install(e, ctx) {
      e.i18n.set(STRINGS); e.i18n.set({ 'zh-CN': { 'module.characters': '角色' }, en: { 'module.characters': 'characters' } });
      // move.* are defined at module install: doc examples call engine.mod('move.speed', …) in setup before creating a character, and relying on the first Character's definition would give unknown-name
      moveStacks(e);
      if (fall) ctx.mod('fall', { set: fall, layer: 'engine' });   // characters({ fall: 'rescue' }): the game's choice for everyone; engine.mod('fall', ...) from the game sits above it
      declareActions(ctx);
      builtInSounds(e.assets, { footstep: footstepSynth });   // sound asset 'footstep', silent until audio.sounds names it (step.grass: { src: 'footstep', params })
      if (npcs) { st.mgr = new NPCManager(e, ctx, st.bodies); if (npcTiers) st.mgr.tiers(npcTiers); }
      else if (npcTiers) throw codedError('module-params', 'characters({ npcTiers }) needs NPCs: drop npcs: false, or drop npcTiers');
      st.path = ctx.rule('characters.path', 'walk');
      st.paths = new AsyncPaths(e, st.path);
      // control (core/ops/control.js) finds a held character by id: the player, else an NPC's model (null while it is far)
      e.control.resolveWith(id => st.bodies.get(id)?.character ?? st.mgr?.character(id) ?? null);
      listen(e, ctx, st);
      const api = charactersApi(e, st, animation), walk = walkDrive(e, api);
      // players.add({ body: { ... } }) makes a character, and the keys drive a character body through its control slot (player.js)
      e.players.makeWith({ check: checkBody, make: (who, opts, id) => makeBody(e, api, st, who, opts, id), hold: (who, p) => {
          const held = holdBody(e, who, p, walk);
          // a body that was seated when this player took it (a record that names a vehicle) entered before it was the local player: its vehicle's camera starts here
          if (p.vehicle && !p._rideCam && e.players.local === who) p._rideCam = rideCamera(e, who, p.vehicle);
          return held;
        }, drive: walk,
        vehicle: id => vehicleById(e, id), follow: (who, v) => rideCamera(e, who, v), dispose: id => st.bodies.get(id)?.dispose() });
      return api;
    },
    // NPC simulation and animation are driven by world (simulate / present update); here we only register with world at start
    init() { st.mgr?.setup(); },
    // player control runs here (stage late: after every early onFixed and the gameplay stages); then carry riders by what moved since their own step
    // (support.js): every platform mover of this step has run by now
    // control holders' steps (the player's input, game steps) run here too, in that order: one move per held character per step (core/ops/control.js)
    fixed(_dt, e) { st.paths.flush(); e.control.stepAll(); stepSeats(e); carryRiders(e, false); },
    // a timeline or frame code moved a platform: carry now, so the picture never shows a rider sinking into or floating above it
    frame(dt, e) { for (const p of st.bodies.values()) p.character.animate(dt); carryRiders(e, true); },
    // world replaced wholesale (a load): NPC indexes first, then each body goes back to its record, in the order they were added
    worldLoad() { st.mgr?._worldLoad(); for (const p of st.bodies.values()) p.worldLoad(); },
    describe(e, ctx) { describeCharacters(e, ctx, st.mgr); },
    // a body, a queued path and the control lookup all outlive install unless they are ended here; the body's record stays in world, as NPC records do
    dispose(e) {
      e.players.makeWith(null); for (const p of [...st.bodies.values()]) p.dispose(true); st.paths?.stop(); e.control.resolveWith(() => null);
      if (st.material) releaseStandMaterials(st.material);   // the far stand-ins' copies in each body colour
      if (isEngineMade(st.material)) st.material.dispose();   // the default capsule material is this module's (kept, so nothing else frees it); a game's stays the game's
      clearSupports(e); st.keep?.remove(); st.material = st.keep = null;
    },
  };
}

export const handRolled = 'none: walking code is game movement, and any code shape would match ordinary maths';
