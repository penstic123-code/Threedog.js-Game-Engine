// Interactions module: the `interact` part of world records. A record that carries it shows a prompt near it ("E · Talk") and the interact key uses it
// (dialogue, pickup, fishing, chopping...). What it does is code on the record's kind, how it is set up is plain data on the record (saved with it):
//
// engine.world.define('door', { present: rec => mesh(), parts: { interact: { label: rec => rec.open ? 'Close' : 'Open', onUse: (rec, { actor }) => toggle(rec) } } });
// engine.world.add({ id: 'door-1', kind: 'door', position: [3, 0, 5], interact: { radius: 2.5, once: true } });
//
// The kind's part definition holds the functions and the defaults: label (text or rec => text), enabled(rec, { actor }) (false hides the prompt), onUse(rec, { actor }),
// radius / height / action / hold / approach / once (a value or rec => value). The record's `interact` field overrides any of the plain ones per record; a record
// whose kind defines the part is usable without the field, interact: null opts it out. Everything is called with (rec, { actor }): actor is the world record id
// of who uses it (engine.players.local.id for the local user, a net peer's or an NPC's id when they run interaction.use).
// Using one is the op interaction.use { id?, action? } (recipes/03-shared-ops.md): the interact key (in fixed), a click on the prompt, the dev bridge and tests all
// run it, so every use is logged and checked by the same can (exists, enabled, in range, input not locked). Without id it uses the one the actor would pick now.
// Who interacts is engine.players.local.id (core/ops/actor.js), measured with engine.control.position(): the player by default, a vehicle or squad member when the game says so.
// A seat (engine.input.addSeat) presses for its own player; the prompt and the options stay engine.players.local.id's, since one screen shows one prompt.
// How the one in front of you is chosen is the pick option: 'nearest' | 'facing' | 'aim' | a function (see interactions()). Each action is picked on its own,
// so one record can carry "Open" and "Lock" as two interactions with different action names (each bound to the game's own key).
// The prompt is the UI part 'prompt' (default interactionPrompt.js, CSS class .threedog-prompt): replace it or turn it off with engine.ui.set('prompt', ...);
// prompt height interactions({ promptHeight }) (meters)
// hold: seconds turns the press into "keep it down": the engine counts progress on fixed steps and interrupts it on release, leaving reach, disabled or
// locked input, in one place, so no game re-writes a hold timer per verb; the prompt part gets progress 0-1 to draw.
// approach: true walks the actor's character there first (walkTo), then uses it: point-and-click, "talk to the shopkeeper across the room".
// once: true marks the record `interact.spent` after a use that went through: the record is the save, so a load or a new game brings the state back with it, and a model
// that should vanish says so in its kind's `show` (rec => !rec.interact?.spent). Things that go in a bag, respawn or are decided by a net host: pickups.js.
// Finding candidates reads the part's own xz grid (engine.world.partNear) at each record's position, the record being the authority for where a thing is; the world keeps
// which records carry the part (definePart), so a pick never walks the whole world. Only records with an unbounded
// reach (radius 'any') are measured every pick. Candidates are measured exactly and ties go to the smaller id, so a pick equals a full scan of every record.
import * as THREE from 'three/webgpu';
import { worldToScreen } from '../../ui/UI.js';
import { promptPart } from './interactionPrompt.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { codedError, coded } from '../../core/base/errorHints.js';
import { reportError } from '../../core/base/errors.js';
import { failure } from '../../core/ops/opsFail.js';
import { DEV, warnOnce, fmt } from '../../core/base/validate.js';
import { isPlainObject } from '../../core/base/util.js';
import { hintKey, keyed } from '../../core/input/inputPad.js';
import { interactionScan, PICKS } from './interactionScan.js';

const APPROACH_ARRIVE = 1.2;   // approach: meters from the target the walk stops at (inside the default 2.5 m reach, outside a body's radius)
const V = new THREE.Vector3();
const W = new THREE.Vector3();

// The line that makes an action usable; the preset only for the action it covers. The message carries it because this fault looks like a working game to
// every other tool, so whoever hits it needs the fix on the spot.
const bindLine = action => action === 'interact'
  ? 'createEngine({ bindings: { ...presets.bindings.interact } }), or engine.input.bind(presets.bindings.interact) (E / gamepad X)'
  : `engine.input.bind('${action}', ['KeyX'])`;
const SETUP_FIX = "e.g. engine.use(world(), interactions({ ...presets.interactions.nearest })) (import { presets } from '@threedog/kits/presets'), or interactions({ pick: 'nearest' | 'facing' | 'aim' | fn })";

export class Interactions {
  constructor(engine, { action, promptHeight, radius, pick } = {}, ctx) {
    // No default pick and no default key: which object counts as "in front of you" and which key uses it are the game's choices (genericity rule:
    // core carries no preset). presets.interactions.* are the picks, presets.bindings.interact the keys (declared here, bound by the game).
    if (pick === undefined) throw codedError('interaction-setup', `interactions(): no pick given; ${SETUP_FIX}`);
    if (typeof pick !== 'function' && !PICKS.includes(pick)) {
      throw codedError('interaction-setup', `interactions({ pick }): '${pick}' is not a pick mode. Use ${PICKS.map(p => `'${p}'`).join(' | ')} or a function (candidates, ctx) => candidate`);
    }
    ctx.track(engine.input.define(action, { label: 'input.interact', owner: 'interactions' }));
    this.engine = engine;
    this.action = action;
    this.radius = radius;
    this.promptHeight = promptHeight ?? 2.4;
    /**
     * How the interaction in front of the actor is chosen; can be swapped at runtime (first person: 'aim', top-down: 'nearest') @type {'nearest' | 'facing' |
     * 'aim' | Function}
     */
    this.pickMode = pick;
    /** @internal what a pick needs from the records that carry the part (world.partItems('interact')), derived again when they change: the records of unbounded reach, the largest finite reach */
    this._wide = new Set();
    this._maxR = 0;
    this._dirty = false;
    /** @internal candidates of the current query (reused) */
    this._cand = [];
    this._onRec = rec => {
      const it = this._item(rec);
      if (it && it.radius !== Infinity) this._cand.push(it);
    };
    /** The interaction the prompt shows (best over all actions), null if none */
    this.current = null;
    /** One best interaction per action this frame ([{ action, id, label }]) for a prompt that lists several keys */
    this.options = [];
    /** @internal action -> how many records use it, derived from the part's records: a pass does not walk every record to list them */
    this._actions = new Map();
    ctx.track(engine.input.addTouchButton(action, 'input.interact'));
    ctx.ui.define('prompt', e => promptPart(e, down => {
      if (this.current?.hold > 0 && !this._hold && engine.input.enabled) this._beginHold(this.current, { down }, engine.players.localId);
    }));
    /** @internal clicking the prompt: the same op as the interact key */
    this._use = () => { if (this.current) engine.ops.run('interaction.use', { id: this.current.id }, { source: 'player' }); };
    this._shown = false;
    /** The hold in progress { id, action, seconds, progress (0-1) }, null when none. Read-only: releasing the key stops it @type {any} */
    this.holding = null;
    /** @internal dev: an add since the last key check */
    this._keysDue = false;
    /** @internal ids of the once records whose async onUse has not settled: not spent yet, but not usable twice either */
    this._waiting = new Set();
    const w = engine.world;
    // the part's records are kept by the world (definePart); a change in who carries it or in its field only makes the derived summary stale
    const stale = () => { this._dirty = true; };
    ctx.track(w.definePart('interact', { byKind: true, check: checkPart, attach: stale, detach: stale }));
    ctx.track(engine.events.on('world:load', () => { if (engine.saves?.replacing) this._waiting.clear(); }));   // a load, not an atomic rollback: what was waiting belongs to the state just left
  }

  /**
   * @internal Every use ends here (key, click, hold, approach, op), and is judged when onUse has settled, sync or async. An async one hands back a Promise of the same answer,
   * which never rejects: the key press that started it has nobody listening. A state replaced while it waited is not the state it was used in, so it spends nothing there
   */
  _run(it, actor) {
    const e = this.engine;
    const r = it.onUse(actor);
    if (typeof r?.then !== 'function') return this._judge(it, r);
    const state = e.saves?.generation;
    this._waiting.add(it.id);   // a record removed while it waited spends nothing below: that one is gone
    return r
      .then(
        v => (e.saves?.generation === state && e.world.get(it.id) === it.rec ? e.ops.allow(() => this._judge(it, v)) : v),
        err => {
          reportError(e, err, `interaction '${it.id}' onUse`, { soft: true });
          return failure('error');
        },
      )
      .finally(() => {
        if (e.saves?.generation === state) this._waiting.delete(it.id);
      });
  }

  /** @internal once counts only a use that went through; it is written on the record, so the save has it */
  _judge(it, r) {
    if (r?.ok === false) return r;
    // shortcut: once lives on the local peer (interaction.use is net: 'local'); a thing all peers share in a net game is a pickup (the host decides)
    if (it.once) this.engine.world.set(it.id, { interact: { ...this.engine.world.get(it.id)?.interact, spent: true } });
    return r;
  }

  /** @internal The key went down and nothing was used: logged like a refused interaction.use, with the same codes. A record, not a warning: tapping E in a menu is normal play */
  _pressRefused(action, reason, actor = this.engine.players.localId) {
    const e = this.engine;
    e.ops.noteRefusal('interaction.use', { action, ...(reason === 'inputLocked' && { by: lockFacts(e).by }) }, { reason, actor, source: 'player' });
  }

  /** Fixed step: each action's key fires that action's pick (input snapshot, frame-rate independent; picked on the spot, not from last frame). @internal */
  fixed(dt) {
    this._derive();
    const inp = this.engine.input;
    if (!inp.enabled) {
      if (this._hold) this._interrupt('inputLocked');
      // a press that does nothing still leaves a trace: an open dialogue swallowed every E, and the game's test could only report "have 0"
      for (const a of this._actions.keys()) if (inp.pressedRaw(a)) this._pressRefused(a, 'inputLocked');
      return;
    }
    if (this._hold) this._tickHold(dt);
    for (const actor of this.engine.localActors()) {
      const src = this.engine.players.get(actor)?.input ?? (actor === this.engine.players.localId ? inp : null);   // a seat presses for its own player
      if (src) this._presses(src, actor);
    }
  }

  /** @internal The presses of one input, engine.input or a seat, for the actor it acts for. One hold at a time: a press during someone's hold waits for it to end */
  _presses(input, actor) {
    for (const a of this._actions.keys()) {
      if (!input.pressed(a) || this._hold) continue;
      const b = this.pick(actor, a);
      if (!b) {
        this._pressRefused(a, 'nothingNear', actor);
        continue;
      }
      if (b.hold > 0) {
        this._beginHold(b, input, actor);
      } else {
        this.engine.ops.run('interaction.use', { id: b.id }, { source: 'player', actor });
      }
    }
  }

  /** @internal Keyboard, seat and prompt share a single fixed-step hold. */
  _beginHold(it, input, actor) {
    this._hold = { it, action: it.action, t: 0, input, actor };
    this._holdView();
    this.engine.events.emit('interaction:hold', { id: it.id, action: it.action, seconds: it.hold });
  }

  /** @internal One fixed step of the hold: released / removed / disabled / out of reach interrupts it, else it counts; complete = the op interaction.use */
  _tickHold(dt) {
    const h = this._hold;
    const e = this.engine;
    const it = this._item(e.world.get(h.it.id));   // read again: the record may have changed or gone while the key was down
    const p = e.control.position(h.actor);
    const why = !h.input.down(h.action)
      ? 'released'
      : !it || !e.world.inZone(it.rec)
        ? 'removed'
        : !it.enabled(h.actor)
          ? 'disabled'
          : !p || this._where(it).distanceTo(W.set(p.x, p.y ?? 0, p.z)) >= it.radius
            ? 'tooFar'
            : null;
    if (why) return this._interrupt(why);
    h.t += dt;
    this._holdView();
    if (h.t < it.hold) return;
    this._hold = this.holding = null;
    e.ops.run('interaction.use', { id: it.id }, { source: 'player', actor: h.actor });
  }

  /** @internal */
  _holdView() {
    const h = this._hold;
    this.holding = { id: h.it.id, action: h.action, seconds: h.it.hold, progress: Math.min(1, h.t / h.it.hold) };
  }

  /** @internal */
  _interrupt(reason) {
    const h = this._hold;
    this._hold = this.holding = null;
    this.engine.events.emit('interaction:interrupt', { id: h.it.id, action: h.action, reason, progress: Math.min(1, h.t / h.it.hold) });
  }

  /** Per frame: pick per action for options, and the prompt follows the best one. @internal */
  update() {
    this._derive();
    this._update();
  }

  /**
   * @internal Dev: an interaction whose action has no key is reached by no key press, and nothing else would say so. A warning, not a throw: a click-only or touch-only
   * game runs the op from its own code and is right, so this must not stop it (bind the action to [] to say so and the warning ends). Only once running: code right
   * after `await engine.start()` may still bind. describe() keeps the note for every build.
   */
  _checkKeys() {
    this._keysDue = false;
    for (const a of this._actions.keys()) {
      if (this.engine.input.isUnbound(a)) {
        warnOnce(coded('interaction-no-key', `interactions: action '${a}' has no key, so no key press reaches what was added to it. Add: ${bindLine(a)}. Reached by a click or your own code? engine.input.bind('${a}', []) says so`), `interaction-no-key:${a}`);
      }
    }
  }

  /** @internal */
  _update() {
    if (DEV && this._keysDue && this.engine.phase === 'running') this._checkKeys();
    this.options.length = 0;
    const best = this.current = this._actions.size > 1 ? this._perAction() : this.pick();
    if (best && this._actions.size === 1) {
      this.options.push({ action: best.action, id: best.id, label: labelOf(best, this.engine.players.localId) });
    }
    const input = this.engine.input;
    const part = this.engine.ui.get('prompt');
    if (!best || !input.enabled || !part) {
      if (this._shown) part?.hide();
      this._shown = false;
      return;
    }
    const label = labelOf(best, this.engine.players.localId);
    const key = hintKey(input, best.action);
    V.copy(best.rec.position);
    V.y += best.height ?? this.promptHeight;
    const s = worldToScreen(this.engine, V);
    // progress: the running hold on this one (0-1), 0 for a hold not started, null for a plain press
    const progress = this._hold?.actor === this.engine.players.localId && this.holding?.id === best.id ? this.holding.progress : best.hold > 0 ? 0 : null;
    part.update({ id: best.id, action: best.action, key, label, text: keyed(key, label), x: s.x, y: s.y, onScreen: s.onScreen, use: this._use, options: this.options, progress });
    this._shown = true;
  }

  /** @internal Several actions: fill options, return the default action's pick (else the first found) for the prompt */
  _perAction() {
    let main = null;
    let first = null;
    for (const a of this._actions.keys()) {
      const b = this.pick(undefined, a);
      if (!b) continue;
      this.options.push({ action: a, id: b.id, label: labelOf(b, this.engine.players.localId) });
      if (a === this.action) main = b;
      first ??= b;
    }
    return main ?? first;
  }
}

Object.assign(Interactions.prototype, interactionScan);

// label / enabled / onUse all get (rec, { actor }): who is asking is part of the question (a door that only its owner may open, a shop that greets each
// net peer by name), so a game never has to read engine.players.local inside them and they stay right for NPCs and peers
const labelOf = (it, actor) => it.label(actor);
// Who walks an approach: the actor's character. A player's is its body (a player on a boat has no character to walk: its body is the boat, so 'cannotWalk');
// an NPC actor (a squad / RTS game) is its model, which exists only while it is built near: a far NPC has none here, so 'cannotWalk' too
export const walkerOf = (e, actor) => {
  const who = e.players.get(actor), ch = who ? who.character : e.control.characterOf(actor);   // a player's id is never looked up as a character: on a boat it has none
  return ch?.walkTo ? ch : null;
};

const PART_STRINGS = {
  bad: "interact part of '{id}': {what}. The record's interact field is { radius?, height?, action?, hold?, approach?, once?, label?, ... } plain data; label / enabled / onUse are functions of the kind: world.define('{kind}', { parts: { interact: { onUse } } })",
};
/** The part's check, run when a record carrying it is added or its field is set (world.definePart): wrong values stop here, not at the first key press @internal */
function checkPart(rec, d) {
  const bad = what => { throw codedError('interaction-option', fmt(PART_STRINGS.bad, { id: rec.id, kind: rec.kind, what }), TypeError); };
  if (!isPlainObject(d)) bad(`expected an object, got ${JSON.stringify(d)}`);
  // null is 'not set' (an NPC's record keeps label: null when its label is a function in the runtime)
  if (d.radius != null && d.radius !== 'any' && !(d.radius > 0)) bad(`radius is meters > 0 or 'any' (from anywhere, usually with approach), got ${JSON.stringify(d.radius)}`);
  if (d.hold != null && !(typeof d.hold === 'number' && d.hold >= 0)) bad(`hold is the seconds the key stays down (hold: 1.5), got ${JSON.stringify(d.hold)}`);
  if (d.action != null && typeof d.action !== 'string') bad(`action is the name of an input action, got ${JSON.stringify(d.action)}`);
  if (d.label != null && typeof d.label !== 'string') bad(`label in the record is text; a function goes in the kind: world.define('${rec.kind}', { parts: { interact: { label: rec => text } } })`);
}

const INTERACTION_PARAMS = {
  action: { type: 'string', default: 'interact', desc: 'input action that uses the interaction' },
  pick: { type: 'any', optional: true, desc: "which one counts as in front of you: 'nearest' | 'facing' | 'aim' | a function (required; checked with a fix hint on install)" },
  radius: { type: 'number', default: 2.5, min: 0, desc: 'default reach in meters (a record or its kind can set its own)' },
  promptHeight: { type: 'number', optional: true, desc: 'prompt height above the target (meters)' },
};

/**
 * Interactions module. Installs engine.interactions.
 * pick is required (the engine picks none; presets.interactions.* name them); the game binds the action's keys (presets.bindings.interact: E / gamepad X). radius: default reach in meters (2.5); pick: how the
 * interaction in front of the actor is chosen —
 * 'nearest' (top-down and third person), 'facing' (only what the actor faces, within 60°: souls-likes, the door behind you stays dark),
 * 'aim' (closest to the screen-center ray: first person and shooters), or a function (candidates, ctx) => one of candidates | null,
 * where candidates are the enabled ones in range ({ id, record, action, label, distance }, nearest first) and ctx is { engine, actor, position, action }.
 * @example engine.use(world(), interactions({ ...presets.interactions.nearest }));   // + createEngine({ bindings: presets.bindings.interact }): E, the nearest one
 * engine.use(interactions({ pick: 'aim', radius: 2 }));                                       // first person
 * engine.use(interactions({ pick: (list) => list.find(c => c.id.startsWith('npc')) ?? list[0] }));   // people before things
 * @param {{ action?: string, promptHeight?: number, radius?: number, pick: 'nearest' | 'facing' | 'aim' | ((candidates: any[], ctx: any) => any) }} opts
 */
export function interactions(opts) {
  const o = readParams('interactions', INTERACTION_PARAMS, opts ?? {});
  let i = null;
  return {
    name: 'interactions',
    skipKind: 'none',
    type: 'rules',
    provides: ['interactions'],
    requires: ['world', '@gameplay'],
    label: 'Interactions',
    params: INTERACTION_PARAMS,
    options: o,
    noSkip: 'a prompt and a hold are re-read on the next fixed step; a once record is data',
    stage: 'gameplay',
    // o: the schema defaults are filled in, the class repeats none
    install(e, ctx) {
      e.i18n.set({ 'zh-CN': { 'module.interactions': '交互' }, en: { 'module.interactions': 'interactions' } });
      i = new Interactions(e, o, ctx);
      defineUse(e, ctx, i);
      return i;
    },
    fixed(dt) { i.fixed(dt); },
    frame() { i.update(); },
    sessionEnd() { if (i._hold) i._interrupt('replaced'); },
    // interactions are "weak" info: when an NPC, pickup or entity already reported the same object, only add "interactable: xxx"
    describe(e, ctx) {
      // no key: not "interactable", and no plain "interact: X" on an NPC's line, because no player input reaches it
      const w = e.world;
      const near = [];
      w.partNear('interact', ctx.center, ctx.radius, (r, d2) => near.push([d2, r]));
      for (const [, rec] of near.sort((a, b) => a[0] - b[0])) {
        const it = i._item(rec);
        if (it?.enabled(e.players.localId)) {
          const name = labelOf(it, e.players.localId);
          const noKey = e.input.isUnbound(it.action);
          ctx.near(w.view(rec.id) ?? rec.position, { name, kind: noKey ? 'noKey' : 'interactable', use: noKey ? `${name} (no key bound for '${it.action}')` : name }, true);
        }
      }
      if (i.current) return { current: labelOf(i.current, e.players.localId) };
    },
  };
}

/**
 * What keeps input locked, for the inputLocked result: a bare code sent a script through describe to learn that the title was still up.
 * by: the top opaque input context without its ui- / win- prefix ('title', 'settings', 'dialogue', 'cutscene', a game's own context).
 */
function lockFacts(e) {
  const top = (e.input.holders ?? []).filter(h => !h.pass).at(-1)?.context ?? 'unknown';
  const by = top.replace(/^(ui|win)-/, '');
  return by === 'title' ? { by, fix: "start a run: engine.dev.state.apply({ play: true }) or threedog state play=1 (session.newGame() alone leaves the title open)" } : { by };
}

/** The engine op interaction.use { id?, action? }: what the interact key, the prompt click, the dev bridge and tests all run */
function defineUse(e, ctx, i) {
  const find = (id, action, c) => id !== undefined ? i._item(e.world.get(id)) : i.pick(c.actor, action);
  ctx.ops.define('interaction.use', {
    desc: 'Use an interaction (talk, pick up, open...); without id, the one the actor would pick now (optionally for one action)',
    args: { id: 'string?', action: 'string?' },
    net: 'local',   // the prompt and reach are this player's; game ops inside onUse are routed to the host (net: 'peer' ones) or refused
    can(e, { id, action }, ctx) {
      const it = find(id, action, ctx);
      if (!it || !e.world.inZone(it.rec)) return id === undefined ? 'nothingNear' : 'unknown';
      if (!it.enabled(ctx.actor)) return 'disabled';
      if (ctx.actor === e.players.localId && !e.input.enabled) return { code: 'inputLocked', facts: lockFacts(e) };
      if (it.approach && !walkerOf(e, ctx.actor)) return 'cannotWalk';
      const p = e.control.position(ctx.actor);
      if (!p) return 'nothingNear';
      if (it.approach) return true;
      // tooFar names the distance, the radius and where to stand: a bridge / test call (threedog op interaction.use) with the player elsewhere
      // got a bare 'tooFar' and the AI guessed; applyState({ pos }) next to `at` first
      const d = V.copy(it.rec.position).distanceTo(W.set(p.x, p.y ?? 0, p.z));
      const r1 = v => Math.round(v * 10) / 10;
      return d >= it.radius ? { code: 'tooFar', facts: { distance: r1(d), radius: it.radius, at: { x: r1(V.x), z: r1(V.z) } } } : true;
    },
    // onUse's return value is the op's value; { ok: false, code } fails the op (pickups: code 'full' when the bag is full). An async onUse: the value is a Promise of that answer.
    // approach from afar: the value is { approaching } (a Promise of onUse's result after arrival, or the walk's { status } when it did not arrive)
    run(e, { id, action }, ctx) {
      const it = find(id, action, ctx);
      if (!it.approach) return i._run(it, ctx.actor);
      const ch = walkerOf(e, ctx.actor);
      const q = it.rec.position;
      if (Math.hypot(q.x - ch.position.x, q.z - ch.position.z) <= APPROACH_ARRIVE + 0.3 && Math.abs(q.y - ch.position.y) <= (e.control.movement?.height ?? 2)) {
        return i._run(it, ctx.actor);
      }
      // the game holds this character on the walk's layer: 'cannot walk now' is an answer, and from the key press in a fixed step a throw would freeze play
      let walk;
      try {
        walk = ch.walkTo(q, { arrive: APPROACH_ARRIVE });
      } catch (err) {
        if (err?.code === 'control-conflict') return { ok: false, code: 'cannotWalk' };
        throw err;
      }
      // used after arrival, so checked again then: removed or disabled while walking = not used
      // the op ended steps ago: the use is the same op again, now in reach, so it has its actor, source, checks and a line in the history
      const use = () => {
        const u = e.ops.run('interaction.use', { id: it.id }, { actor: ctx.actor, source: ctx.source });
        return u.ok ? u.value : u;
      };
      // the handle of the task it started: remove() calls the walk off, and the walk's cancelled answer is what approaching settles with
      return {
        approaching: Object.assign(
          walk.then(r => r.status === 'arrived' && e.world.get(it.id) && it.enabled(ctx.actor) ? use() : r),
          { remove: () => walk.remove() },
        ),
      };
    },
    // no key: the op still runs when code asks (a click-only game), but it is not offered, so `ops` shows no ✓ for what no key reaches; describe() says why
    offers(e, ctx) {
      const it = find(undefined, undefined, ctx);
      return it && !(ctx.actor === e.players.localId && e.input.isUnbound(it.action)) ? [{ id: it.id }] : [];
    },
    reasons: {
      unknown: 'No interaction with this id',
      nothingNear: 'No interaction in range',
      disabled: 'Its enabled() is false',
      tooFar: 'Actor is outside its radius',
      cannotWalk: 'approach walks the player; this actor has no character to walk',
      inputLocked: 'A title, window, dialogue or cutscene locks input; facts.by names it',
    },
  });
}

// Why this detection: hand-written interaction often compares Math.hypot(...) < RULES.cartReach next to engine.input.pressed('mine') and a hud hint; a check limited to numeric thresholds and E / interact words missed it.
// Two signals needed: a distance comparison (threshold may be a name or a number) plus a nearby player-facing hud hint, or an E key itself.
// Not matched: arbitrary action names or keys: pressed('attack' / 'use') && distanceTo(enemy) < weapon.range is combat reach; toast is a result, not a prompt (it caused a false report on a falling-rock handler).
export const handRolled = [{ kind: 'reach', docRef: 'recipes/10-items-quests.md', seen: 'a hand-made reach check for interacting', use: 'an interact part on a world record (engine.world.define(kind, { parts: { interact } }); engine.interactions shows the prompt and runs the key): range and the interact action are handled', quiet: /\b(engine|e|eng|ctx)\.interactions\b/, code: /(?:\bdistanceTo(?:Squared)?\(|\bMath\.hypot\(|\bdist(?:ance)?\w*)[^;]*<=?\s*[\w.]/, near: [{ re: /KeyE|['"]e['"]|press e\b|\.hud\.add\(\s*\{\s*kind:\s*['"]hint/i, lines: 6, on: 'raw' }] }];
