// The model side of an NPC (split out of NPC.js): build the Character when the NPC comes near, tear it down when it goes far, run its interact op.
// Plain functions that take the NPCManager; the manager keeps the maps (_views, _runtime) and avoid, these read and write them.
import { Character } from './Character.js';
import { seatFromRecord, vehicleById } from './seat.js';

/** Build the model: reads position, motion and animation state from data; attaches an interaction when it has interact */
export function buildNpcView(m, rec) {
  const e = m.engine, { interactLabel, ...rt } = m._runtime.get(rec.id) || {};
  // id: engine.mod('move.speed', { id }) and time.local use the NPC's record id, the same id the game knows it by
  const ch = new Character(e, { ...rec.look, ...rt, speed: rec.speed, id: rec.id });
  ch.npcModel = true;   // the model of a world NPC: disposing it (the NPC went far) keeps the NPC's control slot (core/ops/control.js)
  ch.placeRecord = p => m.get(rec.id).placeAt(p);
  ch._turnRecord = yaw => { ch.face(yaw); const motion = e.world.get(rec.id).motion; if (motion) motion.facing = yaw; };   // a far step or a rebuild reads the facing back from there
  ch._place(rec.position);
  ch.loadMotion(rec.motion); ch._fromRecord(rec); ch.state = ch.stateMark = rec.state;
  const car = vehicleById(e, rec.vehicle);
  if (car) seatFromRecord(ch, car, rec.seat);   // no vehicle with that id yet: the record waits, addVehicle answers it (seat.js)
  // after the seat above, as a load writes nothing. Its record may be gone already: a model torn down with it gets out too
  ch._writeSeat = (vehicle, seat) => { if (e.world.get(rec.id)) e.ops.allow(() => e.world.set(rec.id, { vehicle, seat })); };
  let use = null;
  const io = rec.interact;
  if (io && e.interactions) use = e.interactions.add(ch.root, {
    id: rec.id,   // stable for the interaction.use op, whether the model is built sync or async
    label: interactLabel || io.label || (() => io.op === 'npc.talk' ? e.t('npc.talk', { name: rec.name }) : rec.name), radius: io.radius,
    // the op's result is the use's result: { ok: false, code } from its can fails interaction.use with that code
    onUse: (_, ctx) => { const r = e.ops.run(io.op, { npc: rec.id, ...io.args }, { source: 'player', ...(ctx?.actor !== undefined ? { actor: ctx.actor } : {}) }); return r.ok ? r.value : r; },
  });
  m._views.set(ch.root, { ch, use });
  m.avoid.built.add(rec.id);
  return ch.root;
}

/** Tear down the model: interaction, crowd agent, animation, geometry; a model passed in by the game is kept (needed for the next build) */
export function unbuildNpcView(m, rec, obj) {
  const e = m.engine, v = m._views.get(obj);
  m._views.delete(obj);
  if (rec) m.avoid.built.delete(rec.id);
  if (!v) { e.remove(obj); return; }
  const { ch, use } = v;
  use?.remove();
  ch._pathReq?.remove();   // an answer for this model would write a path from where it stood into the record, after far moved it on
  if (ch._agent && ch._crowd === e.nav?.crowd) ch._crowd.removeAgent(ch._agent);
  const model = rec && m._runtime.get(rec.id)?.model;
  if (model && model.parent === ch.root) ch.root.remove(model);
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
      const rec = m.world.get(npc);
      if (!e.dialogue) return 'noDialogue';
      if (rec?.kind !== 'npc') return 'unknown';
      // bubble runs beside the main conversation, so it only waits for this NPC's own lines; main is one at a time for the whole game
      if (channel === 'bubble') return rec.busy ? 'talking' : true;
      return e.dialogue.active ? 'talking' : true;
    },
    run(e, { npc, script, channel = 'main' }, ctx) {
      const W = m.world;
      W.set(npc, { busy: true });
      // faces the actor that runs the op (a net peer, another NPC), not the local player
      m.character(npc)?.face(e.actorPosition(ctx?.actor) ?? e.focus);
      // the bubble hangs on the NPC's model (no model built yet: its id, which dialogue resolves to a position)
      const opts = channel === 'bubble' ? { channel, at: m.character(npc)?.root ?? npc } : undefined;
      // the lines end later (a click, a bubble timer), outside this op: clearing busy finishes it, so the ops guard lets it through
      e.dialogue.start(script ?? npc, 'start', () => { if (W.get(npc)) e.ops.allow(() => W.set(npc, { busy: false })); }, opts);
    },
    reasons: { noDialogue: 'The dialogue() module is not installed', unknown: 'No NPC with that id', talking: 'A dialogue is already running (bubble: this NPC is still talking)' },
  });
}
