// Who holds the engine still: freeze and the loop halt (each ends with its handle's remove()), and the camera stack (engine.cameras puts its cameras on it, core/scene/cameras.js).
// "Stopped" has one meaning for a game: frozen. engine.time.freeze is what menus, flow 'paused', the page hold and errors use. engine.dev.halt is a tool's switch, not a game's: it
// stops the real-time loop and the picture with it, so tests and the dev bridge can drive the engine by engine.dev.step(). It lives under engine.dev because an AI asked to pause a game
// reached for engine.pause and got a dead screen; runState, the one answer to "why is the page not advancing", is there too. Time channels at 0 slow or stop one part of the world and are not a hold.
// Each is a named stack (core/ops/stacks.js: 'halt' and 'freeze' kind any, 'camera' kind top), so they follow the same owner rules as every shared quantity:
// engine.time.freeze('menu') is engine.mod('freeze', { owner: 'menu' }) with the loop's side effects added (ending the last halt restarts the loop).
// One entry per mechanism: the handle's remove() ends a halt / freeze (there is no engine.resume / engine.time.unfreeze).
import { readParams, keysSchema } from '../base/params.js';
import { ownerArgs } from './sharedPoint.js';
import { DEFAULT_PLAYER_ID } from '../scene/viewDefaults.js';

const FREEZE_KEYS = keysSchema(['owner', 'kind', 'still']);   // an unknown key (the old ambient) throws in dev with a did-you-mean
// The halt / freeze handle is { owner, remove() } only: no chaining, so each is ended in exactly one way.
function handle(owner, remove) { return { owner, remove }; }

/**
 * The three hold stacks: 'freeze' and 'halt' (kind any), 'camera' (kind top). services.js and the test engines call this, so both get the same stacks.
 * The halt stack does the loop side effect itself (onChange), not engine.dev.halt(): engine.mod('halt', { owner }), engine.dev.halt(owner), the handle's
 * remove() and _unhalt(owner) are then one behavior. Making mod('halt') throw instead would leave a quantity that engine.mod names in describe
 * but refuses to change, a special case to remember; with onChange there is no path that holds the stack without stopping the loop.
 * @param {any} engine
 */
export function defineHoldStacks(engine) {
  engine.mod.define('freeze', { kind: 'any', save: false, onChange: () => engine.input?._kbSync?.() });   // who froze gameplay; a freeze gives the page's key lock back (inputKeyboard.js)
  engine.mod.define('halt', { kind: 'any', save: false, onChange: () => {   // who stopped the loop; it restarts only when empty
    // the last holder leaving gives back what was there before the first: a headless page (tests, shots) stays stepped by hand, and an engine not
    // started yet gets no loop (start() begins it). Setting false and looping here made a halt taken and removed on such a page run in real time
    const P = engine.mod.get('halt');
    const dev = engine._runtime;
    if (P.size()) { if (!dev.halted) engine._haltBase = false; else engine._haltBase ??= true; dev.halted = true; engine.saves?._endLive(false); }   // a live save's jobs stop with the loop: it takes the rest of its parts now (a fatal error's save queues behind it)
    else if (engine.phase !== 'disposed') { dev.halted = engine._haltBase ?? false; engine._haltBase = null; if (!dev.halted && engine.phase !== 'constructed') engine._loop(); }
    engine.page._sync();   // a page hold is about the real-time loop: there is none while the loop is stopped (core/engine/page.js)
  } });
  // who is the camera: one entry per camera (core/scene/cameras.js); the highest priority is live, the latest among equals. One stack per player id (a name, not a record)
  engine.mod.define('camera', { kind: 'top', per: true, byKey: true, save: false });
}

/**
 * freeze / frozen / still: mixed into Time (core/time/time.js), so they are engine.time.freeze / frozen / still. They live in this file
 * next to the hold stacks they read; "stopped" is a state of time, so the public name is under engine.time.
 */
export const freezeMethods = {
  // Gameplay freeze (menus, flow 'paused'): no fixed steps (movement, timers, tick and every time view but ambient stop) while frame hooks
  // and rendering go on, so the picture and UI stay alive.
  // Gameplay logic (quest checks, cutscene waits) belongs in fixed, or check engine.time.frozen first in frame (see the top of this file).
  // Unlike dev.halt(), which stops rendering too and is for tests and step(). owner is the freezer's name; play resumes only when all
  // have unfrozen. step() obeys freezes as well. Same owner rules as every stack (core/ops/stacks.js).
  /**
   * Freeze gameplay for owner (default 'game'; freeze({ owner, kind }) works too). kind 'title' marks a title screen waiting for start (runState 'title-frozen').
   * Ambient motion (uniforms.uTime: wind, water, clouds), skeletal animation and particles keep moving behind the freeze, as behind a pause menu; still: true stops them too
   * (a photo, a cutscene still; the page's own hold).. UI and the camera stay live.
   * Returns a handle whose remove() releases this owner's freeze. Same as engine.mod('freeze', { owner }) plus the kind.
   * @param {string | { owner?: string, kind?: 'title', still?: boolean }} [owner] @param {{ kind?: 'title', still?: boolean }} [opts]
   * @returns {{ owner: string, remove(): void }}
   */
  freeze(owner, opts) {
    const a = ownerArgs(owner, opts);
    readParams('engine.time.freeze()', FREEZE_KEYS, a.opts);
    const h = this.engine.mod.get('freeze').take({ owner: a.owner, value: { kind: a.opts.kind ?? null, still: !!a.opts.still } });
    return handle(a.owner, h.remove);
  },
  /** True while someone has frozen gameplay */
  get frozen() { return this.engine.mod.get('freeze').value(); },
  /** True while a freeze asked for a full still (freeze(owner, { still: true })): code that moves things on frame dt reads this, as animation and particles do */
  get still() { const F = this.engine.mod.get('freeze'); return F.size() > 0 && F.entries().some(h => h.value?.still); },   // read per character and animator: nothing built while no one froze
};

const HOLD_STACKS = { halt: 'halt', freeze: 'freeze', debugView: 'debug.view' };
/**
 * Everyone who holds something, in one place (empty parts left out): halt / freeze / camera / debugView [{ owner, at, priority? }]; input [{ context, owner,
 * pass }] (pushed input contexts); gates { action: [owners] } (input.gate); shadowed { action: [causes] } (input.blockedBy). Every other shared value is in describe().shared (core/ops/stacks.js).
 * Lives here, next to the hold stacks it reads, so describe() and the input-holds test use the same function (no second copy).
 * "Why can't I move / why is time slow" is answered here without knowing which module did it.
 */
export function describeHolds(e) {
  const out = {};
  for (const [k, n] of Object.entries(HOLD_STACKS)) { const h = e.mod.has(n) ? e.mod.get(n).holders() : []; if (h.length) out[k] = h; }
  // the camera stack is one per player: the local player's under 'camera' (what engine.camera shows), another player's under 'camera[<id>]'
  if (e.mod.has('camera')) {
    const cam = e.mod.get('camera'), local = e.players?.localId ?? DEFAULT_PLAYER_ID;
    for (const id of cam.ids()) { const h = cam.holders(id); if (h.length) out[id === local ? 'camera' : `camera[${id}]`] = h; }
  }
  const inp = e.input.holders; if (inp.length) out.input = inp;
  const g = e.mod.has('input.gate') ? e.mod.get('input.gate') : null, gates = {};
  for (const id of g?.ids() ?? []) if (g.size(id)) gates[id] = g.names(id);
  if (Object.keys(gates).length) out.gates = gates;
  // actions whose own context is on the stack but a pass-through context above binds the same key: the one block holds.input does not already show,
  // with every cause input.blockedBy gives
  const shadowed = {};
  for (const a of e.input.actions.keys()) { const why = e.input.blockedBy(a); if (why.some(w => w.startsWith('shadowed-by:'))) shadowed[a] = why; }
  if (Object.keys(shadowed).length) out.shadowed = shadowed;
  return out;
}
