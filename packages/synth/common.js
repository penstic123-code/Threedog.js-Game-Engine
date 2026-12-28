// Shared deterministic PRNG, option normalization, single-AudioContext resolution, and safe WebAudio helpers for @threedog/synth.

export const DEFAULT_SAMPLE_RATE = 44100;
export const MIN_SAMPLE_RATE = 8000;
export const MAX_SAMPLE_RATE = 192000;

/**
 * Deterministic Mulberry32 PRNG returning values in [0, 1).
 * @param {number} [seed=1]
 * @returns {() => number}
 */
export function createRng(seed = 1) {
  let a = (Number.isFinite(seed) ? Math.floor(seed) : 1) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Sample a deterministic float in [min, max).
 * @param {() => number} rng
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
export function randRange(rng, min, max) {
  return min + rng() * (max - min);
}

/**
 * Sample a deterministic bipolar float in [-1, 1).
 * @param {() => number} rng
 * @returns {number}
 */
export function randSigned(rng) {
  return rng() * 2 - 1;
}

/**
 * Deterministic 32-bit FNV-1a string hash for stable sub-seed derivation.
 * @param {string} text
 * @returns {number}
 */
export function hashString(text) {
  const s = String(text ?? '');
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * Normalize an optional options object so null or non-object inputs safely default to {}.
 * @param {any} opts
 * @returns {Record<string, any>}
 */
export function normalizeOpts(opts) {
  return opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
}

/**
 * Clamp a number to [min, max], returning fallback when value is non-finite.
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @param {number} [fallback=min]
 * @returns {number}
 */
export function clampFinite(value, min, max, fallback = min) {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.max(min, Math.min(max, n));
}

/**
 * Clamp a sample rate into a valid WebAudio range.
 * @param {number} value
 * @param {number} [fallback=DEFAULT_SAMPLE_RATE]
 * @returns {number}
 */
export function clampSampleRate(value, fallback = DEFAULT_SAMPLE_RATE) {
  return Math.round(clampFinite(value, MIN_SAMPLE_RATE, MAX_SAMPLE_RATE, fallback));
}

/**
 * Throw a descriptive error if a handle has already been disposed.
 * @param {boolean} disposed
 * @param {string} label
 */
export function assertNotDisposed(disposed, label) {
  if (disposed) {
    throw new Error(`${label} has been disposed and can no longer be used`);
  }
}

/**
 * Disconnect an AudioNode (or a specific edge) without throwing if already disconnected.
 * @param {any} node
 * @param {any} [dest]
 */
export function safeDisconnect(node, dest) {
  if (!node || typeof node.disconnect !== 'function') return;
  try {
    if (dest !== undefined) node.disconnect(dest);
    else node.disconnect();
  } catch { /* node already disconnected */ }
}

/**
 * Stop an AudioScheduledSourceNode without throwing if already stopped or unstarted.
 * @param {any} node
 * @param {number} [when]
 */
export function safeStop(node, when) {
  if (!node || typeof node.stop !== 'function') return;
  try {
    if (when !== undefined) node.stop(when);
    else node.stop();
  } catch { /* source already stopped or not started */ }
}

/**
 * Detect whether an object behaves like a WebAudio BaseAudioContext / AudioContext.
 * @param {any} obj
 * @returns {boolean}
 */
export function isAudioContextLike(obj) {
  return Boolean(obj && typeof obj === 'object' && typeof obj.createBuffer === 'function' && typeof obj.createGain === 'function');
}

/**
 * Resolve { engine, audio, ctx } from an engine, an engine.audio instance, or an AudioContext.
 * NEVER creates a standalone AudioContext.
 * @param {any} target
 * @returns {{ engine: any, audio: any, ctx: any }}
 */
export function resolveAudioTarget(target) {
  if (!target || typeof target !== 'object') {
    return { engine: null, audio: null, ctx: null };
  }
  if (isAudioContextLike(target)) {
    return { engine: null, audio: null, ctx: target };
  }
  if (target.audio && typeof target.audio === 'object') {
    const audio = target.audio;
    return { engine: target, audio, ctx: audio.ctx ?? null };
  }
  if ('ctx' in target || 'buses' in target || typeof target._init === 'function' || typeof target.playSfx === 'function') {
    return { engine: target.engine ?? null, audio: target, ctx: target.ctx ?? null };
  }
  return { engine: null, audio: null, ctx: null };
}

/**
 * Obtain the single AudioContext belonging to engine.audio (optionally calling engine.audio._init()).
 * NEVER creates a second AudioContext.
 * @param {any} target
 * @param {{ initIfNeeded?: boolean }} [opts]
 * @returns {any}
 */
export function ensureAudioContext(target, opts = {}) {
  const o = normalizeOpts(opts);
  const resolved = resolveAudioTarget(target);
  if (resolved.ctx) return resolved.ctx;
  if (o.initIfNeeded && resolved.audio && typeof resolved.audio._init === 'function') {
    if (resolved.engine?.phase !== 'disposed') {
      resolved.audio._init();
    }
    return resolved.audio.ctx ?? null;
  }
  return null;
}

/**
 * Resolve a target bus GainNode from engine.audio without triggering unknown-bus warnings.
 * Falls back to audio.master, then ctx.destination.
 * @param {any} audio
 * @param {string} [busName='sfx']
 * @returns {any}
 */
export function resolveBusNode(audio, busName = 'sfx') {
  if (!audio || typeof audio !== 'object') return null;
  const buses = audio.buses;
  if (buses && typeof buses === 'object') {
    if (busName === 'master') {
      return audio.master ?? (Object.prototype.hasOwnProperty.call(buses, 'master') ? buses.master : null) ?? audio.ctx?.destination ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(buses, busName) && buses[busName]) {
      return buses[busName];
    }
    if (audio._vol && typeof audio._vol.has === 'function' && audio._vol.has(busName) && buses[busName]) {
      return buses[busName];
    }
  }
  return audio.master ?? audio.ctx?.destination ?? null;
}

/**
 * Allocate a mono AudioBuffer on an existing AudioContext and copy PCM samples cleanly.
 * @param {any} ctx
 * @param {Float32Array} samples
 * @param {number} sampleRate
 * @returns {any}
 */
export function createAudioBufferFromSamples(ctx, samples, sampleRate) {
  if (!isAudioContextLike(ctx)) {
    throw new TypeError('A valid AudioContext (from engine.audio) is required to create an AudioBuffer');
  }
  const len = Math.max(1, samples.length);
  const rate = clampSampleRate(sampleRate, ctx.sampleRate || DEFAULT_SAMPLE_RATE);
  const buffer = ctx.createBuffer(1, len, rate);
  const data = samples.length === len ? samples : new Float32Array(len);
  if (typeof buffer.copyToChannel === 'function') {
    buffer.copyToChannel(data, 0);
  } else if (typeof buffer.getChannelData === 'function') {
    buffer.getChannelData(0).set(data);
  }
  return buffer;
}

/**
 * Smoothly schedule a WebAudio AudioParam value update.
 * @param {any} ctx
 * @param {any} param
 * @param {number} value
 * @param {number} [fade=0.05]
 */
export function rampAudioParam(ctx, param, value, fade = 0.05) {
  if (!param) return;
  const v = clampFinite(value, -1e6, 1e6, 0);
  const f = clampFinite(fade, 0, 30, 0);
  if (!ctx || typeof ctx.currentTime !== 'number' || typeof param.setValueAtTime !== 'function') {
    param.value = v;
    return;
  }
  const t = ctx.currentTime;
  if (typeof param.cancelAndHoldAtTime === 'function') {
    param.cancelAndHoldAtTime(t);
  } else if (typeof param.cancelScheduledValues === 'function') {
    param.cancelScheduledValues(t);
    param.setValueAtTime(param.value, t);
  }
  if (f > 0 && typeof param.setTargetAtTime === 'function') {
    param.setTargetAtTime(v, t, f / 3);
  } else {
    param.setValueAtTime(v, t);
  }
}
