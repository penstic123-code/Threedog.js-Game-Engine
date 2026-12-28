// The model side of an NPC (split out of NPC.js): build the Character when the NPC comes near, tear it down when it goes far.
// Plain functions that take the NPCManager; the manager keeps the maps (_views, _runtime) and avoid, these read and write them.
import * as THREE from 'three/webgpu';
import { Character } from './Character.js';
import { seatFromRecord, vehicleById } from './seat.js';
import { capsuleGeometry, capsuleMaterial, CAPSULE_BODY_Y } from './proceduralRig.js';

// The NPC's picture radius (world present({ standIn }).radius), in lengths of a 1.8 m figure: at 400 of them (720 m) on the reference lens it is about 3 pixels
// of a 1080-line view, and past that a stand-in costs a draw call for a dot. world caps it at the far plane when the view range is shorter.
export const NPC_STAND_RADIUS = 1.8 * 400;
// The stand-in glides between far-simulation steps (see glideNpcStandIn): a gap longer than GLIDE_MAX seconds (a pause, a time skip) or a step faster than
// TELEPORT m/s (beyond any walk or run) is a jump in the story, drawn as one
const GLIDE_MAX = 2, TELEPORT = 15;

/** Build the model: reads position, motion and animation state from data */
export function buildNpcView(m, rec) {
  const e = m.engine, { interactLabel, ...rt } = m._runtime.get(rec.id) || {};   // interactLabel is read by the kind's interact part, not the model
  // id: engine.mod('move.speed', { id }) and time.local use the NPC's record id, the same id the game knows it by
  const ch = new Character(e, { ...rec.look, ...rt, speed: rec.speed, id: rec.id });
  ch.npcModel = true;   // the model of a world NPC: disposing it (the NPC went far) keeps the NPC's control slot (core/ops/control.js)
  ch.placeRecord = p => m.get(rec.id).placeAt(p);
  ch._turnRecord = yaw => { ch.face(yaw); const motion = e.world.get(rec.id).motion; if (motion) motion.facing = yaw; };   // a far step or a rebuild reads the facing back from there
  ch._place(rec.position, true);
  ch.loadMotion(rec.motion); ch._fromRecord(rec); ch.state = ch.stateMark = rec.state;
  const car = vehicleById(e, rec.vehicle);
  if (car) seatFromRecord(ch, car, rec.seat);   // no vehicle with that id yet: the record waits, addVehicle answers it (seat.js)
  // after the seat above, as a load writes nothing. Its record may be gone already: a model torn down with it gets out too
  ch._writeSeat = (vehicle, seat) => { if (e.world.get(rec.id)) e.ops.allow(() => e.world.set(rec.id, { vehicle, seat })); };
  m._views.set(ch.root, { ch });
  m.avoid.built.add(rec.id);
  return ch.root;
}

// Stand-ins are many and cheap: one capsule geometry for all of them (never disposed, a few hundred vertices), one material per shared capsule material and
// body colour (the characters module's material: a game that swaps it gets new ones, updateNpcStandIn moves built stand-ins over; the copies of a replaced or
// disposed material are freed by releaseStandMaterials, since their GPU side is not the garbage collector's). No shadow: a figure
// a few pixels tall casts a shadow of a pixel or two, while every caster costs a draw in each shadow map.
// One mesh and draw call per stand-in: with 189 of them in the world (88 drawn after culling) the frame's JS time did not move beyond noise (about 1 ms), so no
// instancing. If describe().world.standIns or the many-stand-ins warning ever shows it matters: one InstancedMesh per colour, dither per instance (vegetation's lodPatch reads per-instance data).
const shared = { geometry: null };   // the one capsule geometry of every stand-in, made on first use
const standMaterials = new WeakMap();   // shared capsule material → Map<body colour, its copy in that colour>
function standMaterial(e, colour) {
  const base = e.characters.material;
  if (colour == null) return base;
  let byColour = standMaterials.get(base);
  if (!byColour) standMaterials.set(base, byColour = new Map());
  let m = byColour.get(colour);
  if (!m) byColour.set(colour, m = capsuleMaterial(base, colour));
  return m;
}
/** The stand-in copies of a capsule material go: it was replaced (stand-ins still holding one move to the new material on their next update) or its engine is disposed */
export function releaseStandMaterials(base) {
  const byColour = standMaterials.get(base);
  if (!byColour) return;
  standMaterials.delete(base);
  for (const m of byColour.values()) m.dispose();
}

/**
 * The mid-distance stand-in: the engine's placeholder capsule in the NPC's body colour, no mover, no animation, no simulation. Far off a figure is a few
 * pixels tall, so its silhouette and colour are what reads.
 * shortcut: a capsule even for an NPC with its own model (the crossfade at the full radius shows the shape change); a baked impostor card of the model would match it, once one is needed
 */
export function buildNpcStandIn(e, rec) {
  const colour = rec.look?.colors?.body, mesh = new THREE.Mesh(shared.geometry ??= capsuleGeometry(), standMaterial(e, colour));
  mesh.position.y = CAPSULE_BODY_Y;
  const root = new THREE.Group(); root.add(mesh);
  root.userData.standIn = { mesh, colour, base: e.characters.material };
  return root;
}
/** Per frame on a stand-in: follow a swap of the shared capsule material, and glide (glideNpcStandIn) */
export function updateNpcStandIn(e, rec, obj, dt) {
  const s = obj.userData.standIn;
  if (s.base !== e.characters.material) { s.base = e.characters.material; s.mesh.material = standMaterial(e, s.colour); }
  glideNpcStandIn(rec, obj, dt);
}
/**
 * Per frame on a stand-in: far simulation moves the record in steps (once every farEvery, about a metre or more for a walker), so a stand-in placed on the
 * record would hop once a second. Instead it walks from where it is drawn to the record's new place over the time the last step took: the same speed as the
 * record, one step behind (a second at most, invisible at a few pixels tall). Picture state only, on the object, never in the record or a save
 */
function glideNpcStandIn(rec, obj, dt) {
  const p = rec.position, g = obj.userData.glide ??= { at: new THREE.Vector3(p.x, p.y, p.z), from: new THREE.Vector3(p.x, p.y, p.z), to: new THREE.Vector3(p.x, p.y, p.z), t: 0, span: 0, since: 0 };
  g.since += dt;
  if (p.x !== g.to.x || p.y !== g.to.y || p.z !== g.to.z) {
    const span = g.since, d = g.at.distanceTo(g.to.set(p.x, p.y, p.z));
    g.since = 0; g.t = 0;
    g.span = span > GLIDE_MAX || d > TELEPORT * span ? 0 : span;
    g.from.copy(g.span ? g.at : g.to);
  }
  g.t += dt;
  g.at.lerpVectors(g.from, g.to, g.span ? Math.min(1, g.t / g.span) : 1);
  obj.position.copy(g.at);
}

/** Tear down the model: crowd agent, animation, geometry; a model passed in by the game is kept (needed for the next build) */
export function unbuildNpcView(m, rec, obj) {
  const e = m.engine, v = m._views.get(obj);
  m._views.delete(obj);
  if (rec) m.avoid.built.delete(rec.id);
  if (!v) { e.remove(obj); return; }
  const { ch } = v;
  ch._pathReq?.remove();   // an answer for this model would write a path from where it stood into the record, after far moved it on
  if (ch._agent && ch._crowd === e.nav?.crowd) ch._crowd.removeAgent(ch._agent);
  const model = rec && m._runtime.get(rec.id)?.model;
  if (model && model.parent === ch.root) ch.root.remove(model);
  if (ch.vehicle) ch._leaveSeat();   // only the presentation goes away; the record stays seated
  ch.dispose();
}

/**
 * The op npc.talk { npc, script?, channel? }: dialogue as one thing an NPC's interact can do. Stops it (busy written to data), faces the actor, walks on
 * when the dialogue ends. script defaults to the NPC id. channel 'bubble' plays the script as lines over the NPC's head while the player keeps
 * playing (a shopkeeper's greeting, a guard's warning); default 'main' is the conversation that locks input
 */
export function defineTalk(e, ctx, m) {
  if (e.ops.defs.has('npc.talk')) return;
  ctx.ops.define('npc.talk', {
    desc: 'Talk to an NPC: it stops and faces the actor while its dialogue (script, default the NPC id; channel main | bubble) runs',
    args: { npc: 'string', script: 'string?', channel: { type: 'string', values: ['main', 'bubble'], default: 'main', desc: 'main locks input; bubble = lines over the NPC' } },
    net: 'peer',
    can(e, { npc, channel = 'main' }) {
      const rec = m.engine.world.get(npc);
      if (!e.dialogue) return 'noDialogue';
      if (rec?.kind !== 'npc') return 'unknown';
      // bubble runs beside the main conversation, so it only waits for this NPC's own lines; main is one at a time for the whole game
      if (channel === 'bubble') return rec.busy ? 'talking' : true;
      return e.dialogue.active ? 'talking' : true;
    },
    run(e, { npc, script, channel = 'main' }, ctx) {
      const W = m.engine.world;
      W.set(npc, { busy: true });
      // faces the actor that runs the op (a net peer, another NPC), not the local player
      m.character(npc)?.face(e.control.position(ctx?.actor) ?? e.view.focus);
      // the bubble hangs on the NPC's model (no model built yet: its id, which dialogue resolves to a position)
      const opts = channel === 'bubble' ? { channel, at: m.character(npc)?.root ?? npc } : undefined;
      // the lines end later (a click, a bubble timer), outside this op: clearing busy finishes it, so the ops guard lets it through
      e.dialogue.start(script ?? npc, 'start', () => { if (W.get(npc)) e.ops.allow(() => W.set(npc, { busy: false })); }, opts);
    },
    reasons: { noDialogue: 'The dialogue() module is not installed', unknown: 'No NPC with that id', talking: 'A dialogue is already running (bubble: this NPC is still talking)' },
  });
}
