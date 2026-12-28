// Pure-JS deterministic ZzFX v1.4.0 procedural SFX synthesis and engine.audio registration.
// Algorithm adapted from ZzFX v1.4.0 (MIT License, Copyright Frank Force) with deterministic Mulberry32 PRNG,
// NaN/clipping guards, and strict single-AudioContext compliance (never constructs a standalone AudioContext).
import {
  DEFAULT_SAMPLE_RATE,
  assertNotDisposed,
  clampFinite,
  clampSampleRate,
  createAudioBufferFromSamples,
  createRng,
  ensureAudioContext,
  hashString,
  isAudioContextLike,
  normalizeOpts,
  resolveAudioTarget,
  resolveBusNode,
  safeDisconnect,
  safeStop,
} from './common.js';

const PARAM_NAMES = Object.freeze([
  'volume', 'randomness', 'frequency', 'attack', 'sustain', 'release',
  'shape', 'shapeCurve', 'slide', 'deltaSlide', 'pitchJump', 'pitchJumpTime',
  'repeatTime', 'noise', 'modulation', 'bitCrush', 'delay', 'sustainVolume',
  'decay', 'tremolo', 'filter',
]);

const PARAM_DEFAULTS = Object.freeze([
  1, 0.05, 220, 0, 0, 0.1,
  0, 1, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 1,
  0, 0, 0,
]);

/**
 * 12 curated game-ready ZzFX 21-parameter SFX presets.
 * Tuple order matches ZzFX v1.4.0:
 * [volume, randomness, frequency, attack, sustain, release, shape, shapeCurve,
 *  slide, deltaSlide, pitchJump, pitchJumpTime, repeatTime, noise, modulation,
 *  bitCrush, delay, sustainVolume, decay, tremolo, filter]
 */
export const SFX_PRESETS = Object.freeze({
  jump: Object.freeze([0.9, 0.04, 240, 0.01, 0.06, 0.14, 1, 1.2, 6.5, 0, 90, 0.04, 0, 0, 0, 0, 0, 0.8, 0.02, 0, 0]),
  hit: Object.freeze([1.0, 0.06, 150, 0.005, 0.02, 0.11, 3, 1.8, -4.5, 0, 0, 0, 0, 0.9, 0, 0.25, 0, 0.65, 0.02, 0, 0]),
  coin: Object.freeze([0.85, 0.02, 987, 0.005, 0.04, 0.22, 0, 1.0, 0, 0, 330, 0.06, 0, 0, 0, 0, 0.04, 0.75, 0.02, 0, 0]),
  explosion: Object.freeze([1.0, 0.08, 92, 0.01, 0.14, 0.42, 4, 1.6, -1.2, -0.1, 0, 0, 0, 1.4, 0.1, 0.4, 0.06, 0.6, 0.08, 0.15, 700]),
  uiClick: Object.freeze([0.75, 0.01, 760, 0.002, 0.008, 0.035, 0, 1.0, 2.0, 0, 120, 0.01, 0, 0, 0, 0, 0, 0.7, 0.005, 0, 0]),
  laser: Object.freeze([0.85, 0.04, 920, 0.004, 0.04, 0.16, 2, 1.1, -18, 0.4, 0, 0, 0, 0.08, 0, 0.1, 0, 0.75, 0.02, 0, 0]),
  pickup: Object.freeze([0.85, 0.03, 520, 0.008, 0.05, 0.18, 1, 1.0, 3.0, 0, 220, 0.05, 0.07, 0, 0, 0, 0.03, 0.8, 0.02, 0, 0]),
  powerup: Object.freeze([0.9, 0.03, 330, 0.015, 0.12, 0.3, 1, 1.15, 4.2, 0.15, 165, 0.08, 0.09, 0, 0, 0, 0.05, 0.85, 0.04, 0.25, 0]),
  hurt: Object.freeze([0.95, 0.06, 260, 0.005, 0.04, 0.18, 2, 2.1, -6.0, -0.3, -70, 0.05, 0, 0.45, 0.3, 0.2, 0, 0.65, 0.03, 0, 0]),
  step: Object.freeze([0.65, 0.06, 130, 0.004, 0.012, 0.055, 4, 1.2, -2.5, 0, 0, 0, 0, 0.55, 0, 0, 0, 0.5, 0.01, 0, 950]),
  blip: Object.freeze([0.8, 0.02, 620, 0.003, 0.025, 0.06, 5, 0.5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.8, 0.01, 0, 0]),
  swoosh: Object.freeze([0.8, 0.05, 280, 0.04, 0.06, 0.2, 4, 1.0, 5.5, -0.6, 0, 0, 0, 1.2, 0, 0, 0.02, 0.65, 0.03, 0, 1400]),
});

/**
 * List all built-in procedural SFX preset names.
 * @returns {string[]}
 */
export function listSfxPresets() {
  return Object.keys(SFX_PRESETS);
}

/**
 * Resolve a preset name, ZzFX parameter array, or parameter object into a 21-slot ZzFX tuple.
 * @param {string | number[] | Record<string, any>} presetOrParams
 * @param {Record<string, any>} [opts]
 * @returns {number[]}
 */
function resolveSfxTuple(presetOrParams, opts = {}) {
  let base = null;
  if (typeof presetOrParams === 'string') {
    if (!Object.prototype.hasOwnProperty.call(SFX_PRESETS, presetOrParams)) {
      throw new RangeError(`Unknown SFX preset '${presetOrParams}'. Available presets: ${Object.keys(SFX_PRESETS).join(', ')}`);
    }
    base = SFX_PRESETS[presetOrParams].slice();
  } else if (Array.isArray(presetOrParams)) {
    base = new Array(PARAM_DEFAULTS.length);
    for (let i = 0; i < PARAM_DEFAULTS.length; i++) {
      const v = presetOrParams[i];
      base[i] = typeof v === 'number' && Number.isFinite(v) ? v : PARAM_DEFAULTS[i];
    }
  } else if (presetOrParams && typeof presetOrParams === 'object') {
    if (typeof presetOrParams.preset === 'string') {
      base = resolveSfxTuple(presetOrParams.preset);
    } else {
      base = PARAM_DEFAULTS.slice();
    }
    for (let i = 0; i < PARAM_NAMES.length; i++) {
      const k = PARAM_NAMES[i];
      if (typeof presetOrParams[k] === 'number' && Number.isFinite(presetOrParams[k])) {
        base[i] = presetOrParams[k];
      }
    }
  } else {
    throw new TypeError('synthSfx expects a preset name, ZzFX parameter array, or parameter object');
  }

  // Apply explicit option overrides cleanly.
  for (let i = 0; i < PARAM_NAMES.length; i++) {
    const k = PARAM_NAMES[i];
    if (typeof opts[k] === 'number' && Number.isFinite(opts[k])) {
      base[i] = opts[k];
    }
  }
  return base;
}

/**
 * Synthesize deterministic mono PCM samples using the ZzFX v1.4.0 synthesis model.
 * Works identically in headless Node.js and browsers with zero AudioContext allocation and zero Math.random().
 * @param {string | number[] | Record<string, any>} presetOrParams
 * @param {Record<string, any> | null} [opts]
 * @returns {{ samples: Float32Array, sampleRate: number, duration: number }}
 */
export function synthSfxSamples(presetOrParams, opts = {}) {
  const o = normalizeOpts(opts);
  const tuple = resolveSfxTuple(presetOrParams, o);
  const sampleRate = clampSampleRate(o.sampleRate, DEFAULT_SAMPLE_RATE);
  const volumeScale = clampFinite(o.volumeScale, 0, 4, 1);
  const pitchScale = clampFinite(o.pitch, 0.125, 8, 1);
  const maxDuration = clampFinite(o.maxDuration, 0.05, 30, 10);

  let [
    volume, randomness, frequency, attack, sustain, release,
    shape, shapeCurve, slide, deltaSlide, pitchJump, pitchJumpTime,
    repeatTime, noise, modulation, bitCrush, delay, sustainVolume,
    decay, tremolo, filter,
  ] = tuple;

  volume = clampFinite(volume * volumeScale, 0, 4, 1);
  randomness = clampFinite(randomness, 0, 2, 0.05);
  frequency = clampFinite(frequency * pitchScale, 1, sampleRate * 0.45, 220);
  attack = clampFinite(attack, 0, 10, 0);
  sustain = clampFinite(sustain, 0, 10, 0);
  release = clampFinite(release, 0, 10, 0.1);
  shape = Math.round(clampFinite(shape, 0, 5, 0));
  shapeCurve = clampFinite(shapeCurve, 0.01, 10, 1);
  sustainVolume = clampFinite(sustainVolume, 0, 2, 1);
  decay = clampFinite(decay, 0, 10, 0);
  delay = clampFinite(delay, 0, 5, 0);
  tremolo = clampFinite(tremolo, 0, 1, 0);
  bitCrush = clampFinite(bitCrush, 0, 10, 0);
  noise = clampFinite(noise, 0, 10, 0);

  const defaultSeed = typeof presetOrParams === 'string'
    ? hashString(`sfx:${presetOrParams}`)
    : hashString(tuple.map(n => n.toFixed(4)).join(','));
  const seed = typeof o.seed === 'number' && Number.isFinite(o.seed) ? o.seed : defaultSeed;
  const rng = createRng(seed);

  const PI2 = Math.PI * 2;
  const abs = Math.abs;
  const sign = v => (v < 0 ? -1 : 1);

  let startSlide = (slide *= (500 * PI2) / sampleRate / sampleRate);
  let startFrequency = (frequency *= (1 + randomness * 2 * rng() - randomness) * PI2 / sampleRate);
  let modOffset = 0;
  let repeat = 0;
  let crush = 0;
  let jump = 1;
  let t = 0;
  let s = 0;
  let f = 0;

  // Biquad LP/HP filter coefficients (clamped away from Nyquist for numerical stability).
  const safeFilter = Math.abs(filter) > 0
    ? sign(filter) * Math.min(abs(filter), sampleRate * 0.22)
    : 0;
  const quality = 2;
  const w = (PI2 * abs(safeFilter) * 2) / sampleRate;
  const cos = Math.cos(w);
  const alpha = Math.sin(w) / (2 * quality);
  const a0 = 1 + alpha;
  const a1 = (-2 * cos) / a0;
  const a2 = (1 - alpha) / a0;
  const b0 = (1 + sign(safeFilter) * cos) / (2 * a0);
  const b1 = -(sign(safeFilter) + cos) / a0;
  const b2 = b0;
  let x2 = 0;
  let x1 = 0;
  let y2 = 0;
  let y1 = 0;

  const minAttack = 9;
  const attackSamples = attack * sampleRate || minAttack;
  const decaySamples = decay * sampleRate;
  const sustainSamples = sustain * sampleRate;
  const releaseSamples = release * sampleRate;
  const delaySamples = delay * sampleRate;
  deltaSlide *= (500 * PI2) / (sampleRate ** 3);
  modulation *= PI2 / sampleRate;
  pitchJump *= PI2 / sampleRate;
  pitchJumpTime *= sampleRate;
  const repeatSamples = (repeatTime * sampleRate) | 0;

  const maxLength = Math.max(1, Math.round(maxDuration * sampleRate));
  const rawLength = (attackSamples + decaySamples + sustainSamples + releaseSamples + delaySamples) | 0;
  const length = Math.max(1, Math.min(maxLength, rawLength));
  const samples = new Float32Array(length);

  if (volume <= 0) {
    return { samples, sampleRate, duration: length / sampleRate };
  }

  const crushStep = (bitCrush * 100) | 0;
  const invVolume = 1 / volume;

  for (let i = 0; i < length; i++) {
    if (!crushStep || !(++crush % crushStep)) {
      if (shape === 0) {
        s = Math.sin(t);
      } else if (shape === 1) {
        s = 1 - 4 * abs(Math.round(t / PI2) - t / PI2);
      } else if (shape === 2) {
        s = 1 - (((2 * t) / PI2) % 2 + 2) % 2;
      } else if (shape === 3) {
        const tn = Math.tan(t);
        s = Number.isFinite(tn) ? Math.max(-1, Math.min(1, tn)) : sign(Math.sin(t));
      } else if (shape === 4) {
        s = Math.sin(t * t * t);
      } else {
        s = ((t / PI2) % 1 + 1) % 1 < shapeCurve / 2 ? 1 : -1;
      }

      const env = i < attackSamples
        ? i / attackSamples
        : i < attackSamples + decaySamples
          ? 1 - ((i - attackSamples) / Math.max(1, decaySamples)) * (1 - sustainVolume)
          : i < attackSamples + decaySamples + sustainSamples
            ? sustainVolume
            : i < length - delaySamples
              ? ((length - i - delaySamples) / Math.max(1, releaseSamples)) * sustainVolume
              : 0;

      const trem = repeatSamples
        ? 1 - tremolo + tremolo * Math.sin((PI2 * i) / repeatSamples)
        : 1;

      const shaped = shape > 4 ? s : sign(s) * (abs(s) ** shapeCurve);
      s = trem * shaped * env;

      if (delaySamples > 0) {
        const delayedIdx = (i - delaySamples) | 0;
        const delayed = delayedIdx >= 0 && delayedIdx < i
          ? (i < length - delaySamples ? 1 : (length - i) / Math.max(1, delaySamples)) * (samples[delayedIdx] * 0.5 * invVolume)
          : 0;
        s = s * 0.5 + delayed;
      }

      if (safeFilter) {
        const inputSample = s;
        const prevX1 = x1;
        const prevY1 = y1;
        s = b2 * x2 + b1 * prevX1 + b0 * inputSample - a2 * y2 - a1 * prevY1;
        x2 = prevX1;
        x1 = inputSample;
        y2 = prevY1;
        y1 = s;
      }
    }

    const out = s * volume;
    samples[i] = Number.isFinite(out) ? Math.max(-1, Math.min(1, out)) : 0;

    f = (frequency += slide += deltaSlide) * Math.cos(modulation * modOffset++);
    t += f + f * noise * (((i * i * PI2) % 2) - 1);

    if (jump && ++jump > pitchJumpTime) {
      frequency += pitchJump;
      startFrequency += pitchJump;
      jump = 0;
    }

    if (repeatSamples && !(++repeat % repeatSamples)) {
      frequency = startFrequency;
      slide = startSlide;
      jump ||= 1;
    }
  }

  return {
    samples,
    sampleRate,
    duration: length / sampleRate,
  };
}

/**
 * Synthesize a procedural SFX directly into an AudioBuffer on an existing AudioContext (from engine.audio).
 * NEVER creates a new AudioContext.
 * @param {string | number[] | Record<string, any>} presetOrParams
 * @param {any} [opts] AudioContext, engine, engine.audio, or options object with { context?, engine?, audio?, sampleRate?, seed?, pitch?, volumeScale? }
 * @returns {AudioBuffer}
 */
export function synthSfx(presetOrParams, opts = {}) {
  const raw = normalizeOpts(opts);
  const direct = isAudioContextLike(opts) || 'buses' in raw || typeof raw._init === 'function' || typeof raw.playSfx === 'function' || ('audio' in raw && 'phase' in raw);
  const o = direct ? {} : raw;
  const target = direct ? opts : (o.context ?? o.ctx ?? o.engine ?? o.audio ?? null);
  const ctx = ensureAudioContext(target, { initIfNeeded: true });
  if (!ctx) {
    throw new Error('synthSfx() requires an existing AudioContext or engine with engine.audio (never creates a second AudioContext)');
  }
  const sampleRate = clampSampleRate(o.sampleRate ?? ctx.sampleRate, DEFAULT_SAMPLE_RATE);
  const { samples } = synthSfxSamples(presetOrParams, { ...o, sampleRate });
  return createAudioBufferFromSamples(ctx, samples, sampleRate);
}

/**
 * Synthesize and register one or more procedural SFX with engine.audio (via engine.assets.manifest when present)
 * so sounds play through engine.audio's single AudioContext, buses, voice cap, and DSP chain.
 * @param {any} engine
 * @param {Record<string, string | number[] | Record<string, any>>} entries
 * @param {Record<string, any> | null} [opts]
 */
function registerSfxMap(engine, entries, opts = {}) {
  const o = normalizeOpts(opts);
  const target = resolveAudioTarget(engine);
  if (!target.audio) {
    throw new TypeError('registerSfx() requires an engine (with engine.audio) or an Audio instance');
  }
  const bus = typeof o.bus === 'string' && o.bus ? o.bus : 'sfx';
  const manifestName = typeof o.manifestName === 'string' && o.manifestName ? o.manifestName : 'threedog-synth-sfx';

  // Validate and pre-synthesize all entries up front before mutating engine state (atomic rollback on invalid input).
  const compiled = new Map();
  const names = Object.keys(entries);
  if (!names.length) {
    throw new RangeError('registerSfx() requires at least one sound name');
  }

  for (let idx = 0; idx < names.length; idx++) {
    const soundName = names[idx];
    if (typeof soundName !== 'string' || !soundName.trim()) {
      throw new TypeError('SFX sound name must be a non-empty string');
    }
    const spec = entries[soundName];
    const entrySeed = typeof o.seed === 'number' && Number.isFinite(o.seed)
      ? o.seed + idx * 101
      : hashString(`registerSfx:${soundName}`);
    const pcm = synthSfxSamples(spec, {
      ...o,
      seed: entrySeed,
      sampleRate: o.sampleRate ?? target.audio.ctx?.sampleRate ?? DEFAULT_SAMPLE_RATE,
    });
    compiled.set(soundName, {
      pcm,
      spec,
      seed: entrySeed,
      buffers: new WeakMap(),
    });
  }

  const activeSources = new Set();
  const registeredBuilds = new Map();
  let disposed = false;

  const getOrBuildBuffer = (soundName, ctx) => {
    const item = compiled.get(soundName);
    if (!item || !ctx) return null;
    let buf = item.buffers.get(ctx);
    if (!buf) {
      const ctxRate = clampSampleRate(ctx.sampleRate, item.pcm.sampleRate);
      const pcm = ctxRate === item.pcm.sampleRate
        ? item.pcm
        : synthSfxSamples(item.spec, { ...o, seed: item.seed, sampleRate: ctxRate });
      buf = createAudioBufferFromSamples(ctx, pcm.samples, pcm.sampleRate);
      item.buffers.set(ctx, buf);
    }
    return buf;
  };

  const trackSource = (src, gainNode, voice = null) => {
    const rec = { src, gainNode, voice };
    activeSources.add(rec);
    src.onended = () => {
      activeSources.delete(rec);
      safeDisconnect(src);
      safeDisconnect(gainNode);
    };
    return rec;
  };

  const cleanupManifest = () => {
    const assetsEntries = target.engine?.assets?.entries;
    if (assetsEntries && typeof assetsEntries.get === 'function') {
      for (const [soundName, buildFn] of registeredBuilds) {
        const cur = assetsEntries.get(soundName);
        if (cur?.opts?.build === buildFn) {
          assetsEntries.delete(soundName);
        }
      }
    }
    registeredBuilds.clear();
  };

  // Register synth sound entries with engine.assets.manifest when available, with rollback on failure.
  if (target.engine?.assets && typeof target.engine.assets.manifest === 'function') {
    const soundFns = {};
    for (const soundName of names) {
      const buildFn = (audio, params = {}, out, voice) => {
        if (disposed) return 0;
        const ctx = audio?.ctx;
        if (!ctx) return 0;
        const buf = getOrBuildBuffer(soundName, ctx);
        if (!buf) return 0;
        const pitch = clampFinite(params.pitch, 0.125, 8, 1);
        const loop = Boolean(params.loop);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.loop = loop;
        if (src.playbackRate) src.playbackRate.value = pitch;
        src.connect(out ?? resolveBusNode(audio, bus));
        const rec = trackSource(src, null, voice);
        src.start(0);
        if (loop) {
          return {
            stop(at) {
              safeStop(src, at);
              if (at == null || at <= ctx.currentTime) {
                activeSources.delete(rec);
                safeDisconnect(src);
              }
            },
          };
        }
        return (buf.duration || itemDuration(compiled.get(soundName))) / pitch;
      };
      registeredBuilds.set(soundName, buildFn);
      soundFns[soundName] = { build: buildFn, bus };
    }
    try {
      target.engine.assets.manifest({ name: manifestName, sounds: soundFns });
    } catch (err) {
      cleanupManifest();
      throw err;
    }
  }

  const singleName = names.length === 1 ? names[0] : null;

  const play = (nameOrOpts, maybeOpts) => {
    assertNotDisposed(disposed, 'registerSfx handle');
    let soundName = singleName;
    let playOpts = {};
    if (typeof nameOrOpts === 'string') {
      soundName = nameOrOpts;
      playOpts = normalizeOpts(maybeOpts);
    } else {
      playOpts = normalizeOpts(nameOrOpts);
    }
    if (!soundName || !compiled.has(soundName)) {
      throw new RangeError(`SFX '${soundName}' is not registered on this handle. Registered: ${names.join(', ')}`);
    }

    // Prefer engine.audio.playSfx() when registered on engine.assets and audio is running.
    if (
      typeof target.audio.playSfx === 'function'
      && target.engine?.assets?.entries?.get(soundName)?.opts?.build === registeredBuilds.get(soundName)
    ) {
      const playBus = typeof playOpts.bus === 'string' && playOpts.bus ? playOpts.bus : bus;
      const sanitized = { ...playOpts, bus: playBus };
      if ('volume' in playOpts) sanitized.volume = clampFinite(playOpts.volume, 0, 4, 1);
      if ('pitch' in playOpts) sanitized.pitch = clampFinite(playOpts.pitch, 0.125, 8, 1);
      if ('fadeIn' in playOpts) sanitized.fadeIn = clampFinite(playOpts.fadeIn, 0, 30, 0);
      return target.audio.playSfx(soundName, sanitized);
    }

    // Fallback direct playback through engine.audio's single AudioContext and bus (used in headless/mock engines).
    const ctx = ensureAudioContext(target.engine ?? target.audio, { initIfNeeded: true });
    if (!ctx) return null;
    const buf = getOrBuildBuffer(soundName, ctx);
    const dest = resolveBusNode(target.audio, typeof playOpts.bus === 'string' ? playOpts.bus : bus);
    if (!buf || !dest) return null;

    const vol = clampFinite(playOpts.volume, 0, 4, 1);
    const pitch = clampFinite(playOpts.pitch, 0.125, 8, 1);
    const loop = Boolean(playOpts.loop);
    const src = ctx.createBufferSource();
    const gain = ctx.createGain();
    src.buffer = buf;
    src.loop = loop;
    if (src.playbackRate) src.playbackRate.value = pitch;
    if (gain.gain) gain.gain.value = vol;
    src.connect(gain);
    gain.connect(dest);
    const rec = trackSource(src, gain);
    src.start(0);
    return {
      name: soundName,
      stop() {
        activeSources.delete(rec);
        safeStop(src);
        safeDisconnect(src);
        safeDisconnect(gain);
      },
      remove() {
        this.stop();
      },
    };
  };

  const getBuffer = (soundName = singleName) => {
    assertNotDisposed(disposed, 'registerSfx handle');
    if (!soundName || !compiled.has(soundName)) return null;
    const ctx = ensureAudioContext(target.engine ?? target.audio, { initIfNeeded: false });
    if (!ctx) return null;
    return getOrBuildBuffer(soundName, ctx);
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const rec of [...activeSources]) {
      rec.voice?.stop({ fade: 0 });
      if (!activeSources.has(rec)) continue;
      safeStop(rec.src);
      safeDisconnect(rec.src);
      safeDisconnect(rec.gainNode);
    }
    activeSources.clear();
    cleanupManifest();
    compiled.clear();
  };

  return {
    names: Object.freeze(names.slice()),
    play,
    getBuffer,
    remove: dispose,
    dispose,
  };
}

function itemDuration(item) {
  return item?.pcm?.duration ?? 0.1;
}

/**
 * Register a single procedural SFX with engine.audio.
 * @param {any} engine
 * @param {string} name
 * @param {string | number[] | Record<string, any>} presetOrParams
 * @param {Record<string, any> | null} [opts]
 */
export function registerSfx(engine, name, presetOrParams, opts = {}) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new TypeError('registerSfx(engine, name, presetOrParams): name must be a non-empty string');
  }
  return registerSfxMap(engine, { [name]: presetOrParams }, opts);
}

/**
 * Register all (or a selected subset of) built-in SFX_PRESETS with engine.audio.
 * @param {any} engine
 * @param {string[] | null} [names]
 * @param {Record<string, any> | null} [opts]
 */
export function registerDefaultSfx(engine, names = null, opts = {}) {
  const list = Array.isArray(names) ? names : Object.keys(SFX_PRESETS);
  const map = {};
  for (const n of list) {
    if (typeof n !== 'string' || !Object.prototype.hasOwnProperty.call(SFX_PRESETS, n)) {
      throw new RangeError(`registerDefaultSfx(): unknown preset '${n}'. Available: ${Object.keys(SFX_PRESETS).join(', ')}`);
    }
    map[n] = n;
  }
  return registerSfxMap(engine, map, opts);
}
