// The character body of a player: what players.add({ body: { ... } }) makes, and the hold the keys drive it with. What a player is: core/ops/players.js.
import { Character, CHARACTER_KEYS } from './Character.js';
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
    else if (p.canJump && input.pressed('jump')) p.jump();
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
  let autoSpeed = null;   // the autopilot speed the move.speed entry holds now (null: no entry)
  return dt => {
    const input = who.input;
    // autopilot { speed } (benchmarks, recordings) is a move.speed entry like any other modifier, not a second way to set the speed
    const ap = input.autopilot?.speed;
    // taken again only when the speed changed (or the entry was cleared): a take every step changed the stack each step, so every
    // speed read recomputed instead of using the stack's memo (core/ops/stacks.js)
    if (ap != null) { if (ap !== autoSpeed || !e.mod.get('move.speed').has('autopilot', p.id)) e.mod('move.speed', { owner: 'autopilot', id: p.id, set: ap, layer: 'debug' }); }
    else if (autoSpeed != null) e.mod.get('move.speed').release('autopilot', { id: p.id });
    autoSpeed = ap ?? null;
    return (who._drive ?? walk)(p, input, dt);
  };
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
 * @returns {string} the record id
 */
export function makeBody(e, api, st, who, opts, id) {
  const W = e.world;
  const { id: _, ...rest } = opts;   // the id is the record's (recordId below): a character that kept it as its own would answer to it after it was disposed
  const p = new Character(e, { channel: 'player', ...rest }), had = W.get(id);
  const entry = { character: p, worldLoad: null, dispose: null };
  st.bodies.set(id, entry);   // in the map before it is placed: a record in a car seats it at once, and the control lookup finds the character by id through it
  if (!had) W.add({ id, kind: PLAYER, position: [0, 0, 0], vehicle: null });
  if (had && !opts.spawn) placeByRecord(e, p, had, id);   // a record in a vehicle enters it here, and enter() gives the driving keys and camera only to the local player
  else { p.recordId = id; p.placeAt(opts.spawn || api.findSpawn()); }
  e.scene.add(engineOwned('characters', p.root));
  entry.worldLoad = watchRecord(e, W, p, id);
  p._release = () => who.remove();   // character.dispose() from the game is the same teardown as player.remove()
  // keepRecord: the module is going, not the body; its place stays in world for the next body
  entry.dispose = (keepRecord = false) => {
    st.bodies.delete(id);
    p.recordId = null; p._release = null; p.dispose(); if (!keepRecord) W.remove(id);
  };
  return id;
}

/**
 * The keys take a character: the 'player-input' hold on layer 'base', the pedal for a vehicle, the touch button for jump. Returns { remove() }, which gives all of it back.
 * @param {any} e engine @param {any} who the player @param {any} p the character @param {Function} walk the default drive
 */
export function holdBody(e, who, p, walk) {
  // a touch jump button only when the game bound jump (a game without jumping gets no button)
  const jump = e.players.local === who && p.canJump && e.input.keysOf('jump').length ? e.input.addTouchButton('jump', 'input.jump') : null;   // released: the hold's remove() below, which players.makeWith(null) runs when the module goes
  const held = e.control.take(p, { owner: 'player-input', layer: 'base', step: inputStep(e, p, who, walk) });
  // what the keys ask of the pedal, while the keys are in charge: the seat reads it each step, so a holder above lets go of it (seat.js)
  p._pedal = () => { if (!held.active) return null; const a = who.input.autopilot || who.input.axis; return [a.y, a.x, who.input.down('brake') ? 1 : 0]; };
  p._driveKeys();   // a record that seated this character above did so before the keys existed
  return { remove() { held.remove(); jump?.remove(); p._pedal = null; } };
}
