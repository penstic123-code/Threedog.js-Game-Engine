import { measuresOf, defineMeasure } from '../base/measures.js';
// Audio core: buses (master, music, sfx, ambience, ui + the game's own), sounds by name, ducking, and the condition table for rule lists.
// Sounds are the game's: createEngine({ audio: { sounds, ambience, music, footsteps, levels } }) or a content pack's audio table (contentPack,
// audioRules.js), merged into engine.audio.config. Where a sound comes from is the asset manifest's job (assets.manifest({ sounds: { step:
// '/sfx/step.ogg', ding: synthFn } }): a file or a synth function, used by name); audio.sounds only says how it plays (src, variants, volume, bus...).
// The engine plays nothing the game did not ask for: modules register their synths as built-in sound assets, silent until audio.sounds names them.
// Usage: recipes/12-audio.md.
// Browsers only allow sound after the first click/keypress; this waits for it automatically.

/** @import { AudioCondition, AudioVolume, DspHandle, DspOptions } from '../../types/core' */
import { codedError, coded } from '../base/errorHints.js';
import { missingText, warnOnce } from '../base/validate.js';
import { readParams } from '../base/params.js';
import { listenersOf, VOICE_CAP_TOP, SoundHandle, playSound, synthNoise, synthTone, loadSound, playFile, soundDef, safeDisconnect, disconnectNodes } from './audioVoice.js';
import { Reverb } from './audioReverb.js';
import { createDsp } from './audioDsp.js';
import { matchesWhen, volumeOf, checkRuleName, packAudio, applyDucks, audioInfo } from './audioRules.js';
// createEngine({ audio }) schema: unknown keys throw in dev with did-you-mean. Object / array defaults are not kept here: they would be shared by all engines as one object
const AUDIO_PARAMS = { levels: 'object?', sounds: 'object?', ambience: 'array?', music: 'object?', footsteps: 'object?' };
const BUS_PARAMS = { level: { type: 'number', default: 1, min: 0, desc: 'bus volume 0-1' }, owner: 'string?' };
const DUCK_PARAMS = { fade: { type: 'number', default: 0.3, min: 0, desc: 'fade seconds both ways' } };
const DEFAULT_LEVELS = { master: 0.8, music: 0.5, sfx: 0.8, ambience: 0.7, ui: 0.8 };
const FILTER_MIN = 80, FILTER_MAX = 20000;
const isFilterableWorldBus = b => b !== 'master' && b !== 'ui';

/** engine.audio: buses, sounds by name, ducking. Sfx play by name from the game's audio.sounds (file, variants or synth). */
export class Audio {
  /** @internal */
  constructor(engine, opts = {}) {
    const { levels = {}, sounds = {}, ambience = [], music = {}, footsteps = {} } = readParams('createEngine({ audio })', AUDIO_PARAMS, opts);
    /** @internal */ this.engine = engine;
    /** The browser AudioContext (exists only after the first click) @type {any} */
    this.ctx = null;
    /** @internal bus name ('master' included) -> its shared value audio.volume.<bus>: the configured level is the base, setVolume is the game's entry, the settings slider the player's (a factor) */
    this._vol = new Map();
    for (const [name, base] of Object.entries({ ...DEFAULT_LEVELS, ...levels })) this._defineVolume(name, base);
    for (const [n, v] of Object.entries(sounds)) soundDef(n, v);   // the old synth forms fail here, at createEngine, not at the first play
    /**
     * The game's sound config from createEngine({ audio }); sounds and footsteps also hold content packs' (copies: the game's object is never changed).
     * Content packs' ambience / music rules go to ambience() / music(), not here
     * @type {import('../../types/core').AudioConfig}
     * @internal
     */
    this.config = { sounds: { ...sounds }, ambience, music, footsteps: { ...footsteps } };
    /** Bus input GainNodes by name, 'master' included (connect your own nodes here); empty until audio unlocks. A name that is no bus warns and gives master: node.connect(undefined) would throw, and in dev a throw freezes gameplay @type {Record<string, any>} @internal */
    this.buses = new Proxy({}, { get: (t, k) => {
      if (typeof k !== 'string' || k in t || k === 'toJSON' || k === 'then') return t[k];
      warnOnce(coded('unknown-name', this.master ? `audio.buses.${k} is not a bus, so master was given instead. Buses: ${Object.keys(t).join(', ')}` : `audio.buses.${k}: buses are empty until audio unlocks; connect after the 'audio:ready' event`), `audio-bus-${k}`);
      return this.master;
    } });
    /** The game's current mode for rule lists, e.g. 'combat' / 'explore' (condition `state` in music and ambience rules) @type {string | null} */
    this.state = null;
    // the mode belongs to the playthrough: a new game opens as the page did, a load in the mode it was saved in
    engine.saves?.define('audio', { scope: 'local', notAtomic: 'sound, which an atomic op leaves alone: side effects go in after', save: () => ({ state: this.state }), load: d => { this.state = d.state ?? null; } });
    /** @internal */ this.conditions = new Map([['state', v => [].concat(v).includes(this.state)]]);
    /** @internal name -> (engine) => number: values rule data compares ({ daylight: { gt: 0.15 } }) and data volumes add up */
    this.measures = measuresOf(engine);
    // names defined in code: the same name in a content pack is an error (one name, one place)
    /** @internal */ this._code = { sounds: new Set(Object.keys(sounds)), footsteps: new Set(Object.keys(footsteps)), tracks: new Set(Object.keys(music.tracks || {})) };
    /** @internal content packs' audio: pack key -> { ambience, music } (ambience() / music() read it at install and follow it after) */
    this.packs = new Map();
    /** @internal */ this._packWatch = new Set();
    /** @internal */ this._duckNodes = {};
    /** @internal bus name -> the node after the bus's insert chain: where its reverb send taps and where master is fed from */ this._tails = {};
    /** @internal audio.addNode() registrations in call order: { bus, make, node } (node is null until the context exists) */ this._inserts = [];
    /** @internal bus name (or 'master') -> the nodes the engine linked in a row, head to tail: relinking cuts exactly these links, never one the game made itself */ this._chains = {};
    /** @internal */ this._ducks = new Set();
    /** @internal active low-pass filter handles: { allHz: number | null, buses: Record<string, number> | null } */ this._filters = new Set();
    /** @internal bus name -> lazily-created BiquadFilterNode ('lowpass') */ this._filterNodes = {};
    /** @internal bus name -> pending bypass timer when a filter ramps back to FILTER_MAX */ this._filterTimers = {};
    /** @internal */ this._voices = new Map();      // name -> live voices (voice limit, info)
    /** @internal */ this._last = new Map();        // name -> { at, variant } (cooldown, no-repeat)
    /** @internal every voice that may still sound (playing, or virtual): the voice cap picks among them (_balance) */ this._live = new Set();
    /** @internal */ this._spatial = new Set();     // positional voices: they are placed against the listeners (and follow their objects) only while any exist
    /** @internal the one reverb send/return (audioReverb.js), made by the first reverb() call */ this._reverb = null;
    /** @internal */ this._readySent = false;
    /** @internal the game is held by the page (core/engine/page.js): the sound waits with it */ this._held = false;
    // Create or resume audio on a click/keypress (a context created earlier is suspended and must be resumed inside a user gesture). Every press, not only the first:
    // a touch pointerdown or Escape is no activation for the browser, and a phone suspends a running context on a call or an app switch
    const unlock = () => { if (this._held) return; this._init(); if (this.ctx && this.ctx.state !== 'running') this.ctx.resume().catch(() => {}); };   // a refused resume (no user gesture yet, context closed) is retried by the next press
    for (const ev of ['pointerdown', 'pointerup', 'keydown']) engine.host.page.listen(ev, unlock, { signal: engine.signal });
  }
  /** @internal page.js: the page froze the game, or let it go */
  _hold(on) { this._held = on; if (this.ctx) (on ? this.ctx.suspend() : this.ctx.resume()).catch(() => {}); }   // a context closed by dispose rejects: nothing left to hold or release
  /** @internal Close the audio context (engine.dispose calls it): playing sounds and nodes modules attached stop together */
  dispose() {
    this._reverb?.off(); this._reverb = null;
    this.ctx?.close().catch(() => {}); this.ctx = null;   // a close that is refused must not become an unhandled rejection (it ends node)
    /** @internal */ this.master = null; this.buses = {}; this._duckNodes = {}; this._tails = {};
    /** @internal */ this.noise = null;
    for (const t of Object.values(this._filterTimers)) clearTimeout(t);
    for (const e of this._inserts) if (e.dsp && e.node) { safeDisconnect(e.node); e.node = null; }
    this._inserts.length = 0; this._chains = {}; this._filters.clear(); this._filterNodes = {}; this._filterTimers = {};
    this._pendingSpatial?.clear();
    this._voices.clear(); this._spatial.clear(); this._live.clear(); this._ducks.clear(); this._busHandles?.clear();
  }

  /** @internal */
  _init() {
    if (this.ctx || this.engine.phase === 'disposed') return;
    const made = this.engine.host.audioContext();
    if (!made) { warnOnce(coded('audio-unsupported', 'this host gave no AudioContext: the game runs without sound'), 'audio-no-context'); return; }
    const ctx = this.ctx = made;
    /** The master GainNode (every bus ends here) @type {any} @internal */
    this.master = this.buses.master = ctx.createGain(); this.master.gain.value = this._vol.get('master').value(); this.master.connect(ctx.destination);
    for (const name of this._vol.keys()) if (name !== 'master') this._makeBus(name);
    // Unlock has no caller to retry a rejected link. Keep the other registrations and finish initializing audio.
    for (const e of [...this._inserts]) {
      if (!this._inserts.includes(e)) continue;
      try { this._connectInsert(e); }
      catch (err) { warnOnce(`audio.addNode('${e.bus}') failed: ${err?.message ?? err}`); }
    }
    this._applyDucks(0);
    if (this._filters.size) this._applyFilters(0);
    this._reverb?.build();
    const len = ctx.sampleRate * 2, buf = ctx.createBuffer(1, len, ctx.sampleRate), d = new Float32Array(len);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;   // presentation
    buf.copyToChannel(d, 0);   // the spec's write path (node-web-audio-api's README warns that getChannelData is not reliable)
    /** 2 s of white noise, reused by synthesized sounds @type {any} @internal */
    this.noise = buf;
    const ready = () => { if (ctx.state === 'running' && !this._readySent) { this._readySent = true; this.engine.events.emit('audio:ready'); } };
    ctx.addEventListener('statechange', ready); ready();
  }
  /**
   * Volume per bus 0-1 ('master' is the total), read only: each is the shared value audio.volume.<bus> (setVolume writes it, the player's slider limits it, describe().shared shows who).
   * Every key is a bus: createEngine({ audio: { levels: { voice: 1 } } }) adds a 'voice' bus
   * @type {Record<string, number>}
   */
  get levels() { return Object.fromEntries([...this._vol].map(([n, p]) => [n, p.value()])); }
  /** @internal one bus's shared value; a bus added again after it was removed reuses it (a point cannot be undefined) */
  _defineVolume(name, base) {
    const id = `audio.volume.${name}`, mod = this.engine.mod;
    const p = mod.has(id) ? mod.get(id) : mod.define(id, { base, min: 0, save: false, onChange: () => this._applyVolume(name) }).point;
    p.setBase(base); this._vol.set(name, p);
  }
  /** @internal the bus's gain follows its shared value */
  _applyVolume(name) { if (!this.ctx) return; const g = name === 'master' ? this.master : this.buses[name], v = this._vol.get(name)?.value(); if (g && v !== undefined) g.gain.value = v; }
  /** @internal a bus is two gains: its level (what setVolume sets) then its duck (what duck() lowers), so the two never fight; then the game's inserts, then a tail gain
   * that is the fixed point reverb sends and master are fed from (inserts come and go without the reverb having to be re-linked) */
  _makeBus(name) {
    const ctx = this.ctx, g = ctx.createGain(), d = ctx.createGain(), tail = ctx.createGain();
    g.gain.value = this._vol.get(name).value(); g.connect(d).connect(tail).connect(this.master);
    this.buses[name] = g; this._duckNodes[name] = d; this._tails[name] = tail;
    this._reverb?.busMade(name);
    if (this._filters.size) this._applyFilters(0);
  }
  /** Is audio usable (the player has clicked/pressed a key)? @returns {boolean} @experimental @internal */
  get running() { return this.ctx?.state === 'running'; }
  /** @internal */
  _warn(msg) { warnOnce(msg); }
  /** @internal */
  _bus(name) {
    if (this._vol.has(name) && name !== 'master') return this.buses[name];
    throw codedError('unknown-name', missingText('bus', name, [...this._vol.keys()].filter(n => n !== 'master'))
      + '. Add a bus with createEngine({ audio: { levels: { name: 1 } } }) or engine.audio.addBus(name)');
  }

  /**
   * Add a bus of your own (routed to master). It gets a settings slider like the others (label key settings.vol.<name>)
   * until the handle is removed (the one give-back form, like every other handle). A name that is already a bus throws: two owners of one bus
   * could not both remove it.
   * @param {string} name
   * @param {{ level?: number, owner?: string }} [opts] level 0-1 (1)
   * @returns {{ owner?: string, remove(): void }}
   * @example const voice = engine.audio.addBus('voice', { level: 1 }); engine.audio.playSfx('line-01', { bus: 'voice' }); voice.remove();
   */
  addBus(name, opts = {}) {
    const { level, owner } = readParams('audio.addBus()', BUS_PARAMS, opts);
    if (name === 'master' || this._vol.has(name)) throw codedError('engine-misuse', `audio.addBus('${name}'): '${name}' is already a bus (${[...this._vol.keys()].join(', ')}); use it by name, or remove the handle that added it first`);
    this._defineVolume(name, level); if (this.ctx) this._makeBus(name);
    // identity, not name: a stale handle (already removed, the name taken again by a newer bus) must not delete the newer bus
    const handles = this._busHandles ??= new Map();
    const h = { owner, remove: () => {
      if (handles.get(name) !== h) return;
      handles.delete(name);
      this._vol.get(name).clear(); this._vol.delete(name);   // the player's and the game's entries go with the bus
      const removed = this._inserts.filter(e => e.bus === name);
      for (const e of removed) this._unwire(e, false);
      this._cut(name);
      for (const e of removed) if (e.dsp && e.node) { safeDisconnect(e.node); e.node = null; }
      if (this.ctx) { this.buses[name].disconnect(); this._duckNodes[name].disconnect(); this._tails[name].disconnect(); }   // sounds still playing on this bus are cut with the node (bus gone, no sound should linger)
      if (this._filterTimers[name]) { clearTimeout(this._filterTimers[name]); delete this._filterTimers[name]; }
      if (this._filterNodes[name]) { this._filterNodes[name].disconnect(); delete this._filterNodes[name]; }
      this._reverb?.busGone(name);
      delete this.buses[name]; delete this._duckNodes[name]; delete this._tails[name];
    } };
    handles.set(name, h);
    return h;
  }
  /**
   * Your Web Audio node in a bus's path, after volume and duck, before master and reverb, in call order ('master': before the speakers).
   * `make(ctx)` returns the node; it runs once audio is unlocked; taps you add to it stay
   * @param {string} bus
   * @param {(ctx: AudioContext) => AudioNode} make
   * @returns {{ remove(): void }} remove() takes the node out and links the path back (repeat calls do nothing)
   */
  addNode(bus, make) {
    if (bus !== 'master' && !this._vol.has(bus)) this._bus(bus);   // throws, listing the buses
    const e = { bus, make, node: null };
    this._insert(e);
    return { remove: () => this._unwire(e) };
  }
  /** @internal Do not keep a failed registration that never returned a removal handle. */
  _insert(e) {
    this._inserts.push(e);
    if (this.ctx) this._connectInsert(e);
  }
  /** @internal Apply the same registration rollback both before and after unlock. */
  _connectInsert(e) {
    try {
      e.node = e.make(this.ctx);
      if (!e.bypassed) this._relink(e.bus);
    } catch (err) {
      this._unwire(e, false);
      if (e.dsp && e.node) safeDisconnect(e.node);
      e.node = null;
      throw err;
    }
  }
  /**
   * Lightweight declarative Web Audio DSP insert on a bus (`lowpass`, `highpass`, `bandpass`, `lowshelf`, `highshelf`, `peaking`, `compressor`, `gain`).
   * Native nodes are lazily created after audio unlocks; supports smoothed `set()`, clean `bypass()`, and idempotent `remove()`.
   * @param {string} bus
   * @param {DspOptions} spec
   * @returns {DspHandle}
   * @example const hp = engine.audio.addDsp('sfx', { kind: 'highpass', frequency: 400 }); hp.set({ frequency: 900 }, { fade: 0.1 }); hp.remove();
   * @experimental
   */
  addDsp(bus, spec) { return createDsp(this, bus, spec); }
  /** @internal take one insert out; relink false when its whole bus is going */
  _unwire(e, relink = true) {
    const i = this._inserts.indexOf(e); if (i < 0) return;
    this._inserts.splice(i, 1);
    if (e.node && relink) this._relink(e.bus);   // the old chain still names e.node, so relinking cuts its links
  }
  /** @internal undo the links the engine made for a bus's chain (default: the plain head -> tail link that _makeBus / _init made) */
  _cut(bus) {
    const c = this._chains[bus]; delete this._chains[bus];
    if (c) for (let i = 1; i < c.length; i++) c[i - 1].disconnect(c[i]);
  }
  /** @internal link a bus (or master) as head -> its inserts in call order -> tail. Only the engine's own links are cut first (disconnect(next), not disconnect()):
   * master is public, and a game's analyser on it, or a tap it made from its own insert node, must survive another insert coming or going */
  _relink(bus) {
    const master = bus === 'master', head = master ? this.master : this._duckNodes[bus], tail = master ? this.ctx.destination : this._tails[bus];
    const flt = master ? null : this._filterNodes[bus];
    const previous = this._chains[bus] ??= [head, tail];
    this._cut(bus);
    const chain = [head, ...(flt ? [flt] : []), ...this._inserts.filter(e => e.bus === bus && !e.bypassed && e.node).map(e => e.node), tail];
    let i = 1;
    try {
      for (; i < chain.length; i++) chain[i - 1].connect(chain[i]);
    } catch (err) {
      // A foreign context or a node without outputs can reject a link. Leave external taps alone.
      while (--i > 0) safeDisconnect(chain[i - 1], chain[i]);
      for (let j = 1; j < previous.length; j++) previous[j - 1].connect(previous[j]);
      this._chains[bus] = previous;
      throw err;
    }
    this._chains[bus] = chain;
  }
  /**
   * Set a bus volume 0-1 ('master' for the total)
   * @param {string} bus
   * @param {number} v
   * @returns {void}
   * @example engine.audio.setVolume('music', 0.3);
  */
  setVolume(bus, v) {
    if (bus !== 'master' && !this._vol.has(bus)) this._bus(bus);   // throws with the fix; a known bus has no node before audio unlocks, and only its level changes then
    if (!(Number.isFinite(v) && v >= 0)) throw codedError('engine-misuse', `audio.setVolume('${bus}', v): v is a number >= 0 (0 is silent, 1 is full), got ${JSON.stringify(v) ?? typeof v}`);
    this._vol.get(bus).take({ owner: 'game', layer: 'game', set: v });   // the player's slider (settings layer) multiplies it: both are heard
  }

  /**
   * The one reverb: a send/return any bus can feed (a cave, a hall, a bathroom). Off until called: nothing is built or heard before. Each call
   * changes only the keys given (sends merge per bus; 0 stops one); null turns it off. The echo of a bus follows its slider and its ducks, and
   * comes back through master. The impulse is generated (decaying noise, no file): changing size or decay rebuilds it, wet and sends only fade.
   * Called before the first click it waits for audio to unlock. Places: an ambience rule { reverb: 0.6, when: { zone: 'cave' } } sets wet while it holds (recipes/12 §9)
   * @param {{ wet?: number, decay?: number, size?: number, sends?: Record<string, number>, fade?: number } | null} opts wet 0-1 (0.3), decay seconds to -60 dB (2), size 0-1 (0.5), fade seconds
   * @returns {void}
   * @example engine.audio.reverb({ sends: { sfx: 0.5, ambience: 0.8 }, decay: 3, size: 0.8, wet: 0.4 });
   * @experimental
   */
  reverb(opts) {
    if (opts === null) { this._reverb?.off(); this._reverb = null; return; }
    const first = !this._reverb, r = this._reverb ??= new Reverb(this);
    try { r.configure(opts ?? {}, 'audio.reverb()'); } catch (err) { if (first) this._reverb = null; throw err; }
    if (this.ctx) r.build();
  }
  /** @internal ambience reverb rules: the wet a place asks for, null when none holds */
  reverbPlace(v, fade) { this._reverb?.setPlace(v, fade); }
  /** @internal has the game turned the reverb on (ambience warns when a reverb rule would echo nothing) */
  get reverbOn() { return !!this._reverb; }

  /**
   * Lower buses until the handle is removed (dialogue, pause menu, a cutscene). Several ducks stack (their levels multiply).
   * @param {Record<string, number>} levels bus -> multiplier 0-1
   * @param {{ fade?: number }} [opts] fade seconds both ways (0.3)
   * @returns {{ remove(fade?: number): void }}
   * @example const d = engine.audio.duck({ music: 0.3, ambience: 0.5 }); engine.events.once('dialogue:end', () => d.remove());
   */
  duck(levels, opts = {}) {
    for (const b of Object.keys(levels)) if (b === 'master' || !this._vol.has(b)) this._bus(b);
    for (const [b, v] of Object.entries(levels)) if (!(Number.isFinite(v) && v >= 0)) throw codedError('engine-misuse', `audio.duck(): levels.${b} is a number >= 0 (the share of the bus level kept, 0.3 = quieter), got ${JSON.stringify(v) ?? typeof v}`);
    const { fade } = readParams('audio.duck()', DUCK_PARAMS, opts), entry = { levels };
    this._ducks.add(entry); this._applyDucks(fade);
    return { remove: (f = fade) => { if (this._ducks.delete(entry)) this._applyDucks(f); } };
  }
  /** @internal */
  _applyDucks(fade) { applyDucks(this, fade); }

  /** @internal validate cutoff Hz (80..20000) or bus -> Hz map */
  _parseCutoff(cutoff, where) {
    if (typeof cutoff === 'number') {
      if (!Number.isFinite(cutoff) || cutoff < FILTER_MIN || cutoff > FILTER_MAX) {
        throw codedError('audio-option', `${where}: cutoff must be a finite number in ${FILTER_MIN}..${FILTER_MAX} Hz, got ${cutoff}`);
      }
      return { allHz: cutoff, buses: null };
    }
    if (cutoff && typeof cutoff === 'object' && !Array.isArray(cutoff)) {
      const entries = Object.entries(cutoff);
      if (!entries.length) throw codedError('audio-option', `${where}: cutoff map must name at least one bus, e.g. { sfx: 800 }`);
      const map = {};
      for (const [bus, hz] of entries) {
        if (bus === 'master' || !this._vol.has(bus)) {
          throw codedError('audio-option', `${where}: unknown bus '${bus}' (buses: ${[...this._vol.keys()].filter(n => n !== 'master').join(', ')})`);
        }
        if (typeof hz !== 'number' || !Number.isFinite(hz) || hz < FILTER_MIN || hz > FILTER_MAX) {
          throw codedError('audio-option', `${where}: cutoff for bus '${bus}' must be a finite number in ${FILTER_MIN}..${FILTER_MAX} Hz, got ${JSON.stringify(hz)}`);
        }
        map[bus] = hz;
      }
      return { allHz: null, buses: map };
    }
    throw codedError('audio-option', `${where}: cutoff must be a number (${FILTER_MIN}..${FILTER_MAX} Hz) or a bus map { sfx?: number, ambience?: number, music?: number }, got ${JSON.stringify(cutoff)}`);
  }
  /** @internal validate fade seconds >= 0 */
  _parseFade(fade, where) {
    if (typeof fade !== 'number' || !Number.isFinite(fade) || fade < 0) {
      throw codedError('audio-option', `${where}: fade must be a finite number >= 0, got ${JSON.stringify(fade)}`);
    }
    return fade;
  }
  /** @internal active minimum cutoff Hz per bus across all live filter holders */
  _filterTargets() {
    const out = {};
    for (const e of this._filters) {
      if (e.allHz != null) {
        for (const bus of [...this._vol.keys()]) {
          if (isFilterableWorldBus(bus) && (!(bus in out) || e.allHz < out[bus])) out[bus] = e.allHz;
        }
        continue;
      }
      for (const [bus, hz] of Object.entries(e.buses)) {
        if (this._vol.has(bus) && (!(bus in out) || hz < out[bus])) out[bus] = hz;
      }
    }
    return out;
  }
  /** @internal Remove an idle BiquadFilterNode from a bus chain and disconnect it */
  _detachFilter(bus) {
    if (this._filterTimers[bus]) {
      clearTimeout(this._filterTimers[bus]);
      delete this._filterTimers[bus];
    }
    const node = this._filterNodes[bus];
    if (!node) return;
    delete this._filterNodes[bus];
    if (this.ctx && this._duckNodes[bus]) this._relink(bus);
    safeDisconnect(node);
  }
  /** @internal lazily mount BiquadFilterNode('lowpass') per affected bus and smoothly ramp cutoff frequency */
  _applyFilters(fade) {
    if (!this.ctx) return;
    const targets = this._filterTargets();
    for (const bus of Object.keys(targets)) {
      if (this._filterTimers[bus]) {
        clearTimeout(this._filterTimers[bus]);
        delete this._filterTimers[bus];
      }
      if (!this._filterNodes[bus] && this._duckNodes[bus]) {
        const n = this.ctx.createBiquadFilter();
        n.type = 'lowpass';
        n.frequency.value = FILTER_MAX;
        n.Q.value = 0.7071;
        this._filterNodes[bus] = n;
        this._relink(bus);
      }
    }
    const t = this.ctx.currentTime;
    for (const [bus, node] of Object.entries(this._filterNodes)) {
      const active = bus in targets, hz = active ? targets[bus] : FILTER_MAX, p = node.frequency;
      if (p.cancelAndHoldAtTime) p.cancelAndHoldAtTime(t);
      else { p.cancelScheduledValues(t); p.setValueAtTime(p.value, t); }
      if (!active && fade === 0) {
        this._detachFilter(bus);
        continue;
      }
      if (fade > 0) p.setTargetAtTime(hz, t, fade / 3);
      else p.setValueAtTime(hz, t);
      if (!active && !this._filterTimers[bus]) {
        this._filterTimers[bus] = setTimeout(() => {   // presentation: Web Audio node detach after ramp
          delete this._filterTimers[bus];
          if (this.ctx && this._filterNodes[bus] === node && !(bus in this._filterTargets())) {
            this._detachFilter(bus);
          }
        }, Math.ceil(fade * 1000) + 120);
      }
    }
  }
  /**
   * Low-pass filter buses (e.g. underwater, cave, muffled room) until the handle is removed.
   * Several holders stack: each bus takes the lowest active cutoff Hz; removing all restores 20000 Hz.
   * @param {number | Record<string, number>} cutoff Hz (80..20000) for all world buses (including custom addBus buses), or bus -> Hz map
   * @param {{ fade?: number }} [opts] fade seconds both ways (0.35)
   * @returns {{ set(cutoff: number | Record<string, number>, fade?: number): void, remove(fade?: number): void }}
   * @example const f = engine.audio.addFilter(800, { fade: 0.5 }); f.set(400); f.remove();
   * @experimental
   */
  addFilter(cutoff, opts = {}) {
    if (opts === null || typeof opts !== 'object' || Array.isArray(opts)) {
      throw codedError('audio-option', `audio.addFilter(): opts must be an object { fade? }, got ${JSON.stringify(opts)}`);
    }
    for (const k of Object.keys(opts)) {
      if (k !== 'fade') throw codedError('audio-option', `audio.addFilter(): unknown option '${k}' (only { fade } is accepted)`);
    }
    const fade = this._parseFade(opts.fade ?? 0.35, 'audio.addFilter()');
    const parsed = this._parseCutoff(cutoff, 'audio.addFilter()');
    const entry = { allHz: parsed.allHz, buses: parsed.buses };
    this._filters.add(entry);
    this._applyFilters(fade);
    return {
      set: (nextCutoff, nextFade = fade) => {
        const f = this._parseFade(nextFade, 'audio.addFilter().set()');
        const next = this._parseCutoff(nextCutoff, 'audio.addFilter().set()');
        if (!this._filters.has(entry)) return;
        entry.allHz = next.allHz;
        entry.buses = next.buses;
        this._applyFilters(f);
      },
      remove: (nextFade = fade) => {
        const f = this._parseFade(nextFade, 'audio.addFilter().remove()');
        if (this._filters.delete(entry)) this._applyFilters(f);
      },
    };
  }

  /**
   * Add a condition key for music / ambience rule lists: `when: { [name]: value }` calls test(value, engine). Modules add theirs
   * (calendar: time, weather: weather, triggers: zone); the engine has `state` (engine.audio.state).
   * @param {string} name
   * @param {(value: any, e: any) => boolean} test
   * @returns {{ remove(): void }}
   * @example engine.audio.condition('inside', v => engine.vars.get('indoors') === v);
   */
  condition(name, test) { checkRuleName(this, name, false); this.conditions.set(name, test); return { remove: () => { if (this.conditions.get(name) === test) this.conditions.delete(name); } }; }
  /**
   * Add a measure: a number rule data compares (`when: { daylight: { gt: 0.15 } }`; gt / gte / lt / lte) and adds up (`volume: { add: { wind: 0.08 } }`).
   * calendar adds daylight, weather rain / snow / wind, ambience nearWater / altitude. A name is a condition or a measure, not both
   * @param {string} name
   * @param {(e: any) => number} fn
   * @returns {{ remove(): void }}
   * @example engine.audio.measure('danger', e => (e.vars.get('alarm') ?? 0) / 10);   // data: when: { danger: { gt: 0.5 } }
   * Measures are not only for sound: render/daylight.js reads 'daylight' for night glow, so the calendar (or the sky without one) registers it once
   * and nothing else has to know which module tells day from night. remove() drops only this registration (a later one under the name stays).
   */
  measure(name, fn) {
    checkRuleName(this, name, true);
    return defineMeasure(this.engine, name, fn);
  }
  /**
   * The current value of a measure (debug, tests); undefined when none is registered under that name
   * @param {string} name
   * @returns {number | undefined}
   */
  value(name) { return this.measures.get(name)?.(this.engine); }
  /**
   * Does a rule's `when` hold now? An object needs every key to hold (condition keys, or measure comparisons); a function gets
   * (engine, ...extra); missing = always.
   * @param {AudioCondition | undefined} when
   * @param {...any} extra
   * @returns {boolean}
   * @example engine.audio.matches({ time: 'night', zone: 'forest', rain: { lt: 0.2 } });
   * @experimental
   * @internal
   */
  matches(when, ...extra) { return matchesWhen(this, when, extra); }
  /**
   * A rule's volume now: a number, a function (engine, ...extra), or data { base, add: { measure: factor }, min, max }; missing = 1
   * @param {AudioVolume | undefined} volume
   * @param {...any} extra
   * @returns {number}
   * @example engine.audio.volumeOf({ base: 0, add: { rain: 0.22 } });   // 0.22 in full rain
   * @experimental
   * @internal
   */
  volumeOf(volume, ...extra) { return volumeOf(this, volume, extra); }
  /**
   * @internal content.load hands each pack's audio table here (audioRules.js packAudio): sounds / footsteps merge into config, rules go to
   * ambience() / music() through onPack; a pack loaded again under the same key replaces its rules
   * @param {any} key  'pack:<name>', or the pack's data object for an unnamed pack (loading the same object again replaces its rules)
   * @param {string} from  'pack "forest"' for messages
   * @param {any} data
   */
  contentPack(key, from, data) {
    for (const [n, v] of Object.entries(data?.sounds || {})) soundDef(n, v);   // same early check for a content pack's rules
    const p = packAudio(this, data, from);
    Object.assign(this.config.sounds, p.sounds); Object.assign(this.config.footsteps, p.footsteps);
    const pack = { from, ambience: p.ambience, music: p.music };
    this.packs.set(key, pack);
    for (const fn of this._packWatch) fn(key, pack);
  }
  /**
   * @internal A failed content load puts this pack back as it was (core/base/sections.js undo): the function that does it. Tracks music took stay defined, unnamed by any rule
   * @param {any} key  as contentPack @returns {() => void}
   */
  keepPack(key) {
    const { sounds, footsteps } = this.config, was = [{ ...sounds }, { ...footsteps }], pack = this.packs.get(key);
    return () => {
      [sounds, footsteps].forEach((t, i) => { for (const k of Object.keys(t)) delete t[k]; Object.assign(t, was[i]); });
      if (pack) this.packs.set(key, pack); else this.packs.delete(key);
      const rules = pack ?? { from: '', ambience: [], music: { tracks: {}, rules: [] } };
      for (const fn of this._packWatch) fn(key, rules);
    };
  }
  /** @internal ambience() / music() follow content packs' rules: fn(key, pack) per pack, now for each loaded one and later for new ones */
  onPack(fn) {
    for (const [k, p] of this.packs) fn(k, p);
    this._packWatch.add(fn); return { remove: () => this._packWatch.delete(fn) };
  }

  /**
   * Play a sound by name: its audio.sounds rule (src / variants, volume, bus...), or with no rule the asset pack sound of that name (file or synth
   * function from assets.manifest({ sounds })). Returns a SoundHandle (stop, fade, setPosition), or null when it is silent: not configured, a
   * built-in synth the game did not name, audio still locked, or held back by the sound's cooldown. Over its `voices` limit the oldest voice stops.
   * @param {string} name
   * @param {{ volume?: number, pitch?: number, at?: any, bus?: string, loop?: boolean, params?: Record<string, any>, fadeIn?: number }} [opts]
   *   at: a position or an Object3D to follow (3D sound); params: extra synth params
   * @returns {SoundHandle | null}
   * @example engine.audio.playSfx('hit', { at: enemy.root, volume: 0.8 });
  */
  playSfx(name, opts = {}) { return playSound(this, name, opts, true); }
  /** @internal playSfx() for a module's own sounds (ambience beds): they end with their module, not with the playthrough */
  playSfxOwn(name, opts = {}) { return playSound(this, name, opts); }
  /** @internal Stop spatial voices following an object being removed from the scene */
  forget(obj) {
    if (!this._spatial.size && !this._pendingSpatial?.size) return;
    for (const v of [...this._spatial, ...(this._pendingSpatial ?? [])]) {
      if (!v.follow) continue;
      let cur = v.follow;
      while (cur) {
        if (cur === obj) {
          v.follow = null;
          if (this._pendingSpatial?.delete(v)) v.remove();
          else v._stop(0);
          break;
        }
        cur = cur.parent;
      }
    }
  }
  /**
   * How many voices may sound at once: VOICE_CAP_TOP times the running quality preset's `audioVoices` share (low 32, medium 48, high 64), at least 1
   * @returns {number}
   * @example engine.audio.voiceCap   // 32 on the low preset, 64 on high
   */
  get voiceCap() { return Math.max(1, Math.round(VOICE_CAP_TOP * this.engine.gfx.quality.shareOf('audioVoices'))); }
  /** @internal a new voice joins the live set and the voice cap is applied; false when the cap pushed this very voice out (it is stopped) */
  _admit(v) { this._live.add(v); this._balance(); return !v._stopped; }
  /**
   * @internal Keep the voices that play a node at or under voiceCap. Over it, the voice farthest from every listener goes (the oldest among equals; a sound with no place counts as
   * nearest): a file loop becomes virtual and comes back by itself when there is room, anything else is stopped. Under it, the nearest squeezed-out loop in range comes back.
   * The same rule on every preset; only the cap differs
   */
  _balance() {
    const cap = this.voiceCap, real = [], shed = [];
    for (const v of this._live) {
      if (v._stopped || !v.playing) { this._live.delete(v); continue; }
      if (!v._virtual) real.push(v); else if (v._shed && !v._cut) shed.push(v);
    }
    while (real.length > cap) {
      let at = 0;
      for (let i = 1; i < real.length; i++) if (real[i]._dist > real[at]._dist) at = i;
      const v = real.splice(at, 1)[0];
      if (v._fileLoop) { v._shed = true; v._syncVirtual(); } else v._stop(0.03);
    }
    while (real.length < cap && shed.length) {
      let at = 0;
      for (let i = 1; i < shed.length; i++) if (shed[i]._dist < shed[at]._dist) at = i;
      const v = shed.splice(at, 1)[0];
      v._shed = false; v._syncVirtual(); real.push(v);
    }
  }
  /** @internal per frame (loop.js, dt = the frame's seconds): positional voices follow their objects and are placed in the nearest listener's frame (cameras._listeners); nothing to do without them */
  _tick(dt = 0) {
    if (!this.ctx) return;
    if (this._spatial.size) {
      const ears = listenersOf(this);
      for (const v of this._spatial) { if (!v.playing) this._spatial.delete(v); else { if (v.follow) v.setPosition(v.follow); v._place(ears, dt); } }
    }
    this._balance();
    const now = this.ctx.currentTime;
    for (const [name, list] of this._voices) {
      for (let i = list.length - 1; i >= 0; i--) {
        const v = list[i];
        if (!v.source && v.endsAt <= now) {
          disconnectNodes(v);
          this._spatial.delete(v);
          list.splice(i, 1);
        }
      }
      if (!list.length) this._voices.delete(name);
    }
  }
  /**
   * What is playing (describe().audio shows it while something is ducked or playing): bus levels, the duck multiplier per bus, live voices per sound name.
   * ducks is the level the active ducks ask for (1 = not lowered), read at once even while a fade is still ramping or the audio clock does not run (headless page).
   * filters is the lowest active low-pass cutoff Hz per bus ({} when none). active is the voices playing a node now, cap the most that may (the preset's audioVoices share of 64),
   * virtual the far or squeezed-out loops that play no node and keep their place.
   * reverb (only once reverb() was called): its targets, `place` while an ambience rule sets wet, `built` once audio unlocked.
   * @returns {{ running: boolean, state: string | null, levels: Record<string, number>, ducks: Record<string, number>, filters: Record<string, number>, voices: Record<string, number>, active: number, virtual: number, cap: number, reverb?: { wet: number, decay: number, size: number, sends: Record<string, number>, place?: number, built: boolean } }}
   * @example engine.audio.duck({ music: 0.3 }); engine.audio.info.ducks.music   // 0.3
   */
  get info() { const out = audioInfo(this); out.filters = this._filterTargets(); return out; }

  /**
   * Synth building block: a burst of filtered noise (footsteps, shutter, rain). dur seconds, freq Hz, vol 0-1; out: the node to
   * connect to (a synth's `out`), else the named bus
   * @param {{ dur?: number, type?: string, freq?: number, vol?: number, bus?: string, out?: any, rate?: number, delay?: number }} [opts]
   * @returns {void}
  */
  playNoise(opts = {}) { synthNoise(this, opts); }
  /**
   * Synth building block: a short tone (bird call, notification). freq/to Hz, dur seconds, pan -1..1; out as in playNoise
   * @param {{ freq?: number, to?: number | null, dur?: number, vol?: number, type?: string, bus?: string, out?: any, delay?: number, pan?: number }} [opts]
   * @returns {void}
   * @example engine.audio.playTone({ freq: 660, to: 880, dur: 0.15, bus: 'ui' });
  */
  playTone(opts = {}) { synthTone(this, opts); }

  // ---------- audio files ----------
  /**
   * Download and decode an audio file, as an engine.loading task: a path or a sound name from an asset pack (manifest sounds), so sounds entries and music
   * tracks may name assets instead of paths. engine.assets caches it: short effects stay; long sounds go with assets.release / trim or over a memory budget, and load again on next use
   * @param {string} url  a file path or an asset pack sound name
   * @returns {Promise<any>}
   */
  load(url) { return loadSound(this, url); }
  /**
   * Play an audio file by path (no sounds entry needed); resolves to a SoundHandle once the file is decoded
   * @param {string} url
   * @param {{ bus?: string, volume?: number, loop?: boolean, fadeIn?: number, pitch?: number, at?: any }} [opts]
   * @returns {Promise<SoundHandle | null>} null without Web Audio, past the voice cap, or for a loop whose playthrough ended (new game, load) before the file decoded; called before the first click it still resolves and the sound starts once audio unlocks
   * @example const h = await engine.audio.play('/sfx/door.ogg', { bus: 'ui' }); h.stop({ fade: 0.5 });
  */
  play(url, opts = {}) { return playFile(this, url, opts, true); }
}

export const handRolled = [{ kind: 'audio', docRef: 'recipes/12-audio.md §2', seen: 'an AudioContext / Audio element of its own', use: 'engine.audio: procedural synths in assets.manifest({ sounds: { hit: (a, p, out) => dur } }), WebAudio nodes through engine.audio.addNode("sfx", ctx => node), or play(url) — all follow settings volume', code: /\bnew\s+(?:window\.)?(?:AudioContext|webkitAudioContext)\b|\bnew\s+Audio\s*\(/ },
  // Writing into the live config skips the content pack; taking master apart skips the chain the engine relinks when a node is added or a bus changes
  { kind: 'sounds', docRef: 'recipes/12-audio.md §8', seen: 'a sound written straight into audio.config.sounds', use: "createEngine({ audio: { sounds } }) or a content pack's sounds section: engine.audio reads them once, with voices and distance", code: /\bconfig\??\.sounds\s*(?:\[|=(?!=))|\bObject\.assign\(\s*[\w.?]*config\??\.sounds\b/ },
  { kind: 'audiochain', docRef: 'recipes/12-audio.md §2', seen: 'master taken apart and rewired by hand', use: 'engine.audio.addNode(bus, ctx => node): the engine puts your node in the chain and relinks it when buses change', code: /\bmaster\??\.disconnect\s*\(/ },
  { kind: 'synthSfx', layer: 'optional-preset', docRef: 'recipes/12-audio.md §11', seen: 'a raw WebAudio oscillator synthesizing sound effects by hand', use: '@threedog/synth (synthSfx / registerSfx / createFootstepSynth): preset PCM SFX, physical footsteps and adaptive music sharing engine.audio', quiet: /\b(?:synthSfx|registerSfx|registerDefaultSfx|createFootstepSynth|createWeatherAmbience|createAdaptiveMusic)\b/, quietRaw: /@threedog\/synth\b/, code: /\.createOscillator\s*\(/ },
];
