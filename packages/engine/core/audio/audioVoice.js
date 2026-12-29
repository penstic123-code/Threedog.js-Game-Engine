import { ownedResult } from '../base/ownedResult.js';
// One playing sound (a "voice") of engine.audio.sfx / play: source -> voice gain -> [panner] -> bus.
// Split out of Audio.js so the bus / config side and the per-sound side each stay small enough to read in one go.
// Randomness here (variant pick, jitter) only changes what is heard, never gameplay, so it uses Math.random and carries // presentation.
import * as THREE from 'three/webgpu';
import { xzOf } from '../base/math.js';
import { warnOnce, fmt } from '../base/validate.js';
import { readParams, keysSchema } from '../base/params.js';
import { codedError } from '../base/errorHints.js';
import { isObject } from '../base/util.js';

// The optional rig service supplies split-screen and blended listeners.
// An audio-only host still has a world-space output camera.
/** @internal */
export function listenersOf(audio) {
  const { cameras, camera } = audio.engine;
  if (cameras) return cameras._listeners();
  const ears = audio._cameraEars ??= [{ position: new THREE.Vector3(), quaternion: new THREE.Quaternion() }];
  camera.getWorldPosition(ears[0].position);
  camera.getWorldQuaternion(ears[0].quaternion);
  return ears;
}

const SFX_KEYS = ['volume', 'pitch', 'at', 'bus', 'loop', 'params', 'fadeIn'];
const jit = (v, j) => v * (1 + (Math.random() * 2 - 1) * (j || 0));   // presentation
const SOUND_KEYS = ['src', 'params', 'bus', 'volume', 'pitch', 'jitter', 'cooldown', 'voices', 'loop', 'distance'];
// a sound handle's fade / stop take options like music.play / stop (one call shape for every audio verb)
const FADE_PARAMS = { to: { type: 'number', min: 0, desc: 'target volume 0-1' }, seconds: { type: 'number', default: 0.5, min: 0, desc: 'fade length in seconds' } };
const STOP_PARAMS = { fade: { type: 'number', default: 0.05, min: 0, desc: 'fade-out in seconds (0 = at once)' } };
const SYNTH_GONE = "audio.sounds.{name}: {what} is gone. A synth is an asset now: register the function in assets.manifest({ sounds: { {src}: fn } }) "
  + "(engine modules' footstep / shutter / ambience synths are already registered under their names) and write {name}: {fix}";

const _v = new THREE.Vector3(), _q = new THREE.Quaternion();
/** Metres at full volume unless a sound's `distance.ref` says otherwise (the top-down rig puts its listener this high above the ground) */
export const REF_DISTANCE = 2;

/**
 * Normalize a sounds rule: string / string[] / { src, ... } -> { src, ... }; no src = the asset of the rule's own name. The old synth forms throw
 * with the fix: one way to say where a sound comes from (the manifest), so a rule never names a synth by another route. @internal
 */
export function soundDef(name, v) {
  if (v == null) return null;
  if (v === 'synth') throw codedError('audio-synth-gone', fmt(SYNTH_GONE, { name, what: "'synth'", src: name, fix: `'${name}' (or {} with volume, bus...)` }));
  if (isObject(v) && 'synth' in v) throw codedError('audio-synth-gone',
    fmt(SYNTH_GONE, { name, what: '{ synth }', src: v.synth, fix: `{ src: '${v.synth}', params, ... }` }));
  if (typeof v === 'string' || Array.isArray(v)) return { src: v };
  return v.src == null ? { ...v, src: name } : v;
}

/** The synth behind a sound asset name: { fn, params, bus, builtIn } for a manifest sound whose value is a function, else null (a file or unknown) @internal */
function synthOf(audio, src) {
  const a = typeof src === 'string' ? audio.engine.assets.entries.get(src) : null;
  return a?.type === 'sound' && a.opts.build ? { fn: a.opts.build, params: a.opts.params || {}, bus: a.opts.bus, builtIn: !!a.builtIn } : null;
}

/** The rule for a name: its audio.sounds entry, else the asset pack sound of that name; null = silent (a built-in synth the game did not ask for) */
function resolveDef(audio, name) {
  const def = soundDef(name, audio.config.sounds[name]);
  if (def) { readParams(`audio.sounds.${name}`, keysSchema(SOUND_KEYS), def); return def; }
  const asset = audio.engine.assets.entries.get(name);
  if (asset?.type === 'sound' && asset.named) return asset.builtIn ? null : { src: name };   // built-in synths stay silent until a rule names them
  warnOnce(`audio.playSfx('${name}'): no sound named ${name}. Register it in an asset pack (engine.assets.manifest({ sounds: { ${name}: '/sfx/${name}.ogg' } }), `
    + `or a synth function), and add a rule to audio.sounds for how it plays (a content pack's audio.sounds or createEngine({ audio: { sounds } }))`);
  return null;
}

/** Pick a variant at random, never the same one twice in a row (a repeated footstep or gunshot sounds mechanical) */
function pickVariant(list, last) {
  if (!Array.isArray(list)) return [list, 0];
  if (list.length < 2) return [list[0], 0];
  let i = Math.floor(Math.random() * (list.length - (last >= 0 ? 1 : 0)));   // presentation
  if (last >= 0 && i >= last) i++;
  return [list[i], i];
}

/** Where a voice sits: a world position ({ x, y, z } / [x, y, z] / Vector3) or an Object3D it follows every frame */
function readPosition(at, out = _v) {
  if (at.isObject3D) return at.getWorldPosition(out);
  if (Array.isArray(at)) return out.set(at[0], at[1] ?? 0, at[2] ?? 0);
  if (at.y === undefined) { const [x, z] = xzOf(at); return out.set(x, 0, z); }
  return out.set(at.x, at.y, at.z);
}
/** Voices playing at once on the top preset: each preset's `audioVoices` share (render/graphics.js) of it is the cap (low 32, medium 48, high 64) */
export const VOICE_CAP_TOP = 64;
/** The longest glide a frame's position change gets: after a hitch the sound still catches up in a tenth of a second instead of drifting behind for the whole hitch */
const MAX_GLIDE = 0.1;

/** A playing sound. engine.audio.sfx / play return one; the game keeps it to stop, fade or move the sound */
export class SoundHandle {
  /** @internal */
  constructor(audio, name, out, at, distance = {}) {
    const ctx = audio.ctx;
    /** @internal */ this.audio = audio;
    /** Sound name (sfx) or file path (play) */
    this.name = name;
    /** The voice's GainNode (volume of this one sound) @type {any} */
    this.gain = ctx.createGain();
    /** The PannerNode of a positional sound, else null @type {any} */
    this.panner = null;
    /** The AudioBufferSourceNode once a file started (null for synths and while loading) @type {any} */
    this.source = null;
    /** @internal */ this.endsAt = Infinity;
    /** @internal */ this.loop = null;   // a synth loop's { stop(t) }
    /** @internal */ this.follow = null;
    /** @internal a looping sound file (not a synth): the only voice that can be virtual */ this._fileLoop = false;
    /** @internal no node plays (see _wantsVirtual) */ this._virtual = false;
    /** @internal squeezed out by the voice cap (audio._balance) */ this._shed = false;
    /** @internal squared distance to the nearest listener: the voice cap sheds the farthest voice first (0 for a sound that has no place) */ this._dist = 0;
    /** @internal the file, its pitch, and where in it (seconds) the sound was at audio-clock time _t0: a loop's place later is _off + (now - _t0) * _pitch */
    this._buf = null; this._pitch = 1; this._off = 0; this._t0 = 0;
    if (at) {
      const p = this.panner = ctx.createPanner();
      // 'linear' is the model whose gain really reaches 0 at maxDistance ('inverse' ignores it); rolloff above 1 would go negative, so it stops at 1
      p.panningModel = 'equalpower'; p.distanceModel = 'linear';
      p.refDistance = distance.ref ?? REF_DISTANCE; p.maxDistance = distance.max ?? 60; p.rolloffFactor = Math.min(1, distance.rolloff ?? 1);
      this.gain.connect(p).connect(out);
      /** @internal world position of the voice (setPosition / follow) */ this.pos = new THREE.Vector3();
      /** @internal out of every listener's range: the gain is cut off from the panner (no node work for a voice nobody can hear) */ this._cut = false;
      /** @internal the next placement jumps instead of gliding: the first one, and the first one after a cut (the old position says nothing about where the sound is now) */ this._snap = true;
      this.setPosition(at);
      this._place(listenersOf(audio));   // placed before the first sample, not a frame later
      audio._spatial.add(this);
    } else this.gain.connect(out);
  }
  // Virtual voices: a file loop that cannot be heard (out of every listener's range, or squeezed out by the voice cap) plays no node but its place in the file goes on,
  // so it joins again where it would be. One-shots and synth loops cannot do that: they are stopped when squeezed out, and only cut from the panner when out of range
  /** @internal true when this voice should play no node now */
  _wantsVirtual() { return this._fileLoop && !this._stopped && (this._cut || this._shed); }
  /** @internal bring the voice's node state in line with _wantsVirtual: stop the node, or start it again at the place in the file the voice has reached */
  _syncVirtual() {
    const want = this._wantsVirtual(), ctx = this.audio.ctx;
    if (want === this._virtual || !ctx) return;
    this._virtual = want;
    if (want) { const src = this.source; if (src) { try { src.stop(); } catch { /* already ended */ } releaseSource(this, src); } return; }
    if (!this._buf) return;   // the file is still loading: attachSource starts it
    this._off = this._offsetNow(); this._t0 = ctx.currentTime;
    startNode(this, ctx, this._off);
  }
  /** @internal seconds into the file a file loop is at now, whether its node plays or not */
  _offsetNow() {
    const dur = this._buf?.duration || this.source?.buffer?.duration;
    return dur ? (this._off + (this.audio.ctx.currentTime - this._t0) * this._pitch) % dur : 0;
  }
  /** Still sounding (not stopped and not finished)? @returns {boolean} */
  get playing() { return !this._stopped && this.audio.ctx != null && this.audio.ctx.currentTime < this.endsAt; }
  /**
   * Move a positional sound: a position, or an Object3D to follow every frame (no effect on a non-positional sound)
   * @param {any} at
   * @returns {this}
   */
  setPosition(at) {
    if (!this.panner || !this.audio.ctx) return this;
    this.follow = at?.isObject3D ? at : null;
    this.pos.copy(readPosition(at));
    return this;
  }
  /**
   * @internal Each frame while positional voices exist: write the voice into the nearest listener's own frame (the Web Audio listener stays at the origin), and cut
   * it off from the panner while it is farther than max from every listener. ears: [{ position, quaternion }] from listenersOf(audio).
   * dt: this frame's seconds. The position glides to the new place by the end of the frame (a linear ramp, as three's PositionalAudio does): a jump every frame
   * would make the pan step 30 or 60 times a second and be heard as a zipper
   */
  _place(ears, dt = 0) {
    const n = this.panner, p = this.pos;
    let best = ears[0], bd = Infinity;
    for (const e of ears) { const d = e.position.distanceToSquared(p); if (d < bd) { bd = d; best = e; } }
    if (!best) return;
    const cut = bd > n.maxDistance * n.maxDistance;
    this._dist = bd;
    if (cut !== this._cut) { this._cut = cut; if (cut) safeDisconnect(this.gain, n); else { this.gain.connect(n); this._snap = true; } this._syncVirtual(); }
    if (cut) return;
    const l = _v.copy(p).sub(best.position).applyQuaternion(_q.copy(best.quaternion).invert()), t = this.audio.ctx.currentTime;
    if (!n.positionX) { n.setPosition(l.x, l.y, l.z); return; }   // a context without AudioParam positions can only jump
    const glide = !this._snap && dt > 0, end = t + Math.min(dt, MAX_GLIDE);
    for (const [param, v] of [[n.positionX, l.x], [n.positionY, l.y], [n.positionZ, l.z]]) { if (glide) param.linearRampToValueAtTime(v, end); else param.setValueAtTime(v, t); }
    this._snap = false;
  }
  /**
   * Fade this sound's volume to `to` (0-1) over `seconds` (default 0.5); it keeps playing (use stop to end it). An options object like
   * music.play's: fade(0.2, 1.5) throws in dev
   * @param {{ to: number, seconds?: number }} opts
   * @returns {this}
   * @example h.fade({ to: 0.2, seconds: 1.5 });
   */
  fade(opts) { const o = readParams('sound.fade()', FADE_PARAMS, opts); return this._fade(o.to, o.seconds); }
  /**
   * Stop, fading out over `fade` seconds (default 0.05; 0 = at once). stop(1) throws in dev: stop({ fade: 1 })
   * @param {{ fade?: number }} [opts]
   * @returns {void}
   * @example const h = engine.audio.playSfx('engine-hum', { loop: true }); h.stop({ fade: 1 });
   */
  stop(opts) { this._stop(readParams('sound.stop()', STOP_PARAMS, opts).fade); }
  /** Cancel convention (every handle has remove()): the same as stop() @returns {void} */
  remove() { this._stop(STOP_PARAMS.fade.default); }
  /** @internal the engine's own per-frame fades (ambience) skip the option parse */
  _fade(to, seconds) {
    const ctx = this.audio.ctx; if (!ctx || this._stopped) return this;
    const g = this.gain.gain, t = ctx.currentTime;
    g.cancelScheduledValues(t); g.setValueAtTime(g.value, t); g.linearRampToValueAtTime(to, t + Math.max(0.01, seconds));
    return this;
  }
  /** @internal */
  _stop(fade) {
    this.audio.engine._runtime.release(this);   // a loop the playthrough held ended: nothing left for the scope to stop
    const ctx = this.audio.ctx;
    if (!ctx || this._stopped) return;
    this._fade(0, fade);
    this._stopped = true;
    const end = ctx.currentTime + Math.max(0.01, fade) + 0.05;
    if (fade === 0 && this.source) {
      try { this.source.stop(); } catch { /* already ended: nothing to stop */ }
      releaseSource(this, this.source);
      if (!this.loop) disconnectNodes(this);
    } else if (fade === 0 && !this.source) {
      this.loop?.stop?.(ctx.currentTime);
      disconnectNodes(this);
    } else {
      try { this.source?.stop(end); } catch { /* already ended: nothing to stop */ }
      this.loop?.stop?.(end);
    }
    this.endsAt = Math.min(this.endsAt, end);
    this.audio._spatial.delete(this);
    this.audio._live.delete(this);
    this._buf = null;
    dropVoice(this);
  }
}

/** Remove voice from audio._voices and delete the bucket when empty */
function dropVoice(voice) {
  const list = voice.audio._voices.get(voice.name);
  if (!list) return;
  const i = list.indexOf(voice);
  if (i >= 0) list.splice(i, 1);
  if (!list.length) voice.audio._voices.delete(voice.name);
}

/** Disconnect an AudioNode (or one specific edge when dest is given), ignoring already-disconnected nodes */
export function safeDisconnect(node, dest) {
  if (!node) return;
  try { if (dest !== undefined) node.disconnect(dest); else node.disconnect(); } catch { /* already disconnected */ }
}

/** Disconnect voice gain/panner once no source is driving them */
export function disconnectNodes(voice) {
  safeDisconnect(voice.gain);
  safeDisconnect(voice.panner);
}

/** Disconnect an AudioBufferSourceNode and clear its PCM buffer reference immediately (the voice's own _buf stays: a virtual loop restarts from it) */
function releaseSource(voice, src) {
  if (!src) return;
  src.onended = null;
  safeDisconnect(src);
  try { src.buffer = null; } catch { /* buffer may be locked */ }
  if (voice.source === src) voice.source = null;
}

/** Create and start the node of a file voice at `offset` seconds into the file (a fresh start, or a virtual loop coming back) */
function startNode(voice, ctx, offset) {
  const src = ctx.createBufferSource();
  src.buffer = voice._buf;
  src.loop = voice._fileLoop;
  src.playbackRate.value = voice._pitch;
  src.connect(voice.gain);
  src.onended = () => {
    releaseSource(voice, src);
    disconnectNodes(voice);
    if (!voice._stopped) voice.endsAt = Math.min(voice.endsAt, ctx.currentTime);
    voice.audio._spatial.delete(voice);
    dropVoice(voice);
  };
  src.start(0, offset);
  voice.source = src;
  return src;
}

/** A loaded file for a voice: it starts at once, unless the voice is virtual right now (a far or squeezed-out loop keeps the file and plays no node) */
function attachSource(voice, ctx, buf, loop, pitch) {
  voice._fileLoop = loop && !!buf; voice._buf = buf ?? null; voice._pitch = pitch; voice._off = 0; voice._t0 = ctx.currentTime;
  voice.endsAt = loop ? Infinity : ctx.currentTime + (buf?.duration ?? 0) / pitch;
  if (voice._wantsVirtual()) { voice._virtual = true; return; }
  startNode(voice, ctx, 0);
}

/** Start a synth or file for a voice. Synths get (audio, params, out, voice) and return their length in seconds, or { stop(t) } when looping */
function startSource(audio, voice, def, { pitch, loop, url, synth, params }) {
  const ctx = audio.ctx;
  if (!synth) {
    audio.load(url).then(buf => {   // url: a file, or a sound name from an asset pack (audio.load resolves it)
      if (!buf) { voice.endsAt = 0; voice.failed = true; disconnectNodes(voice); audio._spatial.delete(voice); dropVoice(voice); return; }   // an asset that failed and fell back to silence (engine.loading has the error)
      if (voice._stopped || !audio.ctx) { disconnectNodes(voice); audio._spatial.delete(voice); return; }
      attachSource(voice, ctx, buf, loop, pitch);
    }).catch(err => { voice.endsAt = 0; voice.failed = true; disconnectNodes(voice); audio._spatial.delete(voice); dropVoice(voice); audio._warn(err.message); });   // failed: rule loops (ambience) read it and stop retrying
    return;
  }
  const r = synth.fn(audio, { ...synth.params, ...def.params, ...params, pitch, loop }, voice.gain, voice);
  if (r && typeof r === 'object') voice.loop = r;
  else voice.endsAt = typeof r === 'number' ? ctx.currentTime + r : loop ? Infinity : ctx.currentTime + 1;   // a one-shot synth asked to loop still ends
}

/** Synth building block behind audio.playNoise: a burst of filtered noise */
export function synthNoise(audio, opts) {
  const { dur = 0.1, type = 'bandpass', freq = 1000, vol = 0.2, bus = 'sfx', out, rate = 1, delay = 0 } = opts;
  if (!audio.running) return;
  const ctx = audio.ctx, t0 = ctx.currentTime + delay, src = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
  src.buffer = audio.noise; src.playbackRate.value = rate; f.type = type; f.frequency.value = freq;
  g.gain.setValueAtTime(vol, t0); g.gain.exponentialRampToValueAtTime(0.0005, t0 + dur);
  src.connect(f).connect(g).connect(out ?? audio._bus(bus)); src.start(t0, Math.random()); src.stop(t0 + dur + 0.05);   // presentation
}
/** Synth building block behind audio.tone: a short enveloped tone */
export function synthTone(audio, opts) {
  const { freq = 880, to = null, dur = 0.1, vol = 0.05, type = 'sine', bus = 'sfx', out, delay = 0, pan = 0 } = opts;
  if (!audio.running) return;
  const ctx = audio.ctx, t0 = ctx.currentTime + delay, o = ctx.createOscillator(), g = ctx.createGain(), p = ctx.createStereoPanner();
  o.type = /** @type {any} */ (type); o.frequency.setValueAtTime(freq, t0); if (to) o.frequency.exponentialRampToValueAtTime(to, t0 + dur * 0.9);
  g.gain.setValueAtTime(0, t0); g.gain.linearRampToValueAtTime(vol, t0 + 0.01); g.gain.exponentialRampToValueAtTime(0.0005, t0 + dur);
  p.pan.value = pan;
  o.connect(g).connect(p).connect(out ?? audio._bus(bus)); o.start(t0); o.stop(t0 + dur + 0.02);
}

/** audio.load body: a file sound is an engine.assets entry, by name or by path (a path gets an entry of its own, like a model path), so release, trim and dispose reach it */
export async function loadSound(audio, url) {
  const { assets } = audio.engine, e = assets._resolve(url, 'sound');
  if (e.type !== 'sound') throw codedError('asset-misuse', `audio.load('${url}'): ${url} is registered as a ${e.type}, not a sound. Use a sound entry from assets.manifest({ sounds })`);
  if (e.opts.build) throw codedError('audio-synth-gone', `audio.load('${url}'): ${url} is a synth (a function in the asset pack), not a file: play it with audio.playSfx('${url}')`);
  audio._init();
  if (!audio.ctx && !e.named) throw codedError('audio-unsupported', 'Audio is not supported by this browser; check typeof AudioContext before calling');   // a named sound falls back to silence
  e.usedAt = performance.now();   // presentation: which long sound goes first when memory is over budget (assetEntry.js)
  return assets._fetch(e);
}
/** audio.play body: a file by path or asset name, no sounds entry needed */
export async function playFile(audio, url, opts, game = false) {
  readParams('audio.play()', keysSchema(['bus', 'volume', 'loop', 'fadeIn', 'pitch', 'at']), opts);
  const { bus = 'sfx', volume = 1, loop = false, fadeIn = 0, pitch = 1, at } = opts;
  // create the (suspended) context now: a voice needs one, and without Web Audio there is nothing to play. The sound starts when the first click / key resumes it
  audio._init();
  if (!audio.ctx) return null;   // no Web Audio in this browser: nothing to play (audio.load still throws with the fix)
  // a loop belongs to the playthrough that asked for it, not the one running when the file is decoded: a stand-in joins the scope now, and a state replacement
  // that ends this playthrough during the wait removes it, so the sound never starts (session.js scope; a call in boot joins nothing and plays whenever it loads)
  const S = audio.engine._runtime, pending = { ended: false, follow: at?.isObject3D ? at : null, remove() { this.ended = true; } };
  const joined = game && loop && S.adopt(pending);
  // A parent can be removed before decoding finishes, even within the same playthrough.
  const waiting = pending.follow && (audio._pendingSpatial ??= new Set());
  waiting?.add(pending);
  let buf;
  try { await ownedResult(audio.load(url), () => !pending.ended, value => { buf = value; }); }
  finally { waiting?.delete(pending); if (joined) S.release(pending); }
  const ctx = audio.ctx;
  if (!ctx || pending.ended || !buf) return null;   // disposed, cancelled, or a named file that fell back to silence
  const v = new SoundHandle(audio, url, audio._bus(bus), at);
  v._fileLoop = loop;
  if (!audio._admit(v)) return null;   // the voice cap: a sound this far down the list is not worth a node
  v.gain.gain.value = fadeIn ? 0 : volume;
  if (fadeIn) v._fade(volume, fadeIn);
  attachSource(v, ctx, buf, loop, pitch);
  if (joined) S.adopt(v, true);   // the playthrough that asked is still the one running: the loop stops with it
  return v;
}
/** audio.sfx body: cooldown, voice limit, variant pick, jitter, then start the source */
export function playSound(audio, name, opts, game = false) {
  readParams('audio.playSfx()', keysSchema(SFX_KEYS), opts);
  const def = resolveDef(audio, name);
  if (!def || !audio.running) return null;
  const now = audio.ctx.currentTime, last = audio._last.get(name);
  if (def.cooldown && last && now - last.at < def.cooldown) return null;
  const list = (audio._voices.get(name) || []).filter(v => v.playing);
  if (def.voices && list.length >= def.voices) list.shift()._stop(0.03);
  // one variant, then where it comes from: a manifest synth plays its function, anything else is a file (a path or a manifest file sound)
  const [url, variant] = pickVariant(def.src, last?.variant ?? -1), synth = synthOf(audio, url);
  const bus = audio._bus(opts.bus ?? def.bus ?? synth?.bus ?? 'sfx');
  const v = new SoundHandle(audio, name, bus, opts.at, def.distance);
  const vol = jit((def.volume ?? 1) * (opts.volume ?? 1), def.jitter?.volume), pitch = jit((def.pitch ?? 1) * (opts.pitch ?? 1), def.jitter?.pitch);
  const loop = opts.loop ?? def.loop ?? false;
  v._fileLoop = loop && !synth;
  const attempt = { at: now, variant };
  audio._last.set(name, attempt);
  if (!audio._admit(v)) return null;   // the voice cap: a sound this far down the list is not worth a node
  try {
    v.gain.gain.value = opts.fadeIn ? 0 : vol; if (opts.fadeIn) v._fade(vol, opts.fadeIn);
    startSource(audio, v, def, { pitch, loop, url, synth, params: opts.params });
  } catch (error) {
    if (audio._last.get(name) === attempt) {
      if (last) audio._last.set(name, last); else audio._last.delete(name);
    }
    v._stop(0);
    throw error;
  }
  list.push(v); audio._voices.set(name, list);
  if (game && loop) audio.engine._runtime.adopt(v);   // a loop the game started in play stops with the playthrough (session.js scope); a one-shot ends by itself
  return v;
}
