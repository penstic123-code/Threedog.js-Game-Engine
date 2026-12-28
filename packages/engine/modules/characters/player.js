// The character body of a player: what players.add({ body: { ... } }) makes, and the hold the keys drive it with. What a player is: core/ops/players.js.
import { releaseRideControls } from './characterRide.js';
import { rideCamera } from './rideCamera.js';
import { Character, CHARACTER_KEYS } from './Character.js';
import { codedError } from '../../core/base/errorHints.js';
import { engineOwned } from '../../core/scene/things.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { vehicleById, seatFromRecord } from './seat.js';

/** The player's world record kind */
const PLAYER = 'player';

/** The body options players.add accepts: the Character ones and where it appears */
const BODY_KEYS = keysSchema([...CHARACTER_KEYS, 'spawn']);

/** Place the body by the record (loading, reusing an existing record): do not write back to the record while placing, write once afterwards so record and
 * character agree */
function placeByRecord(e, p, rec, id) {
  const car = vehicleById(e, rec.vehicle), { x, y, z } = rec.position;
  p.recordId = null;
  if (p.vehicle && (p.vehicle !== car || p.seat !== (rec.seat ?? p.seat))) p.exit({ force: true });   // the save has it elsewhere: off this seat first, else every step pulls it back
  p.root.position.set(x, y, z); p.loadMotion(rec); p._fromRecord(rec);
  if (car && !p.vehicle) seatFromRecord(p, car, rec.seat);   // no vehicle with that id yet: the record waits, addVehicle answers it (seat.js)
  p.recordId = id; p._store();
  if (p.vehicle && rec.vehicle !== p._ride.id) p._writeSeat(p._ride.id, p.seat);   // an old save named it by index: from here on by id
}

/**
 * The walking drive: movement keys relative to the camera (api.moveInput), jump on the jump key, and the exit key while seated. It is the default drive of a
 * player; a game with its own drive passes it to players.add and decides about jump and exit itself (player.jump(), player.exit()).
 * @param {any} e engine @param {any} api engine.characters
 */
export function walkDrive(e, api) {
  return (p, input) => {
    const has = a => input.actions.has(a);   // 'interact' exists only with a module or binding that declares it
    // when the interactions module is installed, the vehicle's "exit" interaction handles it
    if (p.vehicle) { if (!e.interactions && has('interact') && input.pressed('interact')) p.exit(); }
    else if (input.pressed('jump') && p.stat('canJump') > 0) p.jump();
    if (input.released('jump')) p.releaseJump();
    return api.moveInput(input);
  };
}

/**
 * The step of the body's control slot. Gameplay keys are read in the fixed step (input snapshot, frame-rate independent); frame only plays animation.
 * The input is the base holder of the slot: engine.control runs this step (characters fixed, index.js) only while it is in charge, so a walkTo, a game script
 * or a cutscene pauses keys, jump and driving alike, and nothing else moves the body in that step.
 * dt is the player's channel (bullet time on 'player', time.local on 'player'). The drive is read each step, so possess({ drive }) changes it at once.
 * @param {any} e engine @param {any} p the character @param {any} who the player (core/ops/players.js) @param {Function} walk the default drive
 */
function inputStep(e, p, who, walk) {
  let autoSpeed = null, modifier;
  const step = dt => {
    const input = who.input;
    // autopilot { speed } (benchmarks, recordings) is a move.speed entry like any other modifier, not a second way to set the speed
    const ap = input.autopilot?.speed;
    // taken again only when the speed changed (or the entry was cleared): a take every step changed the stack each step, so every
    // speed read recomputed instead of using the stack's memo (core/ops/stacks.js)
    if (ap != null) { if (ap !== autoSpeed || !e.mod.get('move.speed').has('autopilot', p.id)) modifier = e.mod('move.speed', { owner: 'autopilot', id: p.id, set: ap, layer: 'debug' }); }
    else if (autoSpeed != null) { modifier.remove(); modifier = null; }
    autoSpeed = ap ?? null;
    return (who._drive ?? walk)(p, input, dt);
  };
  return { step, remove: () => modifier?.remove() };
}

/** What keeps the record and the character together when world is replaced wholesale: the characters module's worldLoad step calls it (index.js) */
function watchRecord(e, W, p, id) {
  const begin = p.position.clone(), rest = p.saveMotion();   // a body made after start() is in no new-game state: this is how a new playthrough has it
  // place the character back by the record; if the save has no record (saved before it was created), add one from the current state
  return () => {
    const rec = W.get(id);
    if (rec) placeByRecord(e, p, rec, id);
    else { if (e.session.replacing) { if (p.vehicle) p.exit({ force: true }); p.root.position.copy(begin); p.loadMotion(rest); } W.add({ id, kind: PLAYER, position: p.position, vehicle: null }); p._store(); }
  };
}

/** Refuse a body option the character does not know, before anything is made @param {any} opts */
export const checkBody = opts => readParams('players.add({ body })', BODY_KEYS, opts);

/**
 * Make the character body of a player (the characters module's part of players.add). The player's record is a world record of kind 'player'.
 * @param {any} e engine
 * @param {any} api engine.characters
 * @param {any} st the module's state: the body joins st.bodies
 * @param {any} who the player (core/ops/players.js)
 * @param {any} opts the body option of players.add
 * @param {string} id the body's world record id
 * @param {any} previous the same player's previous body in this slot, held until the replacement binds
 * @returns {any} owned body entry
 */
export function makeBody(e, api, st, who, opts, id, previous = null) {
  const W = e.world;
  if (st.bodies.has(id) && st.bodies.get(id) !== previous) throw codedError('player-body', `players.add: another player already owns body '${id}'`);
  const { id: _, ...rest } = opts;   // the id is the record's (recordId below): a character that kept it as its own would answer to it after it was disposed
  const p = new Character(e, { channel: 'player', ...rest }), had = W.get(id);
  const entry = { id, owner: who, character: p, existing: !!had, worldLoad: null, dispose: null };
  // Disposing a replaced body must not unregister the new body that shares its record.
  entry.dispose = (keepRecord = false, restore = null) => {
    if (st.bodies.get(id) === entry) st.bodies.delete(id);
    p.recordId = null; p._release = null;
    try { p.dispose(); }
    finally {
      if (restore) {
        st.bodies.set(id, restore);
        e.ops.allow(() => restore.character._store());
      } else if (!keepRecord) e.ops.allow(() => W.remove(id));
    }
  };
  st.bodies.set(id, entry);   // in the map before it is placed: a record in a car seats it at once, and the control lookup finds the character by id through it
  let addedRecord = false;
  try {
    // Player body lifecycle manages its own world record; opsGuard still checks ops._inCan before ops._allowDepth
    e.ops.allow(() => {
      if (!had) { W.add({ id, kind: PLAYER, position: [0, 0, 0], vehicle: null }); addedRecord = true; }
      if (had && !previous && !opts.spawn) placeByRecord(e, p, had, id);   // a record in a vehicle enters it here, and enter() gives the driving keys and camera only to the local player
      else { p.recordId = id; p.placeAt(opts.spawn || api.findSpawn()); }
    });
    e.scene.add(engineOwned('characters', p.root));
    entry.worldLoad = watchRecord(e, W, p, id);
    p._release = () => entry.owner.remove();
    return entry;
  } catch (err) {
    entry.dispose(!addedRecord, previous);
    throw err;
  }
}

/**
 * The keys take a character: the 'player-input' hold on layer 'base', the pedal for a vehicle, the touch button for jump. Returns { remove() }, which gives all of it back.
 * @param {any} e engine @param {any} who the player @param {any} p the character @param {Function} walk the default drive
 */
export function holdBody(e, who, p, walk) {
  const inputStepHandle = inputStep(e, p, who, walk);
  const held = e.control.take(p, { owner: 'player-input', layer: 'base', step: inputStepHandle.step });
  const pedal = () => { if (!held.active) return null; const a = who.input.autopilot || who.input.axis; return [a.y, a.x, who.input.down('brake') ? 1 : 0]; };
  let jump, removed = false;
  function remove() {
    if (removed) return;
    removed = true;
    try {
      if (p._pedal === pedal) { p._pedal = null; releaseRideControls(p); }
    } finally {
      try { jump?.remove(); } finally { try { inputStepHandle.remove(); } finally { held.remove(); } }
    }
  }
  p._pedal = pedal;   // control.take supersedes the old player-input hold
  try {
    if (e.players.local === who && p.canJump && e.input.keysOf('jump').length)
      jump = e.input.addTouchButton('jump', 'input.jump');   // released: remove() above on failure or release
    p._driveKeys();
    // A saved seat can predate possession. The ride owns the camera once attached.
    if (p.vehicle && !p._rideCam && e.players.local === who) p._rideCam = rideCamera(e, who, p.vehicle);
    return { remove };
  } catch (error) {
    remove();
    throw error;
  }
}
