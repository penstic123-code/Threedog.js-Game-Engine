// Saves: each module registers "how to save and load", and saving collects them all. Supports multiple slots, autosave, and export / import (text, file).
//
// engine.saves.define('garden', { version: 2, migrate: { 1: d => ({ ...d, beds: [] }) }, save, load });   // shape changed: raise version, add the step
// if (await engine.saves.save('slot1')) toast(engine, 'Saved');   await engine.saves.load('slot1');   // both return Promise<boolean>
// Text export / import and .json files (with attachments): saveFiles.js. Applying a save (checks, rollback): saveApply.js. Format: recipe 04 "Save format".
// Failure paths never lose data: a part whose save() throws, or a failed write, keeps the previous save (false + toast); a corrupt / newer / unmigratable
// save is refused before anything changes; a part whose load() throws rolls the game back to before the load.
// Where saves live (IndexedDB or a given store, the write queue, several tabs of one game): saveSlots.js. Taking a save: saveWriter.js.
/** @import { SavePart } from '../../types/core' */
import { checkTypeRule } from '../engine/moduleTypes.js';
import { DEV, fmt } from '../base/validate.js';
import { reportError } from '../base/errors.js';
import { codedError } from '../base/errorHints.js';
import { checkProvider, readSave, summaryParts, parseSave, syncPartData } from './saveVersions.js';
import { stringifySave } from './saveTyped.js';
import { exportSaveFile, importSaveFile, importText, SAVE_STRINGS } from './saveFiles.js';
import { applyAnnounced, loadSlot, adoptPart, collectParts, partData } from './saveApply.js';
import { autosaveHook } from './session.js';
import { blobKey } from './saveSlots.js';
import { SaveWriter } from './saveWriter.js';



// Plain game data uses the same provider, versions, late adoption and rollback as a custom codec.
// Only the root is stable. Refuse lossy snapshots (accessors, aliases, sparse arrays, typed markers)
// instead of silently changing the game's state on the next load.
function stateProvider(key, { state, ...options }) {
  const fail = (path, code = 'module-params') => {
    throw codedError(code, `saves.define('${key}'): expected a mutable plain record of JSON data at ${path}. Use save and load for custom shapes`);
  };
  if ('save' in options || 'load' in options) fail('state (combined with save or load)');
  const snapshot = (root, code) => {
    const seen = new Set();
    const copy = (v, path) => {
      if (v === null || typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v)) return v;
      if (!v || typeof v !== 'object' || seen.has(v)) fail(path, code);
      seen.add(v);
      const array = Array.isArray(v), proto = Object.getPrototypeOf(v);
      if (!array && proto !== Object.prototype && proto !== null) fail(path, code);
      const out = array ? [] : {};
      for (const k of Reflect.ownKeys(v)) {
        if (array && k === 'length') continue;
        const d = Object.getOwnPropertyDescriptor(v, k);
        if (typeof k !== 'string' || k === '__proto__' || !d.enumerable || !('value' in d)
          || (array && k !== String(out.length)) || (v === state && (!d.writable || !d.configurable))) fail(path + '.' + String(k), code);
        out[k] = copy(d.value, path + '.' + k);
      }
      if (array ? out.length !== v.length : typeof out.$typed === 'string' && typeof out.b64 === 'string') fail(path, code);
      return out;
    };
    if (!root || typeof root !== 'object' || Array.isArray(root) || (root === state && !Object.isExtensible(root))) fail('state', code);
    return copy(root, 'state');
  };
  snapshot(state, 'module-params');
  // A restart must be able to load its own baseline. Keep a factory lazy until the session needs it.
  if (Object.hasOwn(options, 'initial')) {
    const initial = options.initial;
    options.initial = () => snapshot(syncPartData(key, typeof initial === 'function' ? initial() : initial, 'initial'), 'save-initial-required');
  }
  return { ...options, state, save: () => snapshot(state, 'save-part-threw'), load(data) {
    const next = snapshot(data, 'save-bad-record');
    for (const k of Object.keys(state)) delete state[k];
    Object.defineProperties(state, Object.getOwnPropertyDescriptors(next));
  } };
}

// Developer messages (console text for developers, never shown in the game UI)
const DEV_STRINGS = {
  keyTaken: "saves.define('{key}'): the key already has an owner, whose part would stop being saved",
  busy: 'saves.collect() requires a committed step and settled state. Wait for the step or load to finish, or use saves.save to queue a write',
  autosave: 'saves.autosave(minutes, { keep }): minutes must be a positive number of minutes of play and keep a whole number of saves to rotate, 1 or more; got {got}',
  needSlot: "saves.{fn}(slot): the slot name is required (a non-empty string), got {got}. The autosave's slot is saves.autoSlot(); list() names the slots there are",
};

/** Save data as a save file would hold it: no reference into the part's live state stays behind */
const copyData = d => parseSave(stringifySave(d));
/** A save, load, check or export names its slot: a default would be one more answer to "which slot is the autosave" (autoSlot() is the only one) */
const needSlot = (slot, fn) => { if (typeof slot !== 'string' || !slot) throw codedError('module-params', fmt(DEV_STRINGS.needSlot, { fn, got: JSON.stringify(slot) })); return slot; };

/** engine.saves handles saving. Each module registers "how to save and load"; supports multiple slots, autosave and export / import. */
export class Saves extends SaveWriter {
  /**
   * @internal
   * store: the storage backend, SaveStore's methods (open, slots, getSlot, putSlot, deleteSlot, blobs, putBlob(s), putBlobIf, deleteBlob(If), close).
   * Omitted: the host's (the browser's: SaveStore, IndexedDB per game, shared by the game's tabs).
   */
  constructor(engine, { prefix = 'game-', store = null, files = true } = {}) {
    super(engine, { prefix, store, files });
    /** @internal */ this._auto = null;
    /** @internal Parts of the last loaded save that no registered module owns (a module not installed in this build): written back unchanged on every save */
    this._foreign = { parts: {}, versions: {} };
    engine.i18n?.set(SAVE_STRINGS);
    /** Has the save index been read into memory? (start() waits for it; game code rarely needs to care) @internal */
    this.ready = !files;
    /** Resolves once the save index is in memory; await it only to list / load before start() @type {Promise<void>} */
    this.whenReady = files ? this._indexed.then(() => { this.ready = true; }) : Promise.resolve();
  }
  /**
   * Define "how to save and load"; key is this part's name in the save. Parts with first: true load first (the level); first may be a number, lower loads earlier, true counts as 0 (zones that need the level: 1); a load returning a Promise makes later
   * parts wait.
   * version (default 1): raise it by 1 whenever what save() returns changes shape, and add migrate[oldVersion] = data => newData; load sees only the current
   * shape.
   * A save whose part is newer than this build's version is refused as a whole (load returns false, the save is kept).
   * load(data, turn): turn is this replacement's identity. Pass it on, level.load(x, { turn }) or content.load(x, { turn }): those wait for a running load to end, except with its turn.
   * Register before start() to capture the opening value. With restart enabled, a new part added later needs initial data (a value or synchronous factory).
   * A late part also receives any saved data for its key, immediately when idle or after the active replacement.
   * atomic: true joins this part to atomic ops: it is copied before an atomic op runs and put back if the op fails (plain data only; afterLoad does not run on rollback; load synchronous: an async function is refused here).
   * checkNewGame(data): dev only, called once start() finished with this part's data in the new-game state, to warn about what should not be there yet
   * (world: records placed by code instead of content). The part knows its own format; core only hands the data over.
   * scope: 'world' (default) = the shared game state, which net() sends to the other machines; 'local' = this machine's own (camera, sound, a player's body): saved and loaded as ever, never sent over net().
   * Returns a handle: remove() takes the part out and keeps its data as unattached data (it rides in later saves and goes back to a part registered under
   * the key later), without holding on to the part's closures. remove({ keep: false }) gives back only what the part took over at register: for a part that never ran.
   * @param {string} key
   * @param {SavePart} provider Use { state } for a mutable JSON record. Loads replace its fields, keeping the root object.
   * @returns {{ remove(o?: { keep?: boolean }): void }}
   * @example
   * const state = { score: 0, items: [] };
   * engine.saves.define('round', { state });
   * engine.saves.define('garden', { save: () => garden.toJSON(), load: d => garden.fromJSON(d) });
   * // later the format gains beds: version 2, and a step that upgrades version-1 data
   * engine.saves.define('garden', { version: 2, migrate: { 1: d => ({ ...d, beds: [] }) }, save: () => garden.toJSON(), load: d => garden.fromJSON(d) });
   */
  define(key, provider) {
    if (typeof key !== 'string') throw codedError('module-params', 'saves.define(key, provider) requires a string key.');
    checkTypeRule(this.engine, 'saves.define', `defined save part '${key}'`);
    // told, not taken: the first owner would stop being saved with nothing said. A module that goes gives the key back first (ctx.saves.define), so a swap never lands here
    if (this.providers.has(key)) throw codedError('save-key-taken', fmt(DEV_STRINGS.keyTaken, { key }));
    if (provider && Object.hasOwn(provider, 'state')) provider = stateProvider(key, provider);
    checkProvider(key, provider);
    const { save, load, first = false, version = 1, migrate = {}, atomic = false, checkNewGame = null, summary = false, scope = 'world' } = provider;
    const f = this._foreign, held = Object.hasOwn(f.parts, key) ? { data: copyData(f.parts[key]), version: f.versions[key] ?? 1 } : null;
    const heldGen = this._replace?.generation ?? 0;
    const part = { save, load, first, version, migrate, atomic: atomic === true, checkNewGame, summary: summary === true, scope };
    this.providers.set(key, part);   // a part marked now: slots stored without its summary get it from their text
    try { this.engine.session._late(key, provider); }   // late registration must never capture a player's current progress as the opening state
    catch (err) { this.providers.delete(key); throw err; }   // define() hands back no handle on a throw, so the key must not stay taken
    if (part.summary && this.files) this._rebuildSummaries();
    if (held) adoptPart(this, key, part);
    return { remove: ({ keep = true } = {}) => {
      if (this.providers.get(key) !== part) return;   // a stale handle: the key belongs to someone newer
      this.providers.delete(key);
      // Do not re-inject stale foreign data captured in an earlier playthrough / load generation.
      let left = (this._replace?.generation ?? 0) === heldGen ? held : null;   // removed while its late data loads (adoptPart): that data goes back unattached, not the half-loaded state
      if (keep && (this.files || this.engine.session.restart) && !part.adopting && !Object.hasOwn(this._foreign.parts, key)) try { const d = partData(key, part); left = d == null ? null : { data: copyData(d), version }; }
      catch (err) { reportError(this.engine, err, `save() of part '${key}' while it was removed`, { soft: true }); }
      if (left) { this._foreign.parts[key] = left.data; this._foreign.versions[key] = left.version; }
    } };
  }
  /**
   * The save versions this build reads, per part: { world: 1, clock: 1, ... }. A save whose part is newer is refused; an older one is migrated.
   * @returns {Record<string, number>}
   */
  _requireFiles() {
    if (!this.files) throw codedError('save-files-disabled', 'File storage was not selected.');
  }

  get versions() { return Object.fromEntries([...this.providers].map(([k, p]) => [k, p.version])); }

  /**
   * Store a binary attachment outside the world save (a photo, a replay). It rides in the queue of save writes, so flush() waits for it, and exportFile() carries it.
   * Pass a function to make the bytes when the write runs: flush() then waits for that too. Without IndexedDB it is not kept: it rejects with save-write.
   * Rejects with save-stale, changing nothing, when another tab wrote this id since this tab last saw it; attachments(group) is how a tab looks.
   * @example await engine.saves.writeAttachment('replay', 'run-1', blob, { score: 12 });
   * @param {string} group what the attachment is for
   * @param {string} id unique inside the group; the same id replaces
   * @param {Blob | (() => Promise<Blob>)} blob
   * @param {any} [meta] plain data kept with it
   * @returns {Promise<void>}
   * @experimental
   */
  writeAttachment(group, id, blob, meta) {
    this._requireFiles();
    return this._replace.submit(() => this._enqueue(async () => {
      const key = blobKey(group, id), rev = this._newRev();
      await this.store.putBlobIf({ group, id, blob: typeof blob === 'function' ? await blob() : blob, meta: meta ?? null, at: Date.now(), rev }, this._blobRevs.get(key) ?? null).catch(e => this._blobStale(e, group, id));   // wall-clock: when the attachment was stored, used for ordering
      this._blobRevs.set(key, rev);
    }));
  }
  /** Delete an attachment; no such id is fine. Rejects with save-stale as writeAttachment does @param {string} group @param {string} id @returns {Promise<void>} @experimental */
  eraseAttachment(group, id) {
    this._requireFiles();
    return this._replace.submit(() => this._enqueue(async () => {
      const key = blobKey(group, id);
      await this.store.deleteBlobIf(group, id, this._blobRevs.get(key) ?? null).catch(e => this._blobStale(e, group, id));
      this._blobRevs.delete(key);
    }));
  }
  /**
   * The attachments of a group, once storage is ready. Empty without IndexedDB.
   * @param {string} group
   * @returns {Promise<{ group: string, id: string, at: number, blob: Blob, meta: any }[]>}
   * @experimental
   */
  async attachments(group) { this._requireFiles(); await this.whenReady; return this._sawBlobs(await this.store.blobs(group)); }
  /**
   * A localStorage key for what belongs to this game but is not a save (settings, a last-used tab): it shares the game's name, so two games on one site stay apart, and stays out of list().
   * @example localStorage.setItem(engine.saves.storageKey('lastTab'), 'map');
   * @param {string} name
   * @returns {string}
   */
  storageKey(name) { return this._prefix.replace(/save-$/, '') + name; }
  /**
   * Wait for every save asked for so far, and every queued disk write, to finish (for tests and before the page closes); a save still taking its parts counts.
   * While a load or newGame replaces the state, a save still waiting for its turn is left out: it runs after that replacement, so a flush awaited inside the
   * load (a part's async load, afterLoad) would wait for itself
   * @returns {Promise<void>}
   */
  async flush() {
    if (!this.files) return;
    const mid = this.replacing;
    await Promise.allSettled([...this._asked].filter(([, s]) => !mid || s.turn).map(([p]) => p));
    await this._queue;
  }

  /** @internal Collect every part: { data, failed: [[key, error]], json? }. Parts of the loaded save that no module owns are carried along. */
  _collect(opts) { return collectParts(this, opts); }
  /**
   * Collect the data of every part (does not write to the browser): { format, savedAt, versions, parts }.
   * A part whose save() throws is left out and reported (engine.dev.error in dev); save() instead refuses to write such a save.
   * Throws while a load is under way: what it would return is half of each state. saves.save waits instead.
   * @returns {{ format: number, savedAt: number, versions: Record<string, number>, parts: Record<string, any> }}
   */
  collect() {
    if (this.engine._runtime.failure) throw this.engine._runtime.failure;
    if (this.engine._runtime.busy || this.replacing) throw codedError('save-busy', DEV_STRINGS.busy);
    const { data, failed } = this._collect();
    for (const [k, e] of failed) reportError(this.engine, e, `save() of save part '${k}'`);
    return data;
  }
  /**
   * Can this slot be loaded? Resolves null when it can, else why not (checked without touching the game; it reads the save's text from storage, so it is async):
   * 'missing' | 'corrupt' (unreadable) | 'tooNew' (a newer save format or part) | 'migrate' (an upgrade step is missing or throws).
   * @param {string} slot
   * @returns {Promise<null | 'missing' | 'corrupt' | 'tooNew' | 'migrate'>}
   * @example if (await engine.saves.check('slot1') === 'tooNew') showUpdateHint();
   */
  async check(slot) { this._requireFiles(); const r = readSave(await this._text(needSlot(slot, 'check')), this.providers, slot); return 'reason' in r ? r.reason : null; }
  /**
   * Apply a save's data (an object from collect(), or save text) onto the running game. Resolves true when every part loaded.
   * Refused before anything changes (false, toast) when the data is corrupt, from a newer build or cannot be migrated.
   * After every part loaded it runs the modules' afterLoad hooks (gameplay frozen until they resolve), for saves.load, session.newGame / quit and direct calls
   * alike.
   * If a part's load throws, a listener of an event it emits while loading (world:load) throws, or a module's afterLoad throws, the game is rolled back to
   * how it was before (every part reloads its pre-load state) and it resolves false; the error goes through the error tiers. "While loading" lasts
   * until the result settles, past every await of an async load(); a listener that throws in that window for any reason fails this load.
   * The pre-load state is a copy (structuredClone) of every part's save(), so save() may return the live object load() writes into; a part whose
   * data cannot be copied makes apply refuse (false) before anything changes.
   * The state changes synchronously unless a part's load is async; only the result is a Promise.
   * One replacement runs at a time: asked for while a load, newGame or quit is under way, this waits its turn, then reads the data and takes its
   * rollback point. When idle the synchronous parts run immediately. The next apply waits for hooks and publication.
   * Inside a part's load() or an afterLoad it starts after they return, so do not await it there.
   * On success 'save:loaded' fires with slot, as for saves.load: what the game does not save (a walk) ends on it, and derived state rebuilds.
   * @param {any} data
   * What goes around it is the same for every door (core/saves/session.js): 'save:loaded' fires with `slot`, the title closes; a rollback fires 'session:failed' { kind: 'quick', slot }.
   * @param {string} [slot]  for messages and the event
   * @returns {Promise<boolean>}
   */
  apply(data, slot = '(data)') { return this._replace.submit(() => this._replace.run(null, () => applyAnnounced(this, data, slot))); }

  /**
   * @internal True while the game state is being replaced: from reading a save through its parts, the modules' afterLoad and any rollback. Ops refuse with
   * code 'loading' for that whole span; any other freeze (a menu) does not stop them.
   * @type {boolean}
   */
  get replacing() { return this._replace.replacing; }
  /**
   * @internal The turn token of the replacement under way (what its parts' load() and the modules' afterLoad get), else null. Something a load starts keeps it,
   * so that load's afterLoad spares it and every later one does not.
   * @type {object | null}
   */
  get loadTurn() { return this.replacing ? this._replace.job?.turn ?? null : null; }
  /**
   * @internal Which saved state the game holds (StateReplace.generation). Code that waits and then writes takes it when asked and writes only if it is unchanged;
   * read it with replacing off when a load that fails must not count.
   * @type {number}
   */
  get generation() { return this._replace.generation; }
  /** @internal Resolves once every replacement already in line ended, so generation says how it went: a load under way may still fail and give this state back */
  settled() { return this._replace.read(async () => {}); }
  /**
   * Save into a slot (the name is required: the autosave slots are saves.autoSlot()'s). Returns Promise<boolean>
   * (resolves after the write to IndexedDB: true on success, false with a toast and console error on failure).
   * Every part is of one moment, the tick save() was asked on. In a live game, gameplay is frozen while the parts are taken (a few frames for a big world; the
   * picture, camera and UI go on), and a load, newGame or door trip asked meanwhile waits for it. The in-memory save updates once the parts are taken, so a
   * load / list / export after `await` sees it; the 'save:written' event fires only after the write succeeds. 'save:begin' { slot, done } fires when it is asked
   * (every save, the autosave included): done resolves with the same result, so a "saving" mark shows on it and hides when done settles.
   * Asked for while a load, newGame or quit is under way, it waits for that to end and saves the result: a save never holds half of each state.
   * If any part's save() throws, or its data holds NaN or Infinity at any depth (the message names the part and the path), nothing is written and the slot keeps its previous save (false). A failed write keeps the previous save too.
   * Deleting the slot (erase) before the parts are taken wins: this save writes nothing and resolves false, without a toast.
   * Show "saved" only after the result is true.
   * @param {string} slot
   * @returns {Promise<boolean>}
   * @example if (await engine.saves.save('slot1')) toast(engine, 'Saved');   // on false the engine already showed why
   */
  save(slot) { this._requireFiles(); needSlot(slot, 'save'); return this._ask(slot, false); }
  /**
   * The slot the next autosave writes: the one place that says which slots are autosaves. 'auto' while the autosave keeps 1 (the default, also with no autosave
   * running); with keep > 1 the first of 'auto-1'..'auto-<keep>' that holds nothing, else the oldest (a save still being written is the newest). The autosave hook, time.skip({ save: true }), the flow
   * module's autosave and a native fatal-error save all write here, so no autosave replaces a slot the rotation still counts on.
   * @returns {string}
   */
  autoSlot() {
    this._requireFiles();
    const keep = this._auto?.keep ?? 1;
    if (keep === 1) return 'auto';
    // a save asked but not yet written counts as the newest of its slot (several asks within one frame batch must not meet the same slot twice), later asks newer
    const asked = new Map(); let i = 0;
    for (const { slot } of this._asked.values()) asked.set(slot, ++i);
    const age = n => [asked.get(n) ?? 0, this._meta.get(n) ?? -Infinity];
    const older = (a, b) => { const [pa, ta] = age(a), [pb, tb] = age(b); return pa !== pb ? pa < pb : ta < tb; };
    return Array.from({ length: keep }, (_, k) => `auto-${k + 1}`).reduce((a, b) => older(b, a) ? b : a);
  }
  /**
   * Load a slot onto the running playthrough (a quick load: what the game added during play stays) and resolve true on success; 'save:loaded' and then 'session:start' { kind: 'quick', slot }
   * fire on success.
   * A missing slot resolves false; a corrupt / too new / unmigratable save resolves false with a toast and changes nothing; a part whose load throws rolls the
   * game back.
   * To continue or retry with nothing of the current playthrough left over, use engine.session.load(slot).
   * @param {string} slot
   * @param {{ turn?: object }} [o]  turn: the running request's own. From a module's applyState (a request that is not replacing state) the call runs inside it. Inside a running load (a save part's load(), an afterLoad) a whole new replacement starts after that load ends, so two never interleave: do not await it there, it would wait for itself (dev names it, save-nested). level.load / content.load with the turn do run inside the load
   * @returns {Promise<boolean>}
   * @example if (!(await engine.saves.load('quick'))) toast(engine, 'No quick save');
   */
  load(slot, { turn } = {}) { this._requireFiles(); needSlot(slot, 'load'); return this._replace.submit(() => this._replace.run(null, () => this._load(slot), { turn })); }
  /** @internal Load a slot inside a turn already taken; with base (a collect() result) the save goes on top of it, so a part missing from the save gets base's state (session.load) */
  _load(slot, base, announce = true, read = null) { return loadSlot(this, slot, base, announce, read); }
  /**
   * All slots, newest first (synchronous; await a save before listing, so it is in). summary: the parts marked `summary: true` in saves.define, kept beside the stored save and migrated; {} if none.
   * It reads no save text, so it is cheap with big worlds and a slot's text is not held in memory.
   * @returns {{ slot: string, savedAt: number, summary: Record<string, any> }[]}
   * @example for (const { slot, summary } of engine.saves.list()) console.log(slot, summary.hero?.level);
   */
  list() {
    this._requireFiles();
    if (!this.ready) throw codedError('save-index-pending', 'Wait for saves.whenReady before listing slots.');
    return [...this._meta].map(([slot, savedAt]) => ({ slot, savedAt, summary: summaryParts(this._sum.get(slot), this.providers) })).sort((a, b) => b.savedAt - a.savedAt);
  }
  /**
   * Delete a slot. Returns a Promise (disk write done); awaiting is optional. A newer save another tab wrote meanwhile is kept: the slot lists again, with a toast (save-stale).
   * A delete the store refused lists the slot again too, with a toast. The delete wins over a save of this slot asked before it: one still waiting for its turn or
   * taking its parts writes nothing (it resolves false), one already queued for the disk is written first and then deleted.
   * @param {string} slot @returns {Promise<void>}
   */
  erase(slot) { this._requireFiles(); needSlot(slot, 'erase'); return this._replace.submit(() => this._erase(slot)); }
  /** Export as a piece of text (can be copied as a backup; reads the save from storage, so it is async; without binary attachments) @param {string} slot @returns {Promise<string>} @experimental */
  async export(slot) { this._requireFiles(); const text = await this._text(needSlot(slot, 'export')); try { return btoa(unescape(encodeURIComponent(text || ''))); } catch { return ''; } }
  /**
   * Import text from export() into a slot (default 'imported'); checked like importFile and written before it resolves.
   * Resolves true once stored (save:imported fires), false when the text is not a save or the write failed. It does not load the slot.
   * @param {string} text
   * @param {string} [slot]
   * @returns {Promise<boolean>}
   */
  import(text, slot = 'imported') { this._requireFiles(); needSlot(slot, 'import'); return this._replace.submit(() => importText(this, text, slot)); }

  // ---------- files ----------
  /**
   * Download a save file (.json): the save plus every binary attachment (as data: text, so the file is larger; { files: false } exports the save only).
   * Restores everything when browser data is wiped on a phone. Returns Promise<boolean>.
   * @param {string} slot
   * @param {{ files?: boolean }} [opts]
   * @returns {Promise<boolean>}
   * @example engine.saves.exportFile('slot1');
   * @experimental
   */
  exportFile(slot, opts = {}) { this._requireFiles(); needSlot(slot, 'exportFile'); return exportSaveFile(this, slot, opts); }
  /**
   * Restore from a save file into slot (default 'imported', so a shared file never overwrites 'auto'). file is a File / Blob; omit it to open a file picker.
   * Everything is checked first (file marker and format, the save inside, attachments must be data: URLs: nothing is fetched).
   * Returns the slot name on success, and null if cancelled, the file is invalid or the write failed (a toast was already shown). It restores the slot only and
   * does not load it.
   * @param {Blob} [file]
   * @param {string} [slot]
   * @returns {Promise<string | null>}
   */
  importFile(file, slot) { this._requireFiles(); if (slot !== undefined) needSlot(slot, 'importFile'); return this._replace.submit(() => importSaveFile(this, file, slot)); }

  /**
   * Autosave every `minutes` minutes of play: counted in fixed seconds, so it waits while paused, frozen or in a menu that freezes the game,
   * and it never saves while no playthrough runs (the title screen, during newGame / load / quit) or after a gameplay error. Returns a handle; remove() stops
   * it.
   * It is saves.save into that slot: gameplay pauses while the parts are taken (a fraction of a second for a big world), the dearest step is the budget metric autosaveMs.
   * keep (default 1): how many autosaves to rotate. 1 writes 'auto'; more write 'auto-1' .. 'auto-<keep>', each time the empty one or else the oldest, so a game state
   * that went wrong does not overwrite the only good save. The start screen's Continue takes the newest one that can be read (list() is newest first, check() says which can).
   * Calling it again replaces the previous autosave.
   * @param {number} [minutes]
   * @param {{ keep?: number }} [o]
   * @returns {{ remove(): void }}
   * @example engine.saves.autosave(3, { keep: 3 });   // once at boot: it waits by itself while no playthrough runs
   */
  autosave(minutes = 3, { keep = 1 } = {}) {
    this._requireFiles();
    if (!(minutes > 0) || !Number.isFinite(minutes) || !Number.isInteger(keep) || keep < 1) throw codedError('save-autosave', fmt(DEV_STRINGS.autosave, { got: JSON.stringify({ minutes, keep }) }));
    this._auto?.remove();
    const metric = this.engine.dev?.budget?.metric('autosaveMs', () => this._stepMs, { limit: 16 });   // here, not in the constructor: the budget is built after the saves
    const h = autosaveHook(this, minutes * 60, keep, () => { metric?.remove(); if (this._auto === h) this._auto = null; });
    return (this._auto = h);
  }
  /** @internal Stop autosave (called by engine.dispose) */
  dispose() { this._replace.close(); if (!this.files) return; this._endLive(true); this._auto?.remove(); this._bc?.close(); this._bc = null; this._queue.then(() => this.whenReady).catch(() => {}).finally(() => this.store.close()); }   // close the database only after queued writes finish and the open (which sets store.db later) is done
}

export const handRolled = [{ kind: 'save', docRef: 'recipes/04-content-save.md §5', seen: 'a save of its own in localStorage', use: "engine.saves: autosave(minutes), define('game', { version: 1, save, load }), and Continue on the start screen; versions, slots and a corrupt save are handled", quiet: /\bengine\.saves\b/, code: /\blocalStorage\.setItem\s*\(/, notRaw: /setItem\s*\(\s*(?![^,)]*(?:save|progress))[^,)]*(?:volume|mute|lang|locale|theme|music|sfx|quality|sensitiv|brightness|fullscreen|tutorial|dismiss|setting|pref|option|keybind)/i }];
