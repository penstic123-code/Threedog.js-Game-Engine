// engine.dev.state.apply: one-call scenarios.
// Reproduce a scenario in one call: engine.dev.state.apply({ time, season, weather, pos, at, save, wait, cutscene, cam, play, fresh, state }), engine.dev.state.define(name, params).
// In dev (or with createEngine({ urlState: true })) URL parameters are read automatically: /?time=18:30&weather=rain&pos=40,-20&cutscene=skip&wait=3&state=name
// ?play (any value) leaves the title screen the way its Start does (engine.session.newGame(), then the title part closes; flow's start state too): `shot --play`, tests
// ?fresh (bare, or ?fresh=1; false and 0 do nothing) deletes every save of this page first, so the title offers no Continue and a key press on it starts a new run; on a running page it also ends
// the run and goes back to the title (session.quit). For repeatable script runs: Enter on a title picks Continue when a save exists, so a rerun played the last
// autosave. ?fresh&play is a clean start in play, with or without a title screen. Read from the URL in dev mode only: outside it early() drops fresh with one warning,
// even with createEngine({ urlState: true }), because a link must never delete a player's saves in a shipped game. The game's own engine.dev.state.apply({ fresh: true }) still acts
// ?at=<place> is ?play plus standing at a named place, with the game's own camera on the player: `shot --at <place>`. Every game wrote this by hand (15-20 lines), and
// a placement made before session:start is undone by it, so it happens here, after the run started. Names are a module's: its applyState hook answers { at } with
// a position, and core does the placing, so core names no module
//
// Who handles which key: core handles save (saves.load), pos and at (player.placeAt, whose character:placed makes a rig that eases jump instead of glide across the map; or sets the focus without a player) and wait (advances with engine.dev.step);
// the rest go to the module hook applyState(e, params) (written like the describe hook): calendar -> time and season (sky -> its fixed time without a calendar), weather -> weather, timeline -> cutscene.
// Two phases, both called from start():
//   early(): before modules are ready, applies save, pos, time, weather (terrain is generated directly at the new position)
//   late(): after engine:ready, play (start a run when the title is up), at, cam (engine.dev.pose), cutscene ('skip' skips the opening cutscene), sets weather once more, advances wait seconds, aligns time again, then emits state:applied
// In a game, await engine.dev.state.apply({...}) at any time runs both phases back to back; it resolves to { ok, refused: [{ key, value, reason }] }, because a request
// that did nothing (a weather name the game lacks, a key no module handles) must not read as done. A hook refuses with { refused: { key: reason } }; it names the
// keys it handles in its module's stateKeys (a hook without stateKeys counts for every key, so a game's own hook is never refused for it).
import { warnMissing, warnOnce, DEV } from '../base/validate.js';
import { xzOf, yOf } from '../base/math.js';
import { unsettled } from '../engine/headlessLoad.js';
import { codedError } from '../base/errorHints.js';
import { STEP } from '../time/time.js';
import { Pose } from '../scene/pose.js';

// fresh deletes saves, so it acts only on a clear yes (a bare ?fresh reads as ''); anything that is neither a yes nor a no is refused in _expand, never ignored
const FRESH_ON = [true, 1, '1', ''], FRESH_OFF = [false, 0, '0', 'false'];
const freshOn = v => FRESH_ON.includes(v);
// met without a module: play has its own core path, and skipping a cutscene in a game without any has nothing left to do
const NOTHING_NEEDED = ['play', 'cutscene'];
// the keys core itself reads. Every other key is a module's, named in its stateKeys: core keeps no list of what modules exist
const KEYS = ['state', 'pos', 'at', 'save', 'wait', 'cutscene', 'cam', 'play', 'fresh'];

export class UrlState {
  constructor(engine, { fromUrl = false, dev = DEV } = {}) {
    this.engine = engine;
    this.fromUrl = fromUrl;
    this.dev = dev;
    this._ended = false;       // fresh ended a running playthrough, so play must start one even when no title is up
    this.states = new Map();   // name -> params
    this.pending = null;       // URL parameters (used by start())
    this.applied = false;      // URL parameters are fully applied (npm run shot waits for it)
    this._refused = new Map(); // key -> { key, value, reason } of the apply in progress
  }
  /** Returns a handle: like other registrations there is only remove() to undo; after a same-name redefinition the old handle's remove() will not delete the new one */
  define(name, params, { owner } = {}) {
    this.states.set(name, params);
    return { owner, remove: () => { if (this.states.get(name) === params) this.states.delete(name); } };
  }

  /** Expand the state name, check spelling, and turn strings from the URL into numbers */
  _expand(params) {
    let p = { ...params };
    if (p.state != null) {
      const s = this.states.get(p.state);
      if (!s) warnMissing('state', p.state, [...this.states.keys()]);
      p = { ...s, ...p };
      if (s) delete p.state;
    }
    if (p.fresh != null && !freshOn(p.fresh) && !FRESH_OFF.includes(p.fresh)) throw codedError('state-value', `applyState({ fresh: ${JSON.stringify(p.fresh)} }): fresh takes true or 1 (delete the saves), false or 0 (keep them)`);
    if (typeof p.pos === 'string') {
      const pair = p.pos.split(',').map(s => s.trim() ? Number(s) : NaN);
      if (pair.length !== 2 || !pair.every(Number.isFinite)) throw codedError('state-value', `applyState({ pos: ${JSON.stringify(p.pos)} }): pos takes 'x,z' in meters, two finite numbers`);
      p.pos = { x: pair[0], z: pair[1] };
    }
    if (p.pos != null) xzOf(p.pos);   // before fresh or save changes the current playthrough
    if (p.wait != null) {
      const seconds = typeof p.wait === 'string' && p.wait.trim() ? Number(p.wait) : p.wait;
      if (!Number.isFinite(seconds) || seconds < 0 || !Number.isSafeInteger(Math.ceil(seconds / STEP)))
        throw codedError('state-value', 'applyState: wait takes non-negative finite seconds representable in fixed steps');
      p.wait = seconds;
    }
    if (p.at != null) p.play ??= true;   // a place is somewhere in the game, never on the start screen
    return p;
  }
  _hooks(p, keys, turn) {
    const part = {}; for (const k of keys) if (p[k] != null) part[k] = p[k];
    if (!Object.keys(part).length) return [];
    // a hook's synchronous lines may write; it gets the request's turn, so a door it asks (session.newGame({ turn }), level.load) goes inside the request
    // the permit ends with the synchronous lines: allow() handed a Promise would hold it to the end. A hook that throws stops the ones after it from starting,
    // and goes in as a rejection, so _ask still waits for the ones already started
    const allow = fn => (this.engine.ops ? this.engine.ops.allow(fn) : fn());
    const out = [];
    for (const m of this.engine._modules.values()) {
      if (!m.applyState) continue;
      try { let r; allow(() => { r = m.applyState(this.engine, part, turn); }); out.push(r); } catch (err) { out.push(Promise.reject(err)); break; }
    }
    return out;
  }
  /** The keys of these params that a module answers @param {Record<string, any>} p */
  _moduleKeys(p) { return Object.keys(p).filter(k => !KEYS.includes(k)); }
  _refuse(p, key, reason) { this._refused.set(key, { key, value: p[key], reason }); }
  /** Run the hooks for these keys and keep what they refused; a key no installed module handles is refused here, since nothing else would ever say so */
  async _ask(p, keys, turn) {
    const mods = [...this.engine._modules.values()].filter(m => m.applyState);
    for (const k of keys) this._refused.delete(k);   // asked again (weather and time are, late in the setup): the last answer is the one that stands
    for (const k of keys) if (p[k] != null && !NOTHING_NEEDED.includes(k) && !mods.some(m => !m.stateKeys || m.stateKeys.includes(k))) this._refuse(p, k, `no installed module handles ${k}`);
    // every hook settles before the first failure goes on: the request's turn is released on that rejection (stateReplace.js), and a sibling hook still
    // running would then write over the state of the request that took the turn next (Promise.all would reject at the first failure)
    const all = await Promise.allSettled(this._hooks(p, keys, turn)), bad = all.find(x => x.status === 'rejected');
    if (bad) throw /** @type {PromiseRejectedResult} */ (bad).reason;
    const out = all.map(x => /** @type {PromiseFulfilledResult<any>} */ (x).value);
    for (const r of out) for (const [k, reason] of Object.entries(r?.refused ?? {})) this._refuse(p, k, reason);
    return out;
  }
  // A halt stops the live loop too. Loading and camera changes still need frame hooks,
  // without releasing the halt or advancing the fixed simulation.
  _pumpFrame() {
    const e = this.engine;
    if (!e._runtime.headless && !e._runtime.halted) return false;
    e._frameHooks(0, true);
    return true;
  }
  /** Wait for modules to be ready (terrain chunks must generate after a teleport) */
  async _settle() {
    const e = this.engine;
    for (let i = 0; i < 600; i++) {
      e.signal?.throwIfAborted();
      if (!unsettled(e).length) return;
      // a loading frame, not a step: how many polls this loop takes depends on how fast background threads answer, so a step here made the game
      // time at the end of the setup depend on machine speed (same input, different result). Game time moves only in _late's wait
      this._pumpFrame();
      await new Promise(r => setTimeout(r, 16));   // main-loop: yield to the browser (background threads, Promise continuations) without advancing game time
    }
    const pending = unsettled(e);
    if (pending.length) throw codedError('module-not-ready', `applyState timed out waiting for ${pending.join(', ')}`);
  }
  _place(pos) {
    const e = this.engine, [x, z] = xzOf(pos);
    const run = () => { if (e.players?.local?.character) e.players.local.character.placeAt(pos); else e.view.focus.set(x, e.ground.height(x, z, yOf(pos)), z); };
    if (e.ops) e.ops.allow(run); else run();
  }
  async _fresh(turn) {
    const e = this.engine;
    if (e.saves?.files) await Promise.all(e.saves.list().map(s => e.saves.erase(s.slot)));
    if (!e.ready) return;   // during start(): the title has not been drawn yet, and nothing runs to end
    if (e.ui?.isOpen('title')) e.ui.close('title');   // closed first so quit draws it again, without Continue
    if (e.session?.restart) await e.session.quit({ turn });
    this._ended = true;
  }
  async _early(p, turn) {
    const e = this.engine;
    if (p.state != null) this._refuse(p, 'state', 'unknown named state');
    if (freshOn(p.fresh)) {
      if (!e.saves && !e.session) this._refuse(p, 'fresh', 'state service is not enabled');
      else await this._fresh(turn);
    }
    if (p.save != null) {
      if (!e.saves?.files) this._refuse(p, 'save', 'file saves are not enabled');
      else if (!await e.saves.load(String(p.save), { turn })) this._refuse(p, 'save', await e.saves.check(String(p.save)) ?? 'the load failed, so the game went back to how it was');
    }
    if (p.pos) this._place(p.pos);
    await this._ask(p, this._moduleKeys(p), turn);
  }
  async _late(p, turn) {
    const e = this.engine;
    // play: what the title's Start does (ui/defaults.js), so the game's session:start setup runs; a module with a title of its own (flow's
    // start state) leaves it in its applyState hook. Before wait, so the advanced seconds are played seconds
    const ended = this._ended; this._ended = false;
    if (p.play != null) {
      // ended: without a title part quit leaves nothing open to press Start on, and a run that ended must still start again (session:start)
      const started = ended || !!e.ui?.isOpen('title');
      const fresh = started && (e.session?.restart ? await e.session.newGame({ turn }) : true);
      if (fresh) e.ui?.close('title');
      await this._ask(p, ['play'], turn);
      if (started && !fresh) this._refuse(p, 'play', 'the new game failed, so the game went back to how it was');   // after _ask, which clears the keys it is given
      // a new run puts the player at the start, which undid the pos of _early while `state` still printed Set
      if (fresh && p.pos && p.at == null) { this._place(p.pos); await this._settle(); }
    }
    if (p.at != null) {
      const where = (await this._ask(p, ['at'], turn)).find(r => r && !r.refused);
      // save, position, time and weather are already applied, so this is a refusal like its siblings, never a throw that leaves the rest undone
      if (where) { this._place(where); await this._settle(); }   // the ground and models around the place, before wait and the picture
      else if (!this._refused.has('at')) this._refuse(p, 'at', 'no installed module knows place names: install content(), or use pos=x,z');
    }
    await this._ask(p, ['cutscene', ...this._moduleKeys(p)], turn);   // once more: an opening's own weather or time, or settings in engine:ready, may have changed them
    if (p.wait > 0) for (let s = p.wait; s > 1e-6; s -= 0.5) {   // advance in small slices so Promises (the next cutscene segment) and background threads continue between them
      e.signal?.throwIfAborted();
      await (e.dev ? e.dev.step(Math.min(0.5, s), { render: false, describe: false }) : e._step(Math.min(0.5, s), { render: false, describe: false }));   // await: an async data step makes it a Promise
      await new Promise(r => setTimeout(r, 0));   // main-loop: yield to the browser (background threads, Promise continuations) without advancing game time
    }
    e.signal?.throwIfAborted();
    await this._ask(p, this._moduleKeys(p), turn);        // advancing moves time and the day, so align them last
    // a camera pose: an object { position, target?, fov? }, or the text a URL carries ('x,y,z,tx,ty,tz[,fov]')
    const cam = typeof p.cam === 'string' ? Pose.parse(p.cam) : p.cam;
    if (p.cam != null && !cam) this._refuse(p, 'cam', "cam is a pose written 'x,y,z,tx,ty,tz[,fov]' (meters, fov in degrees) or { position, target?, fov? }");
    if (cam && (!e.cameras || !e.dev?.pose?.(cam))) this._refuse(p, 'cam', 'camera pose service is unavailable');
    else if (cam) {
      // the pose is live from the next frame (the camera stack is read per frame): a picture or a read right after apply must see it, in a browser as well as headless
      const live = () => e.cameras.isLive(e.cameras.live()?.rig);
      for (let i = 0; i < 120 && !live(); i++) {
        e.signal?.throwIfAborted();
        if (!this._pumpFrame()) await new Promise(r => setTimeout(r, 16));   // main-loop: yield to the browser's own frame
      }
      if (!live()) this._refuse(p, 'cam', 'camera pose did not become live');
      else await this._settle();                     // a picture of the pose must not be taken before the world around it has loaded
    }
    this.applied = !(this._open > 1);   // a request still in line keeps dev.state.applied waiting
    e.events.emit('state:applied', p);
    e.saves?._replace?.changed();   // a scenario is a door like a load: time, weather and position moved without a step, so its turn ends with state:replaced
  }

  /** What the last applyState or the URL could not do: applyState hands this back, but a URL has no caller, so a tool that built one reads it here @returns {{ key: string, value: any, reason: string }[]} */
  get refused() { return [...this._refused.values()]; }

  /** Apply a set of parameters (usable any time in a game; both phases run back to back). Resolves to { ok, refused } */
  apply(params) {
    const p = this._expand(params);
    this.applied = false; this._open = (this._open ?? 0) + 1;
    return this._turn(async turn => {
      this.applied = false; this._refused = new Map(); this._ended = false;   // this request's answer only: the one before it in line has ended
      await this._early(p, turn); await this._settle(); await this._late(p, turn);
      const { refused } = this;
      return { ok: !refused.length, refused };
    }).finally(() => { if (--this._open === 0) this.applied = true; });   // a scenario that threw is over too; only the last one in line ends the wait
  }
  /**
   * A whole scene request is one job of the state line (stateReplace.js), whole: a second applyState starts when the first ended, so the first cannot set time,
   * weather or position again over the second, and _refused is one request's. No async ops.allow spans it (a global write permit for its whole span,
   * which design 12.1 forbids): each write point allows its own synchronous lines (_place, _hooks, the doors) and the doors it
   * asks (saves.load, session.newGame / quit) get its turn by hand, so they run inside it (review l2 #5).
   * @param {(turn: object) => Promise<any>} fn
   */
  _turn(fn) {
    const q = this.engine.saves?._replace;
    if (q) return q.run(null, () => fn(q.job.turn));
    const result = (this._tail ?? Promise.resolve()).then(() => fn(null));
    this._tail = result.then(() => {}, () => {});   // one refusal must not poison the next request
    return result;
  }
  /** In start(), before modules are ready: read the URL parameters and apply save/pos/time/weather */
  early() {
    if (!this.fromUrl) return;
    const q = this.engine.host.params(), raw = {};
    for (const k of [...KEYS, ...[...this.engine._modules.values()].flatMap(m => m.stateKeys ?? [])]) if (q.has(k)) raw[k] = q.get(k);
    if (!Object.keys(raw).length) return;
    this.pending = this._expand(raw);
    if (!this.dev && this.pending.fresh != null) {   // after _expand: a named ?state= can carry fresh too
      delete this.pending.fresh;
      warnOnce('?fresh is ignored outside dev mode: a link must not delete saves in a shipped game. Game code can call engine.dev.state.apply({ fresh: true }).');
    }
    return this._turn(async turn => {
      this._refused = new Map(); this._ended = false;
      await this._early(this.pending, turn);
      this._urlAnswer = { refused: this._refused, ended: this._ended };
    });
  }
  /** In start(), after engine:ready: cutscene, wait, align time again, then emit state:applied */
  late() {
    if (!this.pending) { this.applied = true; return; }
    const p = this.pending;
    return this._turn(async turn => {
      this._refused = this._urlAnswer.refused; this._ended = this._urlAnswer.ended;
      await this._settle(); await this._late(p, turn);
    });
  }
}
