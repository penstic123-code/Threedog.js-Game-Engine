// Ambience module: a rule table of background sounds. Each rule names a sound from audio.sounds and says when and how loud it plays:
//
//   createEngine({ audio: {
//     sounds: { wind: {}, cave: 'caveDrip', crows: ['crow1', 'crow2'] },   // play rules; the sounds are asset names (files or synths)
//     ambience: [
//       { sound: 'wind', volume: e => 0.1 + (e.audio.value('wind') ?? 0) * 0.1 },   // a loop; volume may be a function of the moment
//       { sound: 'cave', when: { zone: 'cave' }, volume: 0.6, fade: 2 },             // condition keys: zone (triggers), time (calendar), weather, state
//       { sound: 'crows', when: { time: 'day' }, every: [4, 12] },                  // every: a one-shot at random gaps instead of a loop
//     ] } });
// The same rules as data in a content pack (audio: { ambience }): measures instead of functions, e.g.
//   { sound: 'rain', volume: { add: { rain: 0.22 } } }, { sound: 'birds', when: { daylight: { gt: 0.15 } }, every: [2, 7] }
// A rule may set the reverb instead of playing a sound: { reverb: 0.6, when: { zone: 'cave' }, fade: 2 } sets engine.audio.reverb's wet while it
// holds (the highest of those that hold; none: the game's own wet comes back). The same when / volume forms, so places stay data. The game still
// sets the room (engine.audio.reverb({ sends, decay, size })): a rule says how much echo here, not what the room is.
// This module adds the measures nearWater (share of water within 12 m of the listener, 0-1) and altitude (ground height under it, 0 below sea level).
//   engine.use(ambience());          // openWorld() installs it
//
// The engine plays nothing unless a rule asks. Built-in synths (wind, rain, water, birds, crickets) are registered silent and only play
// when the game's audio.sounds names them (wind: {}). A rule that is off fades out and its loop stops, so unused rules cost nothing.
// Timing of one-shots only affects sound (not gameplay), so it uses Math.random and carries // presentation.

import * as THREE from 'three/webgpu';

import { readParams, keysSchema } from '../../core/base/params.js';
import { codedError, coded } from '../../core/base/errorHints.js';
import { warnOnce } from '../../core/base/validate.js';
/** @import { ModuleDef, AmbienceRule } from '../../types/core' */
/** @import { AmbienceOptions } from '../../types/gameplay' */
const RULE_KEYS = ['sound', 'when', 'volume', 'fade', 'every', 'bus', 'reverb', 'filter'];
const FILTER_BUSES = ['sfx', 'ambience', 'music'];
const FILTER_MIN = 80, FILTER_MAX = 20000;
const gap = r => r.every[0] + Math.random() * (r.every[1] - r.every[0]);   // presentation
const isZoneRule = r => r.reverb != null || r.filter != null;
/** A filter is a bus -> Hz table; a number is the same cutoff on every world bus. One shape from here on, so checking and merging each have one loop */
const filterTable = spec => typeof spec === 'number' ? Object.fromEntries(FILTER_BUSES.map(b => [b, spec])) : spec;
function checkFilterSpec(spec) {
  if (typeof spec === 'function') return;
  const table = filterTable(spec);
  if (!table || typeof table !== 'object' || Array.isArray(table) || !Object.keys(table).length)
    throw codedError('audio-option', `ambience rule filter: expected a number (${FILTER_MIN}..${FILTER_MAX} Hz) or bus map, got ${JSON.stringify(spec)}`);
  for (const [b, hz] of Object.entries(table)) {
    if (typeof hz !== 'number' || !Number.isFinite(hz) || hz < FILTER_MIN || hz > FILTER_MAX)
      throw codedError('audio-option', `ambience rule filter${typeof spec === 'number' ? '' : '.' + b}: cutoff must be in ${FILTER_MIN}..${FILTER_MAX} Hz, got ${JSON.stringify(hz)}`);
  }
}
/** Fold one rule's filter table into acc (the lowest cutoff per bus wins); returns this table's lowest cutoff (Infinity when it adds none) */
function mergeFilter(acc, table, levels) {
  let lo = Infinity;
  if (table && typeof table === 'object') {
    for (const [b, raw] of Object.entries(table)) {
      if (b === 'master' || (levels && !(b in levels)) || typeof raw !== 'number' || !Number.isFinite(raw)) continue;
      const hz = Math.max(FILTER_MIN, Math.min(FILTER_MAX, raw));
      if (!(b in acc) || hz < acc[b]) acc[b] = hz;
      if (hz < lo) lo = hz;
    }
  }
  return lo;
}
function sameMap(a, b) {
  if (!a || !b) return a === b;
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) if (a[ka[i]] !== b[ka[i]]) return false;
  return true;
}

function stopSlot(s, fade) {
  s.voice?.stop({ fade });
  if (s.shots) { for (const v of s.shots) v.stop({ fade }); s.shots.clear(); }
  s.voice = null; s.level = 0; s.on = false; s.filter = null; s.offT = 0;
}

/** engine.audio.ambience: the rule table of background sounds */
export class Ambience {
  /** @internal */
  constructor(engine, opts = {}) {
    /** @internal */ this.engine = engine;
    /** @internal */ this.interval = opts.interval ?? 0.25;
    /** @internal */ this._acc = 0;
    /** @internal @type {{ rule: AmbienceRule, voice: any, shots: Set<any> | null, level: number, offT: number, next: number, on?: boolean, filter?: any }[]} */
    this._rules = [];
    /** @internal single active audio.addFilter handle driven by acoustic zone rules */ this._filterHandle = null;
    /** @internal last applied filter target map */ this._filterTarget = null;
    /** @internal last fade used by an active filter rule */ this._filterFade = 1;
    /** Where the sounds are heard from: the local player's body (engine.control.position()), else the camera focus @type {THREE.Vector3} @internal */
    this.position = new THREE.Vector3();
    for (const r of [...(engine.audio.config.ambience || []), ...(opts.rules || [])]) this.add(r);
    /** @internal content pack key -> pack and its prepared slots (a pack loaded again replaces its own rules, never the game's) */
    this._packs = new Map();
  }
  /** @internal a content pack's rules (audio.onPack, wired in install): a pack loaded again replaces its own rules */
  _onPack(key, pack) {
    const previous = this._packs.get(key);
    if (previous?.pack === pack) return;   // loader undo after a rejected replacement
    const slots = pack.ambience.map(rule => this._slot(rule));
    if (previous) this._drop(previous.slots);
    this._rules.push(...slots);
    if (slots.length) this._packs.set(key, { pack, slots }); else this._packs.delete(key);
  }

  /** @internal Prepare every slot before touching the live table or its voices. */
  _slot(rule) {
    readParams('ambience rule', keysSchema(RULE_KEYS), rule);
    if (isZoneRule(rule)) {
      const extra = ['sound', 'volume', 'every', 'bus'].filter(k => k in rule);
      if (extra.length) throw codedError('ambience-rule', `ambience rule: a ${rule.reverb != null ? 'reverb' : 'filter'} rule sets room acoustics and plays no sound, so ${extra.join(' / ')} has no meaning on it. Two rules: { sound: 'drips', when, volume } and { reverb: 0.6, filter: 800, when }`, TypeError);
      if (rule.reverb != null && !this.engine.audio.reverbOn) warnOnce(coded('ambience-rule', "ambience: a reverb rule changes the reverb's wet, but engine.audio.reverb() was never called, so no bus sends into it and nothing echoes. Call engine.audio.reverb({ sends: { sfx: 0.5 } }) first"), 'ambience-reverb-off');
      if (rule.filter != null) checkFilterSpec(rule.filter);
    } else if (typeof rule.sound !== 'string') throw codedError('ambience-rule', `ambience rule needs sound: a name from audio.sounds, got ${JSON.stringify(rule.sound)}. Example: { sound: 'wind', volume: 0.3 }`, TypeError);
    return { rule, shots: rule.every ? new Set() : null, voice: null, level: 0, offT: 0, next: rule.every ? gap(rule) : 0, on: false, filter: null };
  }
  /** @internal */
  _drop(slots) {
    const gone = new Set(slots);
    this._rules = this._rules.filter(s => !gone.has(s));
    for (const s of slots) stopSlot(s, s.rule.fade ?? 1);
    if (slots.some(s => isZoneRule(s.rule))) this._place(slots.at(-1)?.rule.fade ?? 1);
  }

  /**
   * Add one rule; returns a handle whose remove() fades the sound out and drops the rule
   * @param {AmbienceRule} rule
   * @returns {{ remove(): void }}
   * @example const h = engine.audio.ambience.add({ sound: 'storm-wind', when: { weather: 'storm' }, volume: 0.5 });
   */
  add(rule) {
    const slot = this._slot(rule);
    this._rules.push(slot);
    return { remove: () => this._drop([slot]) };
  }
  /**
   * @internal Stop all playing ambience voices and release any active acoustic zone filter / reverb override (session end, dispose). Not public: the rules
   * table is untouched, so the next rule check would start the sounds again; to silence ambience use rules(null) or the ambience bus volume
   * @param {number} [fade] fade-out seconds (0 = at once)
   * @returns {void}
   */
  _stop(fade = 0) {
    for (const s of this._rules) stopSlot(s, fade);
    this.engine.audio.reverbPlace(null, fade);
    if (this._filterHandle) { this._filterHandle.remove(fade); this._filterHandle = null; this._filterTarget = null; }
  }
  /**
   * Replace the whole rule table (null or [] = silence)
   * @param {AmbienceRule[] | null} list
   * @returns {this}
   */
  rules(list) {
    const slots = (list ?? []).map(rule => this._slot(rule));
    for (const s of this._rules) stopSlot(s, s.rule.fade ?? 1);
    this._rules = slots;
    this._packs.clear();
    this._place(1);
    return this;
  }
  /**
   * How much of the ground within `radius` meters of the listener is water (0-1), sampled at 6 points: for a water rule's volume
   * @param {number} [radius]
   * @returns {number}
   * @example { sound: 'river', volume: (e, a) => a.nearWater(20) * 0.12 }   // in data: volume: { add: { nearWater: 0.12 } } (12 m)
   */
  nearWater(radius = 12) {
    const e = this.engine, p = this.position; let n = 0;
    for (let ang = 0; ang < 6.28; ang += 1.05) {
      const x = p.x + Math.cos(ang) * radius, z = p.z + Math.sin(ang) * radius;
      if (e.ground.height(x, z, p.y) < e.ground.water(x, z, p.y)) n += 1 / 6;
    }
    return n;
  }
  /**
   * What each rule is doing (debug, tests): sound name, whether its condition holds, its current target volume
   * @returns {{ sound: string, on: boolean, volume: number }[]}
   * @internal a debug readout the engine tests read; games react to their own rules instead
   */
  get info() { return this._rules.map(s => ({ sound: s.rule.sound ?? (s.rule.reverb != null ? 'reverb' : 'filter'), on: isZoneRule(s.rule) ? !!s.on : s.level > 0, volume: +s.level.toFixed(3) })); }

  /**
   * Per-frame update: checks the rules every `interval` seconds and fades sounds toward their targets
   * @param {number} dt
   * @returns {void}
   * @internal
   */
  update(dt) {
    const e = this.engine, a = e.audio;
    if (!this._rules.length) return;
    if (!a.running && !this._rules.some(s => isZoneRule(s.rule))) return;
    if ((this._acc += dt) < this.interval) return;
    dt = this._acc; this._acc = 0;
    this._listen();
    for (const s of this._rules) {
      if (!a.running && !isZoneRule(s.rule)) continue;
      this._step(s, dt);
    }
    this._place();
  }
  /** @internal Aggregate active acoustic zone rules: highest reverb wet and lowest low-pass filter Hz per bus */
  _place(fade) {
    let best = null, filterLo = Infinity, filterFade = 1;
    const agg = {};
    for (const s of this._rules) {
      if (!s.on) continue;
      if (s.rule.reverb != null && (!best || s.level > best.level)) best = s;
      if (s.filter != null) {
        const lo = mergeFilter(agg, s.filter, this.engine.audio.levels);
        if (lo < filterLo) { filterLo = lo; filterFade = s.rule.fade ?? 1; }
      }
    }
    if (best) this._reverbFade = best.rule.fade ?? 1;
    this.engine.audio.reverbPlace(best ? Math.min(1, best.level) : null, fade ?? (best ? best.rule.fade : this._reverbFade) ?? 1);
    if (Object.keys(agg).length) {
      const f = fade ?? filterFade;
      this._filterFade = f;
      if (!this._filterHandle) { this._filterHandle = this.engine.audio.addFilter(agg, { fade: f }); this._filterTarget = agg; }
      else if (!sameMap(this._filterTarget, agg)) { this._filterHandle.set(agg, f); this._filterTarget = agg; }
    } else if (this._filterHandle) {
      this._filterHandle.remove(fade ?? this._filterFade ?? 1);
      this._filterHandle = null;
      this._filterTarget = null;
    }
  }
  /** @internal Refresh this.position from the listener (player, else the camera focus). The measures call it too: music rules read them while ambience may have no rules (then update() returns early and never moves the position) */
  _listen() { const p = this.engine.control?.position() ?? this.engine.view.focus; return this.position.set(p.x, p.y ?? 0, p.z); }
  /** @internal */
  _step(s, dt) {
    const r = s.rule, a = this.engine.audio, fade = r.fade ?? 1;
    if (s.failed) return;   // its file failed to load: retrying every check would refetch it ~4 times a second forever. Reloading the rules (rules(), a pack loaded again, a page reload) tries again
    if (isZoneRule(r)) {
      s.on = a.matches(r.when, this);
      s.level = s.on && r.reverb != null ? Math.max(0, a.volumeOf(r.reverb, this)) : 0;
      s.filter = s.on && r.filter != null ? filterTable(typeof r.filter === 'function' ? r.filter(this.engine, this) : r.filter) : null;
      return;
    }   // a place's acoustics: _place picks highest reverb and lowest filter Hz
    if (s.shots) for (const v of s.shots) {
      if (v.failed) s.failed = true;
      if (!v.playing) s.shots.delete(v);
    }
    if (s.failed || s.voice?.failed) { s.failed = true; stopSlot(s, fade); warnOnce(coded('asset-load', `[threedog] ambience: sound '${r.sound}' failed to load, its rule stays silent until the rules are loaded again. Fix the file path / asset name in audio.sounds`)); return; }
    const on = a.matches(r.when, this);
    s.level = on ? Math.max(0, a.volumeOf(r.volume, this)) : 0;
    if (r.every && !s.voice?.loop) {
      if ((s.next -= dt) > 0) return;
      s.next = gap(r);
      if (s.level > 0) {
        const v = a.playSfxOwn(r.sound, { bus: r.bus ?? 'ambience', volume: s.level, loop: false });
        if (v?.loop) s.voice = v;   // a synth may return a continuous source even for a one-shot
        else if (v) s.shots.add(v);
      }
      return;
    }
    if (s.level > 0.001) {
      s.offT = 0;
      if (!s.voice?.playing) s.voice = a.playSfxOwn(r.sound, { bus: r.bus ?? 'ambience', loop: true, volume: 0 });
      s.voice?._fade(s.level, fade);   // every check: the internal form skips the option parse
    } else if (s.voice) {
      if (s.offT === 0) s.voice._fade(0, fade);
      if ((s.offT += dt) > fade) { s.voice.stop({ fade: 0 }); s.voice = null; s.offT = 0; }   // faded out: stop the loop so an idle rule costs nothing
    }
  }
}

// ---------- built-in synths (sound assets, silent until the game's audio.sounds names them, e.g. wind: {}) ----------
/** A filtered noise loop with an optional slow wobble on its level (wind gusts) */
function noiseLoop(audio, out, filters, wobble = 0) {
  const ctx = audio.ctx, src = ctx.createBufferSource(), mix = ctx.createGain(), nodes = [src];
  src.buffer = audio.noise; src.loop = true; src.playbackRate.value = 0.5 + Math.random() * 0.5;   // presentation
  for (const [type, freq, q, vol = 1] of filters) {
    const f = ctx.createBiquadFilter(), g = ctx.createGain(); f.type = type; f.frequency.value = freq; f.Q.value = q; g.gain.value = vol;
    src.connect(f).connect(g).connect(mix);
  }
  if (wobble) {   // two slow oscillators on the level: gusting without per-frame work
    for (const hz of [0.37, 0.13]) { const o = ctx.createOscillator(), d = ctx.createGain(); o.frequency.value = hz; d.gain.value = wobble / 2; o.connect(d).connect(mix.gain); o.start(); nodes.push(o); }
    mix.gain.value = 1 - wobble / 2;
  }
  mix.connect(out); src.start(0, Math.random());   // presentation
  return { stop: t => { for (const n of nodes) n.stop(t); } };
}
const SYNTHS = {
  wind: (a, p, out) => noiseLoop(a, out, [['bandpass', p.freq ?? 330, 0.6]], p.gust ?? 0.3),
  rain: (a, p, out) => noiseLoop(a, out, [['highpass', 1800, 0.3], ['lowpass', 500, 0.5, 0.8]]),
  water: (a, p, out) => noiseLoop(a, out, [['lowpass', p.freq ?? 700, 1]]),
  birds: (a, p, out) => {   // p.range: [low, high] Hz of the chirps; p.pitch is the sfx pitch multiplier every synth gets
    const [lo, hi] = p.range ?? [2200, 4000], base = (lo + Math.random() * (hi - lo)) * (p.pitch ?? 1), notes = 2 + Math.floor(Math.random() * 4), pan = Math.random() * 2 - 1;   // presentation
    let t = 0;
    for (let i = 0; i < notes; i++) { a.playTone({ freq: base * (1 + Math.random() * 0.3), to: base * (0.7 + Math.random() * 0.6), dur: 0.08, vol: p.volume ?? 0.04, delay: t, pan, out }); t += 0.09 + Math.random() * 0.06; }   // presentation
    return t + 0.1;
  },
  crickets: (a, p, out) => {   // p.freq: chirp Hz (default 4300); p.pitch is the sfx pitch multiplier (~1), like birds
    const pan = Math.random() * 2 - 1;   // presentation
    for (let i = 0; i < 3; i++) a.playTone({ freq: ((p.freq ?? 4300) + Math.random() * 200) * (p.pitch ?? 1), dur: 0.035, vol: p.volume ?? 0.02, delay: i * 0.05, pan, out });   // presentation
    return 0.2;
  },
};

const AMBIENCE_PARAMS = keysSchema(['rules', 'interval']);

/**
 * Ambience -> engine.audio.ambience. Rules come from createEngine({ audio: { ambience: [...] } }) plus opts.rules
 * @param {AmbienceOptions} [opts]
 * @returns {ModuleDef<Ambience>}
 * @example engine.use(ambience({ rules: [{ sound: 'hum', when: { zone: 'lab' }, volume: 0.4 }] }));
 */
export function ambience(opts = {}) {
  readParams('ambience', AMBIENCE_PARAMS, opts);
  let a = null;
  return { name: 'ambience', requires: ['@audio'], skipKind: 'none', type: 'picture', mount: 'audio.ambience', params: AMBIENCE_PARAMS, options: opts, label: 'Ambience', stage: 'late',
    install(e, ctx) { e.i18n.set({ 'zh-CN': { 'module.ambience': '环境音' }, en: { 'module.ambience': 'ambience' } });
      ctx.assets.builtInSounds(SYNTHS, { bus: 'ambience' });   // sound assets wind / rain / water / birds / crickets, silent until audio.sounds names them
      a = new Ambience(e, opts);
      ctx.track(e.audio.onPack((key, pack) => a._onPack(key, pack)));
      // measures for data rules (content packs hold no functions). Each reads the listener position itself: music rules call them too,
      // and ambience refreshes this.position only while it has rules of its own
      ctx.track(e.audio.measure('nearWater', () => { a._listen(); return a.nearWater(12); }));
      ctx.track(e.audio.measure('altitude', () => { const p = a._listen(); return Math.max(0, e.ground.height(p.x, p.z, p.y)); }));
      return a;
    },
    frame(dt) { a.update(dt); },
    sessionEnd() { a._stop(0); },
    dispose() { a._stop(0); a.rules(null); },   // its loops and acoustic zone filters would linger with nobody left to release them
    // "is the rain sound on here" without listening: the rules whose condition holds now, with their target volume; failed = files that did not load
    describe() {
      const on = a.info.filter(r => r.on).map(r => ({ sound: r.sound, volume: r.volume })), failed = a._rules.filter(s => s.failed).map(s => s.rule.sound);
      // audio starts only after a real click or key press (browser rule): until then `on` is empty everywhere, which is not "no rule matches here"
      const locked = a._rules.length > 0 && !a.engine.audio.running;
      return { rules: a._rules.length, on, ...(failed.length ? { failed } : {}), ...(locked ? { audioLocked: 'audio starts after a real click or key press; a bridge page has none, so `on` stays empty here whatever the position' } : {}) };
    } };
}

export const handRolled = 'none: sounds by place are data, and a hand-made version has no one shape in code';
