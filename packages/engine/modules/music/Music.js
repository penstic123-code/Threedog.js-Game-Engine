// Background music module: tracks on the "music" bus, cross-faded; chosen by a small rule list; optional stems that follow an intensity value.
//
//   engine.use(music({ tracks: {
//     explore: '/music/explore.ogg',
//     combat: { url: '/music/combat-base.ogg', stems: [{ url: '/music/combat-drums.ogg', at: [0.3, 0.7] }, { url: '/music/combat-brass.ogg', at: [0.7, 1] }] },
//     win: { url: '/music/win.ogg', loop: false },
//   } }));
//   engine.audio.music.play('explore')          // 2 s cross-fade by default; play('explore', { fade: 0 }) cuts at once
//   engine.audio.music.intensity = 0.8          // stems fade in as it rises through their `at` range (0-1)
//   engine.audio.music.playStinger('win')           // a short piece over the music; the music dips under it
//   engine.audio.music.stop({ fade: 3 })        // fade out over 3 s
// A track may be made by the game's own nodes instead of a file: { generate({ ctx, output, start, end }) { ...; return { stop(at) {} }; } } (recipes/12 §4a);
// it goes through the same play / rules / fade / duck / stinger as a file track.
//
// Rules (checked about once a second; the highest-priority match wins; a new result must hold `hold` seconds before switching):
//   engine.audio.music.rules([
//     { track: 'combat',  when: { state: 'combat' }, priority: 10 },   // engine.audio.state = 'combat' (the game sets it)
//     { track: 'cave',    when: { zone: 'cave' }, priority: 5 },        // condition keys: state, zone (triggers), time (calendar), weather
//     { track: 'night',   when: { time: 'night' }, priority: 2 },
//     { track: 'explore', priority: 0 },                                // no when = always: the fallback
//     { track: null,      when: e => e.dialogue?.active, priority: 20 },  // a function works too; track: null = silence
//   ], { hold: 2, fade: 3 });
//   engine.audio.music.override('boss')    // pick by hand, pausing the rules; override(false) is silence by hand; const h = override('boss'); h.remove() hands control back. play() / stop() while rules are on do the same (with no handle)
// Tracks and rules may also come from createEngine({ audio: { music: { tracks, rules, fade } } }). Ducking is engine.audio.duck({ music: 0.3 });
// music({ duckDialogue: 0.35 }) does that during dialogue (off by default: whether dialogue lowers the music is the game's call). Before the first click play()
// is remembered and starts once audio is usable.
//
// Events: music:change { from, to }, music:stinger { name, played } (played false: the call was made but audio was not running, nothing sounded)

import { warnMissing, warnOnce } from '../../core/base/validate.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { pickTrack, evaluateRules } from './rules.js';
import { codedError, coded } from '../../core/base/errorHints.js';
const STOP_KEYS = ['fade'], PLAY_KEYS = ['fade', 'force'], STINGER_KEYS = ['duck', 'volume'];   // module constants: keysSchema caches by the array object
/** @import { ModuleDef } from '../../types/core' */
/** @import { MusicTrack, MusicRule, MusicOptions } from '../../types/gameplay' */

const DEFAULTS = { fade: 2, duckDialogue: false, duckFade: 0.4, hold: 2, interval: 1 };
const RULE_KEYS = ['track', 'when', 'priority'];
const stemLevel = (st, x) => { const [lo, hi] = st.at ?? [0, 1]; return (st.volume ?? 1) * Math.min(1, Math.max(0, hi > lo ? (x - lo) / (hi - lo) : +(x >= lo))); };

/** engine.audio.music */
export class Music {
  /** @internal track: the module's ctx.track, so its listeners leave with the module */
  constructor(engine, opts, track) {
    /** @internal */ this.engine = engine;
    const st = readParams('createEngine({ audio: { music } })', MUSIC_PARAMS, engine.audio.config.music);   // core keeps this table for music() and does not read it, so its spelling is checked here
    /** @internal */ this.opts = { ...st, ...opts };
    /** Registered tracks @type {Map<string, Exclude<MusicTrack, string>>} */
    this.tracks = new Map();
    this._defineAll(st.tracks || {});
    this._defineAll(opts.tracks || {});
    /** @internal stingers sounding now (their handles), and the round they belong to: _endStingers starts a new one, and a stinger file of an older round that loads after must not start */
    this._stingers = new Map(); this._stingerRound = 0;
    /** Name of the track playing (or wanted) @type {string | null} @internal */
    this.current = null;
    /** 0-1: how loud each stem of the playing track is (see the stems `at` range); fades in about half a second @type {number} */
    this.intensity = 0;
    /** @internal */ this.playing = null;          // { name, gain, srcs, stems: [{ def, gain }], token }
    /** @internal */ this.pending = null;          // { name, fade } remembered while audio is still locked
    /** @internal */ this._token = 0;
    /** @internal */ this._rules = null;
    /** @internal */ this._ruleOpts = {};
    /** @internal */ this._candidate = undefined;
    /** @internal */ this._candidateT = 0;
    /** @internal */ this._ruleT = 0;
    /** @internal */ this._override = undefined;
    /** @internal who holds the override: the token of the live override() handle, null for one with no handle (play under rules, a loaded save) */ this._overrideBy = null;
    /** @internal */ this._duck = null;
    /** @internal */ this._lastIntensity = -1;
    /** @internal the game's own rules (rules() / options) and each content pack's: the rule list is both, the game's first */
    this._base = null;
    /** @internal */ this._packRules = new Map();
    const rules = opts.rules ?? st.rules;
    if (rules) this.rules(rules);
    // content packs (audio: { music: { tracks, rules } }): tracks by name, rules appended; a pack loaded again replaces its own rules
    // (createEngine({ audio: { music: { tracks } } }) names are checked by engine.audio.contentPack; music({ tracks }) ones here)
    const code = new Set(Object.keys(opts.tracks || {}));
    track(engine.audio.onPack((key, pack) => {
      for (const name of Object.keys(pack.music.tracks)) if (code.has(name)) throw codedError('music-track', `music track '${name}' is defined both in music({ tracks }) `
        + `and in content ${pack.from}. One name, one place: keep it in one of them [audio-name-clash]`);
      this._defineAll(pack.music.tracks);
      this._packRules.set(key, { from: pack.from, rules: pack.music.rules });
      this._setRules();
    }));
    // Duck the music bus during dialogue only when the game asks: music({ duckDialogue: 0.35 }) (0-1 multiplier; false / 1 = no duck)
    if (this.opts.duckDialogue !== false && this.opts.duckDialogue != null && this.opts.duckDialogue < 1) {
      track(engine.events.on('dialogue:start', () => { this._duck?.remove(); this._duck = engine.audio.duck({ music: this.opts.duckDialogue }, { fade: this.opts.duckFade }); }));
      track(engine.events.on('dialogue:end', () => { this._duck?.remove(this.opts.duckFade * 2); this._duck = null; }));
    }
  }

  /**
   * Define a track: a url, { url, volume, loop, stems }, or { generate } (your own Web Audio nodes). The same name again replaces it
   * @example engine.audio.music.define('town', '/music/town.ogg')
   * @param {string} name
   * @param {MusicTrack} track
   * @returns {{ name: string, remove(): void }} remove() takes the track out again
   */
  define(name, track) {
    const tr = typeof track === 'string' ? { url: track } : { ...track };
    const file = tr.url != null || tr.stems?.length;
    if (tr.generate != null && (file || typeof tr.generate !== 'function')) throw codedError('music-track', `music track '${name}': generate is a function and replaces url / stems, give one of them`, TypeError);
    if (!file && tr.generate == null) throw codedError('music-track', `music track '${name}' needs url, stems or generate, e.g. { url: '/music/${name}.ogg' }`, TypeError);
    this.tracks.set(name, tr);
    return { name, remove: () => { if (this.tracks.get(name) === tr) this.tracks.delete(name); } };
  }
  /** @internal */
  _defineAll(map) { for (const [name, track] of Object.entries(map)) this.define(name, track); }
  /** Auto track rules are in use @experimental @internal */
  get ruled() { return !!this._rules; }
  /**
   * State (for debugging and tests): gain is the playing track's fade level, stems each stem's level
   * @returns {{ current: string | null, playing: string | null, pending: string | null, override: string | null, intensity: number, gain: number, stems:
   * number[] }}
   */
  get state() {
    const p = this.playing;
    return { current: this.current, playing: p?.name ?? null, pending: this.pending?.name ?? null, override: typeof this._override === 'string' ? this._override : null, intensity: this.intensity,
      gain: p ? +p.gain.gain.value.toFixed(3) : 0, stems: p ? p.stems.map(s => +s.gain.gain.value.toFixed(3)) : [] };
  }

  // ---------- playback ----------
  /**
   * Play a track (cross-fade over fade seconds). Does nothing if it is already playing; force replays it. While track rules are on this is an
   * override(name) (the rules pause, with a [music-rules-override] note): the rules own the track otherwise
   * @param {string | null} name
   * @param {{ fade?: number, force?: boolean }} [opts]
   * @returns {void}
   */
  play(name, opts = {}) {
    const { fade = this.opts.fade, force = false } = readParams('music.play()', keysSchema(PLAY_KEYS), opts);
    if (name == null) return this.stop({ fade });
    if (this.tracks.has(name)) this._byHand(name, `play('${name}')`);
    this._play(name, { fade, force });
  }
  /** @internal The rules are on and the game picks a track itself: that is an override, said once, so a track never gets switched back by the rules behind the game's back */
  _byHand(name, what) {
    if (!this._rules) return;
    if (this._override === undefined) warnOnce(coded('music-rules-override', `[threedog] music.${what} while music rules are on: it works as music.override(), the rules stay paused (override(name) and remove() on its handle hands them back). Use override() to say so`));
    this._override = name; this._overrideBy = null;
  }
  /** @internal The track switch itself (rules, override, flow and the save part come here; play() is the game's entry) */
  _play(name, { fade = this.opts.fade, force = false } = {}) {
    if (name == null) return this._stop({ fade });
    const tr = this.tracks.get(name);
    if (!tr) { warnMissing('track', name, [...this.tracks.keys()]); return; }
    if (!force && this.current === name && (this.playing?.name === name || this.pending?.name === name)) return;
    const from = this.current;
    const token = ++this._token;
    this.current = name;
    if (from !== name) this.engine.events.emit('music:change', { from, to: name });
    if (token !== this._token) return;   // the listener chose another track or stopped playback
    const audio = this.engine.audio;
    if (!audio.running || !this._ensureOutput()) { this.pending = { name, fade }; return; }   // cannot sound yet: remember it
    this.pending = null;
    this._fadeOutCurrent(fade);
    const ctx = audio.ctx, g = ctx.createGain(), vol = tr.volume ?? 1;
    g.gain.setValueAtTime(fade > 0 ? 0 : vol, ctx.currentTime);
    g.connect(this.output);
    const stems = (tr.stems || []).map(def => { const sg = ctx.createGain(); sg.gain.value = stemLevel(def, this.intensity); sg.connect(g); return { def, gain: sg }; });
    const slot = { name, gain: g, srcs: [], stems, token };
    this.playing = slot;
    const parts = [...(tr.url != null ? [{ url: tr.url, out: g }] : []), ...stems.map(s => ({ url: s.def.url, out: s.gain }))];
    // all parts decode first, then start on the same audio-clock instant: stems only line up if they begin together
    Promise.all(parts.map(p => audio.load(p.url))).then(bufs => {
      if (this._token !== token || this.playing !== slot) { g.disconnect(); return; }   // another track was chosen while loading
      const t = ctx.currentTime + 0.02, loop = tr.loop !== false;
      bufs.forEach((buf, i) => { const src = ctx.createBufferSource(); src.buffer = buf; src.loop = loop; src.connect(parts[i].out); src.start(t); slot.srcs.push(src); });
      if (tr.generate) { const gen = this._generate(tr, ctx, g, t); slot.srcs.push(gen.src); slot.stop = gen.stop; }   // a throw lands in the catch below, like a file that fails to decode
      if (fade > 0) { g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vol, t + fade); }
      if (slot.srcs[0]) slot.srcs[0].onended = () => this._ended(slot);   // a looping source ends only when a fade stops it
    }).catch(err => { g.disconnect(); warnOnce(err.message); if (this.playing === slot) this.playing = null; });   // a missing file is said once; the game goes on silent
  }
  /**
   * Fade out and stop (fade over fade seconds; default the music({ fade }) option). An options object like play's: stop(3) throws in dev. While track rules are on it is
   * an override too: silence until an override's handle is removed
   * @param {{ fade?: number }} [opts]
   * @returns {void}
   */
  stop(opts = {}) {
    const { fade = this.opts.fade } = readParams('music.stop()', keysSchema(STOP_KEYS), opts);
    this._byHand(false, 'stop()');
    this._stop({ fade });
  }
  /**
   * @internal A scene transition fades the music out without taking it from the track rules or from a hold on the track. Returns the resume to call after the swap:
   * it brings the previous track back unless something already plays (a new track) or the rules will pick one. It goes through _play, so the hold stays as it was
   * @param {number} fade
   * @returns {() => void}
   */
  fadeForTransition(fade) {
    const prev = this.current;
    this._stop({ fade });
    return () => { if (prev && !this.current && !(this._rules && this._override === undefined)) this._play(prev); };
  }
  /** @internal The fade-out itself, without the rules pausing (for the rules, a track change, the end of a playthrough) */
  _stop({ fade = this.opts.fade } = {}) {
    const from = this.current;
    this.pending = null; this.current = null; this._token++;
    this._fadeOutCurrent(fade);
    if (from) this.engine.events.emit('music:change', { from, to: null });
  }
  /** @internal */
  _fadeOutCurrent(fade) {
    const p = this.playing; this.playing = null;
    if (!p) return;
    const ctx = this.engine.audio.ctx;
    if (!ctx) return;
    const t = ctx.currentTime, f = Math.max(0.02, fade);
    p.gain.gain.cancelScheduledValues(t);
    p.gain.gain.setValueAtTime(p.gain.gain.value, t);
    p.gain.gain.linearRampToValueAtTime(0, t + f);
    p.stop?.(t + f);   // a generated track's own nodes end with the fade; its marker source below frees the track
    for (const s of p.srcs) { try { s.stop(t + f + 0.05); } catch { /* already stopped */ } }
    if (p.srcs[0]) p.srcs[0].onended = () => this._ended(p);   // free the nodes once the fade has really ended
  }
  /**
   * @internal Start a generated track: the game's generate() gets the track's gain node. A silent ConstantSource on that node stands for the track
   * (srcs[0]): its `ended` is the one end every track has (fade done, or end() called), so generated tracks need no second lifetime path and no timer
   */
  _generate(tr, ctx, g, start) {
    const src = ctx.createConstantSource(); src.offset.value = 0; src.connect(g);
    const res = tr.generate({ ctx, output: g, start, end: () => src.stop() });
    src.start(start);
    return { src, stop: res?.stop?.bind(res) };
  }
  /** @internal The one end of a track's nodes, natural or faded (a fade-out already took it off `playing`): free them, and if it is still the playing one, say the music ended */
  _ended(slot) {
    slot.gain.disconnect();
    if (this.playing !== slot) return;
    this.playing = null; const from = this.current; this.current = null;
    this.engine.events.emit('music:change', { from, to: null });
  }
  /** @internal the module goes: stop the background, every stinger, and refuse the ones still loading */
  _close() {
    this._stop({ fade: 0 }); this._endStingers(); this._duck?.remove(0); this.output?.disconnect();
  }
  /**
   * @internal The end of a playthrough and of the module: every stinger stops, a file still loading will not start, and the background gets its full level back
   * (a stinger's dip is scheduled on the audio clock, so it would outlast the stinger and lower the next playthrough's music)
   */
  _endStingers() {
    this._stingerRound++;
    for (const h of [...this._stingers.keys()]) h.remove();
    this._stingers.clear();
    const g = this.output?.gain, ctx = this.engine.audio.ctx;
    if (g && ctx) { g.cancelScheduledValues(ctx.currentTime); g.setValueAtTime(1, ctx.currentTime); }
  }
  /** @internal the background bed: tracks connect here, then to the music bus; a stinger dips this node, never the bus (it plays on the bus itself) */
  _ensureOutput() {
    const a = this.engine.audio;
    if (this.output) return true;
    if (!a.ctx) return false;
    /** @internal */ this.output = a.ctx.createGain();
    this.output.connect(a.buses.music);
    return true;
  }

  /**
   * Layer a one-shot piece (victory, discovered place...); the background dips to `duck` while it plays
   * @param {string} name
   * @param {{ duck?: number, volume?: number }} [opts]
   * @returns {void}
   */
  playStinger(name, opts = {}) {
    const { duck = 0.5, volume } = readParams('music.playStinger()', keysSchema(STINGER_KEYS), opts);
    const tr = this.tracks.get(name);
    if (!tr) { warnMissing('track', name, [...this.tracks.keys()]); return; }
    const a = this.engine.audio;
    // the record comes first: a headless page or a locked audio context plays nothing, but the call still happened and a test must be able to see it (played: false)
    const live = a.running && this._ensureOutput();
    this.engine.events.emit('music:stinger', { name, played: !!live });
    if (!live) return;                                         // a one-shot piece is not worth queueing
    if (tr.generate) return this._generatedStinger(tr, volume ?? tr.volume ?? 1, duck);
    const round = this._stingerRound;
    a.play(tr.url, { bus: 'music', volume: volume ?? tr.volume ?? 1 }).then(h => {
      if (!h) return;
      if (round !== this._stingerRound) { h.remove(); return; }   // the file loaded after its playthrough or the module ended
      const ended = this._trackStinger(h, duck);
      h.source.addEventListener?.('ended', ended, { once: true });
    }).catch(err => warnOnce(err.message));
  }

  /** @internal a stinger made by generate(): same dip as a file's, but its length is unknown, so the background comes back when the piece ends */
  _generatedStinger(tr, volume, duck) {
    const a = this.engine.audio, ctx = a.ctx, g = ctx.createGain(), t = ctx.currentTime;
    g.gain.value = volume; g.connect(a.buses.music);
    const gen = this._generate(tr, ctx, g, t + 0.02);
    const h = { remove: () => { gen.stop?.(ctx.currentTime); gen.src.stop(); } };
    const ended = this._trackStinger(h, duck);
    gen.src.onended = () => { g.disconnect(); ended(); };
  }

  /** @internal The strongest live dip owns the background gain, independent of completion order. */
  _trackStinger(h, duck) {
    const level = () => Math.min(1, ...this._stingers.values());
    const adjust = before => {
      const next = level();
      if (before === next) return;
      const g = this.output.gain, t = this.engine.audio.ctx.currentTime;
      g.cancelScheduledValues(t); g.setValueAtTime(g.value, t);
      g.linearRampToValueAtTime(next, t + (next < before ? 0.15 : 0.3));
    };
    const before = level();
    this._stingers.set(h, duck);
    adjust(before);
    return () => {
      const previous = level();
      if (this._stingers.delete(h)) adjust(previous);
    };
  }

  // ---------- rules ----------
  /**
   * Set the auto track rules (null turns them off). opts: hold how many seconds a new result must be stable before switching, fade switch fade seconds,
   * interval check interval
   * @param {MusicRule[] | null} list
   * @param {{ hold?: number, fade?: number, interval?: number }} [opts]
   * @returns {this}
   */
  rules(list, opts = {}) {
    readParams('music.rules()', keysSchema(['hold', 'fade', 'interval']), opts);
    this._base = list ? [...list] : null;
    this._ruleOpts = opts;
    this._setRules();
    return this;
  }
  /** @internal the live rule list: the game's rules, then every content pack's (null = no rules at all) */
  _setRules() {
    for (const r of this._base || []) readParams('music.rules() rule', keysSchema(RULE_KEYS), r);
    // a pack's rule names its pack in the message, so a typo points at the right data file
    for (const p of this._packRules.values()) for (const r of p.rules) readParams(`content ${p.from} audio.music.rules rule`, keysSchema(RULE_KEYS), r);
    const all = [...(this._base || []), ...[...this._packRules.values()].flatMap(p => p.rules)];
    this._rules = all.length || this._base ? all : null;
    this._candidate = undefined; this._candidateT = 0; this._ruleT = 0;
    if (this._rules) this._evaluate(true);
  }
  /**
   * Pick a track by hand, pausing the rules; override(false) is silence by hand. The handle's remove() hands control back to the rules
   * (a later override replaces this one, and the older handle then does nothing)
   * @param {string | false} name
   * @param {{ fade?: number, force?: boolean }} [opts]
   * @returns {{ remove(): void }}
   */
  override(name, opts) { return this._takeOverride(name, opts, {}); }
  /** @internal flow's music of a state: an override a live state holds, so it is not part of a save (the state is entered again on load) */
  holdForState(name) { return this._takeOverride(name, undefined, { live: true }); }
  _takeOverride(name, opts, mine) {
    const { fade = this.opts.fade, force = false } = readParams('music.override()', keysSchema(PLAY_KEYS), opts ?? {});
    this._override = name; this._overrideBy = mine; this._play(name === false ? null : name, { fade, force });
    return { remove: () => { if (this._overrideBy !== mine) return; this._override = undefined; this._overrideBy = null; if (this._rules) this._evaluate(true); } };
  }
  /**
   * Which track the current rules would pick (without switching)
   * @returns {string | null | undefined}
   * @internal
   */
  pick() { return pickTrack(this); }
  /** @internal */
  _evaluate(immediate = false) { return evaluateRules(this, immediate); }
  /**
   * @internal the 'music' save part: a hand-picked track and the intensity are playthrough state, so a new game starts with the rules in charge
   * and a load picks up the save's (an override kept across playthroughs would stop the rules for good)
   */
  _load(d) {
    this.intensity = Number.isFinite(d?.intensity) ? d.intensity : 0;
    const saved = typeof d?.override === 'string' || d?.override === false ? d.override : undefined;
    // the state's own music (flow) is not in a save: with no hand-picked track in it, the live state's track plays on
    if (saved === undefined && this._overrideBy?.live) return;
    this._override = saved; this._overrideBy = null;
    this._candidate = undefined; this._candidateT = 0; this._ruleT = 0;
    if (this._override !== undefined) this._play(this._override === false ? null : this._override);
    else if (this._rules) this._evaluate(true);
  }
  /**
   * Per-frame update (plays queued tracks, follows intensity, picks tracks by rules; the module calls it every frame)
   * @param {number} dt
   * @returns {void}
   * @internal
   */
  frame(dt) {
    // Once audio is usable, play the queued track
    if (this.pending && this.engine.audio.running) { const p = this.pending; this.pending = null; this._play(p.name, { fade: p.fade, force: true }); }
    if (this.playing?.stems.length && this.intensity !== this._lastIntensity) {
      this._lastIntensity = this.intensity;
      const t = this.engine.audio.ctx.currentTime;
      for (const s of this.playing.stems) s.gain.gain.setTargetAtTime(stemLevel(s.def, this.intensity), t, 0.15);
    }
    if (!this._rules) return;
    const iv = this._ruleOpts.interval ?? this.opts.interval;
    if (this._candidate !== undefined) this._candidateT += dt;
    if ((this._ruleT -= dt) > 0) return;
    this._ruleT = iv;
    this._evaluate(false);
  }
}

const MUSIC_PARAMS = keysSchema(['tracks', 'rules', ...Object.keys(DEFAULTS)], DEFAULTS);

/**
 * Background music -> engine.audio.music. tracks; rules; fade: default fade seconds (2); duckDialogue: duck the music bus to this level during dialogue (default
 * false = off; e.g. 0.35); duckFade; hold: rule debounce seconds (2)
 * @param {MusicOptions} [opts]
 * @returns {ModuleDef<Music>}
 * @example engine.use(music({ tracks: { explore: '/music/explore.ogg' }, rules: [{ track: 'explore' }] }));
 */
export function music(opts = {}) {
  readParams('music', MUSIC_PARAMS, opts);
  let m = null;
  return {
    name: 'music', requires: ['@audio'], skipKind: 'none', type: 'picture', mount: 'audio.music', params: MUSIC_PARAMS, options: opts, label: 'Music', optional: ['dialogue'], stage: 'audio',
    install(e, ctx) { e.i18n.set({ 'zh-CN': { 'module.music': '音乐' }, en: { 'module.music': 'music' } });
      m = new Music(e, opts, ctx.track);
      ctx.saves?.define('music', { scope: 'local', initial: { override: null, intensity: 0 }, notAtomic: 'sound, which an atomic op leaves alone: side effects go in after', save: () => ({ override: m._overrideBy?.live ? null : m._override ?? null, intensity: m.intensity }), load: d => m._load(d) });
      return m;
    },
    frame(dt) { m.frame(dt); },
    sessionEnd() { m._stop({ fade: 0 }); m._endStingers(); },   // a playthrough ends: its music and stingers stop at once
    dispose() { m._close(); },   // nothing would stop a looping track once the module is gone
    // the same state the tests read (music.state) plus why nothing may sound: audio still locked (ready false, the track waits in pending), rules on, ducked by dialogue
    describe() { return { ...m.state, ready: m.engine.audio.running, ruled: m.ruled, ducked: !!m._duck, tracks: m.tracks.size }; },
  };
}

export const handRolled = 'none: a song by hand is the audio hint already';
