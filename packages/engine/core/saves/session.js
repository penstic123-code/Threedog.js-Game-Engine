// engine.session: one playthrough, from "new game" or "load" until the next one. Starting a playthrough leaves nothing of the previous one behind.
//   engine.session.newGame()             // the state right after start() (world, containers, vars, quests, clock, calendar, weather, random...), as if the page had just opened
//   await engine.session.load('slot1')    // continue, or retry from a checkpoint: the new-game state with the save on top (a part the save lacks gets its new-game state)
//   engine.session.quit()                // back to the title screen with a clean slate (the title's Start calls newGame)
//   engine.session.track(handle)          // a handle the engine did not make (it has remove()): removed at the next state replacement
// Versus engine.saves.load(slot): that applies a save onto the running playthrough (quick load); it ends the playthrough's scope the same way (below).
// Deleting a save is engine.saves.erase(slot); none of these touch stored saves.
//
// The scope: one set of handles that belong to the playthrough, emptied by every successful state replacement (newGame / load / quit and a quick saves.load / apply: all of them go through applySave,
// which takes the set before the parts load and removes it after they all did, so a failed load removes nothing). A handle joins it through adopt() when it was made in 'play' or 'setup' (_phase), or through track().
// A save restores what is saved; the scope holds what is not, so "saved and loaded" differs from "played on" by exactly what the scope ended. What a part's load() or an afterLoad makes after the set was taken belongs to the new playthrough and stays.
// What ending a playthrough clears: the scope, which holds handles passed to track() and what the engine's public doors adopt outside boot: clock function timers (time.after / every with a function; boot-time ones come back with their original delay; a module's, ctx.track, follow the module),
// control holds, hud.add elements, windows and ui.open parts (with their input context and focus), input.push contexts, cameras.add, looping sounds, particles.attach emitters, decals, stream sources with simulate, takeovers of engine-written values (owned.js scope), root objects of the game (things.js).
// The engine's own doors for its own holds (input.pushOwn, cameras.addOwn, audio.playSfxOwn, stream._addSource) adopt nothing: they end with their owner. Besides the scope,
// a running engine.time.skip (cancelled), background results not yet applied (commits: worker / job results requested in the old playthrough never land), and every
// save part (the state captured when start() finished is applied). Modules end their own part in their sessionEnd hook (a cutscene is dropped, the music and its stingers stop),
// and the camera starts over in its sessionStart hook (the same rig object, as installed, keeping the view the load left on it). Listeners and hooks the game registered at boot stay: they belong to the game, not the playthrough.
//
// The reset sequence, one declared order (a module joins with hooks on its definition, never with listeners whose order would be install order):
//   1. end      core first (control ends the old walks), then every module's sessionEnd(e), then the 'session:end' event
//   2. apply    the save parts load (saveApply.js); when the records part (world module) replaced its records it calls ctx.things.recordsLoaded, which runs
//               every module's worldLoad(e, info), then emits 'world:load' (outside a session too: a quick load, a level load; an atomic op's muted rollback runs neither)
//   3. rebuild  every module's afterLoad(e, turn) (saveApply.js; gameplay frozen until they settle)
//   4. start    core first (what is added now is setup, things.js), then every module's sessionStart(e, info), then the 'session:start' event
//   Within a step modules run in engine.dev.moduleOrder (stage, then before / after, then install order: modules.js), so an order that matters is declared there.
//   The events are notifications for the game, after the modules' step: no module relies on them for its reset. A quick load (saves.load / apply)
//   runs steps 2 and 3 only, then announces itself with 'save:loaded' and 'session:start' { kind: 'quick', slot } (no sessionStart hooks: modules reset in steps 2 and 3).
// engine.time.tick and every time view (core/time/time.js) start again from 0 or the save's value, and physics (rigid) rebuilds its world (velocities, sleep, solver caches), as on a fresh page.
// Events: 'session:end' (before the reset; flow returns to its start state), 'session:start' { kind: 'new' | 'load' | 'quick', slot? } (after; a new game or session.load runs the sessionStart hooks and flow goes to 'playing'; a quick load only announces).
// Around a state replacement, one list for every door (saves.apply, saves.load, session.newGame / load / quit):
//   a save put back    'save:loaded' with its slot ('(data)' for saves.apply): what is not saved ends, what is derived rebuilds. The playthrough runs from here: the title closes (_started). A quick load then fires 'session:start' { kind: 'quick' }, so one handler on it rebuilds what a replacement took down, for every door
//   a new state        session.* also end the old playthrough first ('session:end') and announce the new one ('session:start')
//   rolled back        'session:failed' { kind, slot? }, kind 'quick' from saves.load / apply: what an end or a load took down comes back on this event, whichever door it was
//   quit               no playthrough runs until a new one starts: session.playing is false even with no title part, so autosave cannot write the blank state over a save
// A replacement that fails (a save part's load() threw: saveApply rolled the data back) keeps the old playthrough: the scope, function timers
// and clocks stay as they were, background results still land, no 'session:start' or title follows, 'session:failed' { kind, slot? } fires instead (flow goes back to the state it left).
// What session:end already ended stays ended (the music stopped, a running cutscene was dropped).
import { codedError, coded } from '../base/errorHints.js';
import { removeEach, reportError } from '../base/errors.js';
import { DEV as IS_DEV, fmt } from '../base/validate.js';
import { applySave, partData } from './saveApply.js';
import { readSave, parseSave } from './saveVersions.js';
import { stringifySave } from './saveTyped.js';

const DEV = {
  early: 'engine.session.{fn}() was called before engine.start() finished: the new-game state is captured when loading completes. Call it from a button or after `await engine.start()`.',
  missed: "a 'session:start' listener was added after engine.start() returned, but the playthrough had already started inside start() (?play, or newGame / load during start): it waits for the next new game and did not run for this one. Add it before `await engine.start()`, or read the state after start (engine.session.playing, engine.events.recent('session:start')).",
  badHandle: 'engine.session.track(handle): handle must have remove(), like the result of engine.events.on / onFixed / time.after. Got {got}.'
};

/**
 * The fixed-step hook behind saves.autosave: every `every` fixed seconds of play it calls saves.save into 'auto' (keep 1) or the rotating auto-1.. slots;
 * outside play (session.playing false, or a gameplay error) it counts from zero again. It also saves once when the tab goes to the background (page:hidden). In a door trip or a cutscene (a state turn) it waits, and saves on the
 * first step after (stateReplace.js). saves.save is the one save path: it holds the turn and freezes gameplay while it takes the parts.
 * @param {any} saves
 * @param {number} every  fixed seconds
 * @param {number} keep  how many autosave slots rotate
 * @param {() => void} onRemove
 * @returns {{ keep: number, remove(): void }}
 * @internal
 */
export function autosaveHook(saves, every, keep, onRemove) {
  const e = saves.engine;
  let t = 0;
  const tick = e.onFixed(dt => {
    if (!e.session.playing || e.dev.error) { t = 0; return; }   // nothing of a playthrough to keep: start counting again once one runs
    if ((t += dt) < every || saves._replace.turns) return;
    t = 0; saves._ask(saves.autoSlot(), true);
  });
  // the tab went to the background: the browser may freeze or drop it without another word (a phone), so the progress since the last autosave is saved now.
  // Only for a hidden tab (page:hidden, also after a blur: an alt-tab on a visible one would push the older rotation slots out for nothing); saves.save takes the
  // parts in one go then, since a hidden page has no frames to spread them over
  const away = e.events.on('page:hidden', () => { if (e.session.playing && !e.dev.error && !saves._replace.turns) saves._ask(saves.autoSlot(), true); });
  return { keep, remove: () => { tick.remove(); away.remove(); onRemove(); } };
}

/** engine.session: new game / continue / back to title, each from a clean slate. */
export class Session {
  /** @internal */
  constructor(engine) {
    /** @internal */ this.engine = engine;
    /** @internal JSON of the state when start() finished */ this._base = null;
    /** @internal clock function timers at that moment, with their remaining delay */ this._timers = [];
    /** @internal the scope: handles of this playthrough, removed by every successful state replacement (reclaim) */ this._tracked = new Set();
    /** @internal how many state replacements are between "read" and "settled" (saveApply.js applyRead): quick loads included, which _busy is not */ this._swaps = 0;
    /** @internal parts _late captured from a module still installing */ this._lateParts = new Set();
    /** @internal true after a quit with no title to stand for it, until a save or new game starts a playthrough: nothing else would say no playthrough runs */ this._over = false;
    /** @internal true while newGame / load / quit replace the state. Shorter than the turn (stateReplace.js): session:start listeners run inside the turn and are in play */ this._busy = false;
    /** @internal Which playthrough this is: 1 after the page opens, one more with each newGame / load / quit that went through (a quick saves.load stays in the playthrough). Not saved. Ops carry it as ctx.session */
    this.id = 1;
  }

  /**
   * True while a playthrough runs: start() has finished, no newGame / load / quit is replacing the state, and neither the title screen nor a finished quit stands in its place.
   * Autosave and other "only during play" work check it.
   * @type {boolean}
   * @experimental
   */
  get playing() { return !!this._base && !this._busy && !this._over && !this.engine.ui.isOpen('title'); }

  /** @internal start() finished: the new-game state is captured and what changes now is not in it (not the scope's question: that is _phase) */
  get captured() { return !!this._base; }

  /** @internal _phase() is 'boot': for a module that must tell the game's set-up from play (the camera rig's home) */
  get booting() { return this._phase() === 'boot'; }

  /**
   * @internal The one answer to "is this start-up code or play": 'boot' (start() has not finished, a quit left no title, the title is up, or no fixed step has run yet: code written right after
   * `await engine.start()` is still start-up code with or without a title), 'setup' (a state replacement is running, or the sessionStart hooks and session:start listeners: rebuilt by code every playthrough),
   * 'play' (the rest). The first fixed step that really ran is engine._played (loop.js).
   * @returns {'boot' | 'setup' | 'play'}
   */
  _phase() {
    if (!this._base) return 'boot';
    if (this._busy || this._swaps || this.engine._things.setup) return 'setup';
    if (this._over || !this.engine._played || this.engine.ui.isOpen('title')) return 'boot';
    return 'play';
  }

  /**
   * @internal Put a handle of the engine's own making in the scope when it was made outside boot (_phase; always: whatever the phase). Returns whether it joined. Its remove() takes it out of the set again (a window the
   * player closed, a context popped), so the set does not grow with the handles that ended; what ends without remove() (a timer that fired) calls release
   */
  adopt(handle, always = false) {
    if (!always && this._phase() === 'boot') return false;
    const end = handle.remove;
    handle.remove = () => { this._tracked.delete(handle); end.call(handle); };
    this._tracked.add(handle);
    return true;
  }
  /** @internal newGame / load / quit are replacing the state; saves.load and saves.apply are not this */
  get replacing() { return this._busy; }

  /** @internal A state to play went in, by any door: it runs from here. The door decides, not each menu: a load from the settings over the title left the title up on a frozen game */
  _started() { this._over = false; this.engine.ui.close('title'); }

  /** @internal Called by start() once the world is ready: what newGame returns to */
  _capture() {
    const base = this.engine.saves.collect();
    // each part checks its own new-game data (world: no records placed by code). Core only hands the data over: it never reads a part's format
    if (IS_DEV) for (const [key, p] of this.engine.saves.providers) if (p.checkNewGame && Object.hasOwn(base.parts, key)) p.checkNewGame(base.parts[key]);
    this._base = stringifySave(base);
    this._timers = this.engine.time._snapshotFn();
    // a property the game wrote in boot is found now, while it is still boot: it is the game's set-up, not a takeover of the playthrough (owned.js scope)
    for (const o of this.engine._owned?.values() ?? []) o.check();
  }

  /** @internal Capture one late save part's current state into the parsed new-game baseline */
  _captureLatePart(base, key, p) {
    delete base.parts[key];
    delete base.versions[key];
    // its save() cannot run yet, or has nothing to save (like collectParts): newGame leaves this part as it is. Data a save cannot hold is said now: it would refuse every save too
    try {
      const d = partData(key, p);
      if (d != null) {
        base.parts[key] = d;
        base.versions[key] = p.version;
      }
    } catch (err) {
      if (err?.code === 'save-part-threw') reportError(this.engine, err, `new-game baseline of save part '${key}'`);
    }
  }

  /**
   * @internal A save part registered after start() (engine.use later): its state now is its new-game state, so newGame resets it too. Data of that key stays while this part can
   * read it, by the same check a load makes; left from a part it replaced at another version, it would refuse every new game for good.
   */
  _late(key) {
    if (!this._base) return;
    const base = parseSave(this._base), p = this.engine.saves.providers.get(key);
    if (Object.hasOwn(base.parts, key) && 'list' in readSave(base, new Map([[key, p]]), '(new game)')) return;
    this._lateParts.add(key);
    this._captureLatePart(base, key, p);
    this._base = stringifySave(base);
  }

  /** @internal A module used after start() finished init: what its parts took from install was half built, and boot parts are captured after init too */
  _lateInit(keys) {
    if (!this._base) return;
    const base = parseSave(this._base);
    let changed = false;
    for (const key of keys) {
      if (!this._lateParts.delete(key)) continue;
      const p = this.engine.saves.providers.get(key);
      if (!p) continue;
      this._captureLatePart(base, key, p);
      changed = true;
    }
    if (changed) this._base = stringifySave(base);
  }

  /** @internal A function timer made in boot after capture, or one a module tracked while it installed after start(): install() will not run again to set it up, so it comes back at every new playthrough like a boot-time one */
  _keepTimer(t) { if (this._base && !t.event && !this._timers.some(x => x.t === t)) this._timers.push({ t, rem: t.due - this.engine.time.now(t.ch) }); }

  /** @internal The module of this timer left: it stays gone */
  _dropTimer(t) { this._timers = this._timers.filter(x => x.t !== t); }

  /**
   * Keep a handle only for this playthrough: every successful state replacement (newGame / load / quit, and a quick saves.load / apply) calls handle.remove(). For handles the engine made (windows, timers, holds) there is nothing to call: the engine adopts them. Returns the handle.
   * @template {{ remove(): void }} H
   * @param {H} handle
   * @returns {H}
   * @example
   * // a quest's helper listener lives only as long as this playthrough
   * engine.session.track(engine.events.on('npc:talk', ({ id }) => { if (id === 'baker') engine.vars.set('metBaker'); }));
   */
  track(handle) {
    if (typeof handle?.remove !== 'function') throw codedError('module-handle', fmt(DEV.badHandle, { got: String(handle) }));
    this.adopt(handle, true);   // adopt: remove() also takes it out of the set, so a short-lived handle (events.once) does not pile up until the next state replacement
    return handle;
  }

  /** @internal A handle that outlives the playthrough after all (a module's hold), or that ended by itself. Returns the handle */
  release(handle) { this._tracked.delete(handle); return handle; }

  /** @internal The scope as it stands: what a state replacement removes once it succeeded (anything adopted while the parts load is the new playthrough's) */
  _scopeNow() { return [...this._tracked]; }

  /** @internal A state replacement succeeded: remove what the old playthrough held. One remove() that throws is reported and the rest still go: stopping would leave the new data in with the rest of the old playthrough on it */
  _reclaim(old) {
    removeEach(this.engine, old, 'remove() of a handle the playthrough held', h => this._tracked.delete(h));
  }

  /**
   * Start a new playthrough from the state the game had right after start(). Returns Promise<boolean> (false only if a save part failed to load: the
   * old playthrough then goes on, with its data, listeners and timers, and 'session:failed' fires instead of 'session:start').
   * @param {{ turn?: object }} [o]  turn: the running request's own. From a module's applyState (a request that is not replacing state) the call runs inside it. Inside a running load (a save part's load(), an afterLoad) a whole new replacement starts after that load ends, so two never interleave: do not await it there, it would wait for itself (dev names it, save-nested). level.load / content.load with the turn do run inside the load
   * @returns {Promise<boolean>}
   * @example
   * // a "Restart" button in a game-over screen
   * restartBtn.onclick = () => engine.session.newGame();
   */
  newGame({ turn } = {}) { return this._turn('new', () => this._begin('newGame', () => this._applyBase(), { kind: 'new' }), turn); }

  /**
   * Continue from a save (or retry from a checkpoint) with nothing of the current playthrough left over: the new-game state with the save on top,
   * so a part the save does not have (a module added in a later version of the game) starts from its new-game state.
   * A save that cannot be read (missing, corrupt, from a newer build) is refused before anything changes: returns false, the current game and the save stay as they were.
   * @param {string} [slot]
   * @param {{ turn?: object }} [o]  turn: the running request's own. From a module's applyState (a request that is not replacing state) the call runs inside it. Inside a running load (a save part's load(), an afterLoad) a whole new replacement starts after that load ends, so two never interleave: do not await it there, it would wait for itself (dev names it, save-nested). level.load / content.load with the turn do run inside the load
   * @returns {Promise<boolean>}
   * @example
   * engine.events.on('player:dead', () => engine.session.load('checkpoint'));   // retry; the checkpoint was saved with engine.saves.save('checkpoint')
   */
  load(slot, { turn } = {}) {
    const S = this.engine.saves;
    return this._turn(`load ${slot}`, async () => {
      // the record is read once and handed to the load: a big save is read and parsed once, and the load applies the very record this check passed
      const rec = await S._record(slot), r = readSave(rec?.json ?? null, S.providers, slot);
      if ('reason' in r) return r.reason === 'missing' ? false : S._load(slot, undefined, true, { rec });   // load shows the message and changes nothing
      return this._begin('load', () => S._load(slot, this._baseData(), false, { rec, parsed: r.data }), { kind: 'load', slot });
    }, turn);
  }

  /**
   * End the playthrough and show the title screen (the title part when the game turned it on; flow returns to its start state).
   * The state behind the title is the new-game state, so nothing from the old playthrough runs while the title is up.
   * @param {{ turn?: object }} [o]  turn: the running request's own. From a module's applyState (a request that is not replacing state) the call runs inside it. Inside a running load (a save part's load(), an afterLoad) a whole new replacement starts after that load ends, so two never interleave: do not await it there, it would wait for itself (dev names it, save-nested). level.load / content.load with the turn do run inside the load
   * @returns {Promise<boolean>}
   * @example settingsBackToTitle.onclick = () => engine.session.quit();
   */
  quit({ turn } = {}) {
    return this._turn('quit', async () => {
      const ok = await this._reset('quit', () => this._applyBase());
      if (ok) this.engine.cameras._sessionStart();   // behind the title stands the new-game state, its cameras too (the rigs the load prepared)
      if (ok) this._over = !this.engine.ui.open('title');   // ui.open answers false with no title part   // session-scope: after quit the phase is boot: the title stays, nothing adopted
      else this.engine.events.emit('session:failed', { kind: 'quit' });   // rolled back: the old playthrough goes on, so no title over it
      return ok;
    }, turn);
  }

  /**
   * @internal A session replacement takes its turn with every other one (stateReplace.js). The same request joins the last in line (a double-clicked
   * Restart); another one waits: joined, a load asked during ?play's new game answered true and never loaded.
   * turn: the running request's own, when it asks (applyState): then it runs inside that request, as level.load({ turn }) does.
   */
  _turn(what, run, turn) { return this.engine.saves._replace.run(what, run, { turn }); }

  /** @internal the new-game state as save data (_reset already refused a call before start() finished) */
  _baseData() { return parseSave(this._base); }

  /** @internal apply the new-game state, in the turn already taken */
  _applyBase() { return applySave(this.engine.saves, this._baseData(), '(new game)'); }

  /** @internal end the playthrough, apply, then announce the new one */
  async _begin(fn, apply, info) {
    const ok = await this._reset(fn, apply);
    if (ok) {
      this._started();
      if (info.kind === 'load') this.engine.events.emit('save:loaded', info.slot);
      this.engine._things.setupTurn();   // step 4, core first: what the hooks and listeners below add is setup, rebuilt by code every playthrough
      this.engine.cameras._sessionStart();   // a camera made from a factory switches to the fresh rig the load prepared (saveApply.js), the handle stays
      this.engine._resetStep('sessionStart', info);
    }
    this.engine.events.emit(ok ? 'session:start' : 'session:failed', info);
    // ?play starts the first run inside engine.start(), so a session:start listener attached after `await engine.start()` misses it silently; hint once.
    // Mark only when fired during start(), and hint only once start() returned (phase 'running') with no tick yet; later listeners are waiting for the next run.
    if (ok && this.engine.phase !== 'running') this.engine.events._firedNow('session:start', () => this.engine.phase === 'running', coded('session-start-missed', DEV.missed));
    return ok;
  }

  /** @internal */
  async _reset(fn, apply) {
    const e = this.engine;
    if (!this._base) throw codedError('session-early', fmt(DEV.early, { fn }));
    const prevBusy = this._busy, q = e.saves._replace;
    this._busy = true;
    // the old playthrough stands still from here: until the state is replaced it would run fixed steps over a game that already ended (the apply drops this hold when it ends)
    q.hold();
    try {
      e.events._call('session:end', () => e.control.endTasks(null, 'replaced'), []);   // step 1, core first: no walk runs on into the swap (a throwing task callback is reported, as from the listener it was)
      e._resetStep('sessionEnd');   // modules end their part: a cutscene dropped, the music stopped
      e.events.emit('session:end');   // then the game hears it (a running engine.time.skip listens here and is cancelled)
      await new Promise(r => setTimeout(r, 0));   // main-loop: one macrotask, so what session:end started (a dropped cutscene handing back what it held) settles first
      if (e.phase === 'disposed') return false;   // disposed in that macrotask: there is no state left to replace
      // background results die inside apply (saveApply), which gives them back when it fails, before its rollback: a second epoch held here made what the rollback asked for look old
      // tick, real and ambient start from 0 like a fresh page, in one call (core/time/time.js; channels and the calendar come with the save part):
      // a swimmer's bob, a pickup's spin and a 'real'-clock mod read them, so a new game after 10 minutes of play diverged from the same new game on
      // a fresh page. Before apply: the stacks part re-times its 'real' mods from the clock as it is now.
      const undo = e.time._restart();
      let ok = false;
      // a refused or rolled-back load leaves the game as it was, so its clocks go back too (else 'real' mods and shader time restart mid-play)
      try { ok = await apply(); } finally { if (!ok) undo(); }
      if (!ok) return false;   // rolled back: the scope and the timers stay, so the old playthrough goes on as it was
      // the scope was emptied inside apply (saveApply.js applyRead), the same for a quick load
      this.id++;
      e.time._restoreFn(this._timers);   // event timers came back with the save; function timers are the boot-time ones, each with its original delay, and those apply set up
      e._commits.rebase();   // requests that outlived the load (a nextFixed, terrain colliders) were due on the old tick count, minutes away now that tick restarted
      return true;
    } finally { this._busy = prevBusy; if (!q.replacing) q.end(); }
  }

  /** @internal for describe */
  describe() { return { tracked: this._tracked.size, playing: this.playing }; }
}
