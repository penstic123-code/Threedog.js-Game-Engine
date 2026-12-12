// SaveWriter: taking a save. Collects the parts (live: one part per frame, gameplay frozen meanwhile; stepped: at once), then hands the result to the slot index
// and the write queue (SaveSlots). Saves extends it with the public API.
import { fmt } from '../base/validate.js';
import { codedError } from '../base/errorHints.js';
import { collectParts, partSteps } from './saveApply.js';
import { SaveSlots } from './saveSlots.js';
import { StateReplace } from './stateReplace.js';

// Developer messages (console text for developers, never shown in the game UI)
const DEV_STRINGS = {
  saveThrew: "save() of save part '{k}' threw ({msg}); slot '{slot}' was not written and keeps its previous save",
};

/** The owner name of the freeze a save holds while it takes the parts: namespaced, so a game's own freeze('saving') is never let go by the engine (nor the engine's by the game) */
const FREEZE_OWNER = 'saves:saving';
/** How often a live save starts its walk again because an op ran between two parts, before it takes the rest in one step */
const RETAKES = 3;

/** The save-taking half of engine.saves; Saves extends it */
export class SaveWriter extends SaveSlots {
  constructor(engine, opts) {
    super(engine, opts);
    /** @internal the one rule every state replacement goes through (saving waits its turn here; Saves load / apply run through it too) */ this._replace = new StateReplace(engine);
    /** @internal The live save taking its parts now, { finish, abandon }, or null (_takeLive) @type {any} */ this._live = null;
    /** @internal ms the dearest recent step of a save took (one part, _steps); the budget metric autosaveMs reads it */ this._stepMs = 0;
    /** @internal saves asked for whose write is not queued yet (a live save takes its parts over several frames first): flush() waits for them too. Value: the ask (_ask) */ this._asked = new Map();
  }
  /**
   * @internal The one entry of every save. auto: the autosave rotation's own request: a gameplay error that surfaced while its parts were being taken (a UI op threw between two
   * of them) leaves half a state, which must not be written over the last good autosave
   */
  _ask(slot, auto) {
    const e = this.engine;
    // frozen from the moment the turn is this save's until the parts are taken, on both paths: the read first waits (an async data step in flight, GPU columns to read
    // back) and a fixed step run meanwhile would move the state again (and mark a synced column as on the GPU again, so the data part could not be taken). Not
    // earlier: a replacement ahead in line may wait for a fixed step itself (read's onTurn)
    let held = null;
    // turn: the turn has come to this save (flush leaves out one still in line behind a replacement); slot: autoSlot() skips it until the save is in memory;
    // id: the playthrough this save was asked in (an autosave whose turn comes after a newGame / load must not write the new game's opening over the rotation);
    // erased: the slot was deleted after this save was asked and before its parts were taken (_erase)
    const ask = { turn: false, slot, auto, id: e.session.id, erased: false };
    const freeze = { take: () => { ask.turn = true; held ??= e.time.freeze(FREEZE_OWNER); }, remove: () => held?.remove() };
    let write = Promise.resolve(false);
    // whole: the turn is held while the parts are taken, so a load, newGame or door trip asked meanwhile waits in line and never meets half of them;
    // the disk write is queued inside the turn and awaited outside it, so the next load does not wait for the disk.
    // Which way the parts are taken is decided when the turn comes, not when the save was asked: the page may have been hidden or halted while it waited in line
    const p = this._replace.read(async () => { [write] = await (this._stepped() ? this._takeStepped(ask, freeze) : this._takeLive(ask, freeze)); }, { whole: true, onTurn: freeze.take }).then(() => write);
    this._asked.set(p, ask);
    p.catch(() => {}).finally(() => { freeze.remove(); this._asked.delete(p); });   // a read that was refused before it ran
    // one event for both ends: a "saving" mark (most needed for the autosave, which the game does not await) hides when done settles, success or not
    e.events.emit('save:begin', { slot, done: p.then(ok => ok, () => false) });
    return p;
  }
  /**
   * @internal Stepped, halted or in a hidden tab (dev.step, tests, a headless page; a hidden tab runs no frames for the jobs to use): the parts are taken at once in the
   * turn, reproducible, and nothing runs between them
   */
  _stepped() { const e = this.engine; return !e._looping || e.dev.halted || e.jobs.stepping || !e.page.visible; }
  /**
   * @internal The stepped way of taking a save, boxed like _takeLive's result. Asked inside a fixed step (the autosave hook), it waits for the step's end: the live path
   * saves the state at the END of that tick (the rest of the step still runs), and the same tick must not save different things stepped and live. A dispose in that
   * step: the engine's signal settles it (an async data step's end is skipped then, loop.js), and the save is not written
   */
  async _takeStepped(ask, freeze) {
    const e = this.engine;
    // The parts are taken, and the freeze let go, synchronously at the end of the fixed step: only the written-or-not result crosses an await. Letting the freeze go
    // after the await would leave the rest of a dev.step batch (a sync loop no microtask can interrupt) frozen
    const take = () => { freeze.remove(); return this._unwanted(ask) ? Promise.resolve(false) : this._save(ask.slot); };
    if (!e._inFixed) return [take()];
    // A dispose in that step: the engine's signal settles it (an async data step's end is skipped then, loop.js), and the save is not written
    // boxed: a bare Promise would be awaited inside the turn (the disk write is awaited outside it)
    return await new Promise(res => {
      const gone = () => { freeze.remove(); res([Promise.resolve(false)]); };
      e.signal.addEventListener('abort', gone, { once: true });
      e._afterFixed.push(() => { e.signal.removeEventListener('abort', gone); res(e.signal.aborted ? (freeze.remove(), [Promise.resolve(false)]) : [take()]); });
    });
  }
  /**
   * @internal A save whose parts are taken is not written when the player deleted its slot after asking for it (the delete wins: the slot stays gone), or, for an autosave,
   * when its turn came to a game that is no longer in play (a quit or newGame ahead of it in line left no playthrough: a blank state would replace the last good
   * autosave), that met a gameplay error (a UI op threw between two parts: half a state), or that was asked in another playthrough than the one now running
   * (a newGame or load went through meanwhile)
   */
  _unwanted({ erased, auto, id }) { const e = this.engine; return erased || (auto && (!e.session.playing || !!e.dev.error || e.session.id !== id)); }
  /** @internal Deleting a slot also drops the saves of it asked earlier whose parts are not taken yet: queued after the delete, they would bring the slot back */
  _erase(slot) {
    for (const ask of this._asked.values()) if (ask.slot === slot) ask.erased = true;
    return super._erase(slot);
  }
  /** @internal Frames stopped (halt) or the engine ends (dispose) under a live save: take the rest of its parts now, or give the save up (nothing written) */
  _endLive(abandon) { const l = this._live; if (!l) return; if (abandon) l.abandon(); else l.finish(); }
  /** @internal save at once, in a moment no replacement is under way */
  _save(slot) {
    let r;
    try { r = collectParts(this, { json: true }); } catch (err) { this._fail(err, slot); return Promise.resolve(false); }
    return this._commit(slot, r);
  }
  /**
   * @internal A live save: gameplay is frozen (FREEZE_OWNER: no fixed steps, so no timer, op tick or simulation moves the state between two parts) and engine.jobs
   * takes one part per step at the loading share of each frame: a big world costs a short gameplay pause, not one long frame. The tick saved is the tick save()
   * was asked on, so the content does not depend on machine speed; only how many frames the pause lasts does.
   * freeze: the hold save() took when the turn became this save's (read's onTurn); it is let go when the parts are taken.
   * Resolves to [the write's Promise] (boxed: a bare Promise would be awaited inside the turn).
   */
  async _takeLive(ask, freeze) {
    const e = this.engine, { slot } = ask;
    let r = null;
    if (this._unwanted(ask)) { freeze.remove(); return [Promise.resolve(false)]; }
    const stats = {};   // the jobs engine measures each step; the metric keeps the dearest of the recent saves
    const it = this._steps(), live = this._live = {};
    // the parts are normally taken by jobs, a step per frame. When frames stop (the loop halts, the engine is disposed) the jobs queue stops with them and the turn would
    // never be given back, so _endLive settles this wait by hand: it takes the rest at once, or (disposed) gives up
    const stopped = new Promise((res, rej) => {
      live.finish = () => { try { let s; do s = it.next(); while (!s.done); live.value = s.value; res(s.value); } catch (err) { rej(err); } };
      live.abandon = () => res(null);
    });
    function* work() { for (;;) { if ('value' in live) return live.value; const s = it.next(); if (s.done) return s.value; yield; } }
    e.jobs._wide++;
    try { r = await Promise.race([e.jobs.add(work(), { priority: 1e9, stats }), stopped]); }
    catch (err) { this._fail(err, slot); }
    finally { this._live = null; e.jobs._wide--; freeze.remove(); this._stepMs = Math.max(this._stepMs * 0.9, stats.maxStepMs ?? 0); }   // decays, so one slow save does not stay on the metric for ever
    if (r && this._unwanted(ask)) r = null;
    return [r ? this._commit(slot, r) : Promise.resolve(false)];
  }
  /**
   * @internal The parts as a jobs generator, one per step. Frozen gameplay leaves only frame code (a UI button's op) able to change the state between two
   * steps: a write that went through an op or ops.allow() meanwhile (ops.revision moved: a transport's join, a teleport landing, an async answer) starts the walk again, so the save never holds a state from before it in one part and after it in another.
   * After RETAKES restarts the walk is taken once more in one go and no longer compared with ops.revision (a part's own save() may run an op, which would
   * start it again for ever): a menu firing ops every frame cannot keep the save from finishing, and a save() that runs an op cannot hang it.
   */
  *_steps() {
    const ops = this.engine.ops;
    for (let retakes = 0; ; retakes++) {
      const last = retakes >= RETAKES, rev = ops.revision, it = partSteps(this, { json: true });
      let r;
      do {
        r = it.next();
        if (r.done || (!last && ops.revision !== rev)) break;
        if (!last) yield;
      } while (true);
      if (r.done && (last || ops.revision === rev)) return r.value;
    }
  }
  /** @internal A collected save (collectParts / partSteps with json) goes to memory and the write queue; false when a part failed */
  _commit(slot, r) {
    if (r.failed.length) {
      const [k, err] = r.failed[0];
      this._fail(Object.assign(codedError('save-part-threw', fmt(DEV_STRINGS.saveThrew, { k, slot, msg: err?.message ?? String(err) })), { cause: err }), slot, true);
      return Promise.resolve(false);
    }
    return this._put(slot, r.json, r.data.savedAt, r.summary).then(ok => { if (ok) this.engine.events.emit('save:written', slot); return ok; });
  }
}
