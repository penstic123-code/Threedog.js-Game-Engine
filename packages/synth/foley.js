// Zero-dependency pure WebAudio physical footsteps (7 surfaces) and continuous wind/rain weather ambience.
// Strictly binds to engine.audio's single AudioContext and buses (never constructs a standalone AudioContext, zero Math.random()).
import {
  DEFAULT_SAMPLE_RATE,
  assertNotDisposed,
  clampFinite,
  clampSampleRate,
  createAudioBufferFromSamples,
  createRng,
  ensureAudioContext,
  hashString,
  normalizeOpts,
  rampAudioParam,
  randRange,
  randSigned,
  resolveAudioTarget,
  resolveBusNode,
  safeDisconnect,
  safeStop,
} from './common.js';

export const FOOTSTEP_SURFACES = Object.freeze([
  'grass',
  'stone',
  'wood',
  'water',
  'snow',
  'metal',
  'sand',
]);

const SURFACE_SET = new Set(FOOTSTEP_SURFACES);

/**
 * Simple 2nd-order digital biquad filter state for deterministic offline PCM synthesis.
 */
function makeBiquad(type, freq, q, sampleRate) {
  const f = clampFinite(freq, 20, sampleRate * 0.45, 800);
  const Q = clampFinite(q, 0.2, 20, 1);
  const w0 = (2 * Math.PI * f) / sampleRate;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);
  const alpha = sin / (2 * Q);
  let b0 = 1;
  let b1 = 0;
  let b2 = 0;
  let a0 = 1 + alpha;
  let a1 = -2 * cos;
  let a2 = 1 - alpha;

  if (type === 'lowpass') {
    b0 = (1 - cos) * 0.5;
    b1 = 1 - cos;
    b2 = (1 - cos) * 0.5;
  } else if (type === 'highpass') {
    b0 = (1 + cos) * 0.5;
    b1 = -(1 + cos);
    b2 = (1 + cos) * 0.5;
  } else {
    // bandpass (constant skirt peak gain = 1)
    b0 = alpha;
    b1 = 0;
    b2 = -alpha;
  }

  b0 /= a0;
  b1 /= a0;
  b2 /= a0;
  a1 /= a0;
  a2 /= a0;

  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;

  return x => {
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    return Number.isFinite(y) ? y : 0;
  };
}

/**
 * Synthesize deterministic physical footstep PCM samples for one of the 7 supported ground surfaces.
 * Works identically in headless Node.js and browsers with zero external dependencies and zero Math.random().
 * @param {string | null} [groundType='stone']
 * @param {Record<string, any> | null} [opts]
 * @returns {{ samples: Float32Array, sampleRate: number, duration: number, surface: string }}
 */
export function synthFootstepSamples(groundType = 'stone', opts = {}) {
  const o = normalizeOpts(opts);
  const surface = groundType == null || groundType === '' ? 'stone' : String(groundType).toLowerCase();
  if (!SURFACE_SET.has(surface)) {
    throw new RangeError(`Unknown footstep surface '${groundType}'. Supported surfaces: ${FOOTSTEP_SURFACES.join(', ')}`);
  }

  const sampleRate = clampSampleRate(o.sampleRate, DEFAULT_SAMPLE_RATE);
  const intensity = clampFinite(o.intensity, 0.1, 2, 1);
  const pitch = clampFinite(o.pitch, 0.5, 2, 1);
  const seed = typeof o.seed === 'number' && Number.isFinite(o.seed)
    ? o.seed
    : hashString(`footstep:${surface}`);
  const rng = createRng(seed);

  const durations = {
    grass: 0.14,
    stone: 0.085,
    wood: 0.125,
    water: 0.21,
    snow: 0.165,
    metal: 0.22,
    sand: 0.175,
  };
  const duration = clampFinite(o.duration, 0.03, 1.0, durations[surface]);
  const length = Math.max(1, Math.round(duration * sampleRate));
  const samples = new Float32Array(length);
  const PI2 = Math.PI * 2;

  if (surface === 'grass') {
    const bpRustle = makeBiquad('bandpass', 2400 * pitch, 1.4, sampleRate);
    const lpThump = makeBiquad('lowpass', 260 * pitch, 0.9, sampleRate);
    const freqShift = randRange(rng, 0.94, 1.06);
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const u = i / length;
      const rustleEnv = Math.sin(Math.min(1, u * 1.15) * Math.PI) * Math.exp(-t * 16);
      const thumpEnv = Math.exp(-t * 42);
      const n = randSigned(rng);
      const swish = bpRustle(n) * rustleEnv * 1.5;
      const thump = lpThump(Math.sin(PI2 * 105 * freqShift * t) + n * 0.35) * thumpEnv * 0.55;
      samples[i] = (swish + thump) * intensity;
    }
  } else if (surface === 'stone') {
    const bpClick = makeBiquad('bandpass', 3100 * pitch, 2.2, sampleRate);
    const lpBody = makeBiquad('lowpass', 620 * pitch, 1.1, sampleRate);
    const f0 = randRange(rng, 210, 260) * pitch;
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const n = randSigned(rng);
      const clickEnv = Math.exp(-t * 145);
      const gritEnv = Math.exp(-t * 58);
      const bodyEnv = Math.exp(-t * 85);
      const click = bpClick((i < 16 ? 1 : 0) * 0.7 + n) * clickEnv * 2.1;
      const grit = bpClick(n) * gritEnv * 0.45;
      const body = lpBody(Math.sin(PI2 * f0 * t * Math.exp(-t * 12))) * bodyEnv * 0.65;
      samples[i] = (click + grit + body) * intensity;
    }
  } else if (surface === 'wood') {
    const bpKnock = makeBiquad('bandpass', 950 * pitch, 2.0, sampleRate);
    const f1 = randRange(rng, 155, 185) * pitch;
    const f2 = f1 * 2.04;
    const f3 = f1 * 3.45;
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const n = randSigned(rng);
      const mode1 = Math.sin(PI2 * f1 * t) * Math.exp(-t * 32) * 0.55;
      const mode2 = Math.sin(PI2 * f2 * t) * Math.exp(-t * 46) * 0.32;
      const mode3 = Math.sin(PI2 * f3 * t) * Math.exp(-t * 68) * 0.18;
      const knock = bpKnock(n) * Math.exp(-t * 95) * 0.9;
      samples[i] = (mode1 + mode2 + mode3 + knock) * intensity;
    }
  } else if (surface === 'water') {
    const bpSplash = makeBiquad('bandpass', 1550 * pitch, 1.1, sampleRate);
    const hpSpray = makeBiquad('highpass', 3400 * pitch, 0.8, sampleRate);
    const bubbles = [];
    for (let b = 0; b < 5; b++) {
      bubbles.push({
        start: randRange(rng, 0.015, duration * 0.62),
        freq: randRange(rng, 420, 1150) * pitch,
        rate: randRange(rng, 9, 18),
        amp: randRange(rng, 0.14, 0.28),
      });
    }
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const n = randSigned(rng);
      const splashEnv = (1 - Math.exp(-t * 70)) * Math.exp(-t * 14);
      let v = bpSplash(n) * splashEnv * 1.15 + hpSpray(n) * Math.exp(-t * 24) * 0.38;
      for (let b = 0; b < bubbles.length; b++) {
        const dt = t - bubbles[b].start;
        if (dt > 0 && dt < 0.065) {
          const bf = bubbles[b].freq * (1 + dt * bubbles[b].rate);
          v += Math.sin(PI2 * bf * dt) * Math.exp(-dt * 65) * bubbles[b].amp;
        }
      }
      samples[i] = v * intensity;
    }
  } else if (surface === 'snow') {
    const bpCrunch = makeBiquad('bandpass', 1900 * pitch, 1.6, sampleRate);
    const lpPack = makeBiquad('lowpass', 320 * pitch, 0.9, sampleRate);
    let burst = 0;
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const u = i / length;
      const env = Math.sin(Math.min(1, u) * Math.PI) * Math.exp(-t * 9);
      if (rng() < 0.025) burst = randRange(rng, 0.45, 1.0);
      burst *= 0.94;
      const n = randSigned(rng);
      const crunch = bpCrunch(n * (0.35 + burst * 1.4)) * env * 1.45;
      const pack = lpPack(n) * Math.exp(-t * 28) * 0.42;
      samples[i] = (crunch + pack) * intensity;
    }
  } else if (surface === 'metal') {
    const hpClang = makeBiquad('highpass', 1800 * pitch, 1.0, sampleRate);
    const baseF = randRange(rng, 520, 580) * pitch;
    const ratios = [1.0, 1.68, 2.74, 4.18, 6.12];
    const decays = [15, 19, 24, 32, 42];
    const amps = [0.36, 0.28, 0.22, 0.16, 0.11];
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const n = randSigned(rng);
      let ring = 0;
      for (let m = 0; m < ratios.length; m++) {
        ring += Math.sin(PI2 * baseF * ratios[m] * t) * Math.exp(-t * decays[m]) * amps[m];
      }
      const strike = hpClang(n) * Math.exp(-t * 140) * 0.75;
      samples[i] = (ring + strike) * intensity;
    }
  } else {
    // sand: grainy dry friction + muted low heel sink
    const bpGrain = makeBiquad('bandpass', 3600 * pitch, 1.1, sampleRate);
    const lpSink = makeBiquad('lowpass', 240 * pitch, 0.85, sampleRate);
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const u = i / length;
      const slideEnv = Math.sin(Math.min(1, u * 1.05) * Math.PI) * Math.exp(-t * 11);
      const n = randSigned(rng);
      const grain = bpGrain(n * (0.65 + 0.35 * Math.abs(randSigned(rng)))) * slideEnv * 1.5;
      const sink = lpSink(n) * Math.exp(-t * 36) * 0.48;
      samples[i] = (grain + sink) * intensity;
    }
  }

  // Normalize peak softly to avoid clipping while preserving dynamic character.
  let peak = 0;
  for (let i = 0; i < length; i++) {
    const a = Math.abs(samples[i]);
    if (a > peak) peak = a;
  }
  const scale = peak > 0.92 ? 0.92 / peak : 1;
  for (let i = 0; i < length; i++) {
    const v = samples[i] * scale;
    samples[i] = Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0;
  }

  return {
    samples,
    sampleRate,
    duration: length / sampleRate,
    surface,
  };
}

/**
 * Create a physical footstep synthesizer routed through engine.audio's single AudioContext and SFX bus.
 * Uses lazy per-surface AudioBuffer caching with deterministic variant cycling (zero Math.random()).
 * @param {any} engine
 * @param {Record<string, any> | null} [opts]
 */
export function createFootstepSynth(engine, opts = {}) {
  const o = normalizeOpts(opts);
  const variants = Math.max(1, Math.min(8, Math.round(clampFinite(o.variants, 1, 8, 3))));
  const baseSeed = typeof o.seed === 'number' && Number.isFinite(o.seed) ? o.seed : 1337;
  const rng = createRng(baseSeed);

  let bus = typeof o.bus === 'string' && o.bus ? o.bus : 'sfx';
  let defaultVolume = clampFinite(o.volume, 0, 2, 0.85);
  let target = resolveAudioTarget(engine);
  let disposed = false;
  let attachToken = 0;

  let bufferCache = new WeakMap(); // AudioContext -> Map<string, AudioBuffer[]>
  const lastVariant = new Map();
  const activeSources = new Set();

  const stopActive = () => {
    for (const rec of [...activeSources]) {
      safeStop(rec.src);
      safeDisconnect(rec.src);
      safeDisconnect(rec.gain);
    }
    activeSources.clear();
  };

  const getSurfaceBuffers = (ctx, surface) => {
    let bySurface = bufferCache.get(ctx);
    if (!bySurface) {
      bySurface = new Map();
      bufferCache.set(ctx, bySurface);
    }
    let list = bySurface.get(surface);
    if (!list) {
      list = [];
      const sr = clampSampleRate(ctx.sampleRate, DEFAULT_SAMPLE_RATE);
      for (let v = 0; v < variants; v++) {
        const seed = baseSeed + hashString(`${surface}:${v}`);
        const { samples } = synthFootstepSamples(surface, { sampleRate: sr, seed });
        list.push(createAudioBufferFromSamples(ctx, samples, sr));
      }
      bySurface.set(surface, list);
    }
    return list;
  };

  const pickVariantIndex = surface => {
    if (variants <= 1) return 0;
    const prev = lastVariant.get(surface) ?? -1;
    let idx = Math.floor(rng() * (variants - (prev >= 0 ? 1 : 0)));
    if (prev >= 0 && idx >= prev) idx++;
    lastVariant.set(surface, idx);
    return idx;
  };

  const play = (groundType = 'stone', playOpts = {}) => {
    assertNotDisposed(disposed, 'FootstepSynth');
    const po = normalizeOpts(playOpts);
    const surface = groundType == null || groundType === '' ? 'stone' : String(groundType).toLowerCase();
    if (!SURFACE_SET.has(surface)) {
      throw new RangeError(`Unknown footstep surface '${groundType}'. Supported surfaces: ${FOOTSTEP_SURFACES.join(', ')}`);
    }
    const ctx = ensureAudioContext(target.engine ?? target.audio, { initIfNeeded: true });
    if (!ctx) return null;

    const dest = resolveBusNode(target.audio, typeof po.bus === 'string' && po.bus ? po.bus : bus);
    if (!dest) return null;

    const list = getSurfaceBuffers(ctx, surface);
    const buf = list[pickVariantIndex(surface)];
    const vol = clampFinite(po.volume, 0, 4, defaultVolume);
    const jitter = clampFinite(po.pitchJitter, 0, 0.3, 0.04);
    const pitch = clampFinite(po.pitch, 0.25, 4, 1) * (1 + randSigned(rng) * jitter);

    const src = ctx.createBufferSource();
    const gain = ctx.createGain();
    try {
      src.buffer = buf;
      if (src.playbackRate) src.playbackRate.value = pitch;
      if (gain.gain) gain.gain.value = vol;
      src.connect(gain);
      gain.connect(dest);
      const rec = { src, gain };
      activeSources.add(rec);
      src.onended = () => {
        activeSources.delete(rec);
        safeDisconnect(src);
        safeDisconnect(gain);
      };
      src.start(0);
      return {
        surface,
        duration: (buf.duration || 0.15) / pitch,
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
    } catch (err) {
      safeStop(src);
      safeDisconnect(src);
      safeDisconnect(gain);
      throw err;
    }
  };

  const clearCache = () => {
    bufferCache = new WeakMap();
    lastVariant.clear();
  };

  const attachToEngine = (nextEngine, attachOpts = {}) => {
    assertNotDisposed(disposed, 'FootstepSynth');
    const ao = normalizeOpts(attachOpts);
    const nextTarget = resolveAudioTarget(nextEngine);
    if (!nextTarget.audio) {
      throw new TypeError('FootstepSynth.attachToEngine() requires an engine (with engine.audio) or Audio instance');
    }
    const prevTarget = target;
    const prevBus = bus;
    const prevVolume = defaultVolume;
    const prevToken = attachToken;
    const token = ++attachToken;
    try {
      stopActive();
      target = nextTarget;
      if (typeof ao.bus === 'string' && ao.bus) bus = ao.bus;
      if (typeof ao.volume === 'number' && Number.isFinite(ao.volume)) {
        defaultVolume = clampFinite(ao.volume, 0, 2, defaultVolume);
      }
      // Verify bus resolution when context already exists.
      if (target.audio.ctx && !resolveBusNode(target.audio, bus)) {
        throw new Error(`FootstepSynth could not resolve audio bus '${bus}'`);
      }
    } catch (err) {
      attachToken = prevToken;
      target = prevTarget;
      bus = prevBus;
      defaultVolume = prevVolume;
      throw err;
    }
    return {
      remove() {
        if (attachToken !== token) return;
        stopActive();
        target = { engine: null, audio: null, ctx: null };
      },
    };
  };

  const getRawAudioContext = () => target.audio?.ctx ?? target.ctx ?? null;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    attachToken++;
    stopActive();
    clearCache();
    target = { engine: null, audio: null, ctx: null };
  };

  return {
    play,
    step: play,
    clearCache,
    attachToEngine,
    getRawAudioContext,
    remove: dispose,
    dispose,
  };
}

/**
 * Generate seamless looping pink/brown-weighted noise PCM for wind synthesis (deterministic, zero Math.random()).
 * @param {number} sampleRate
 * @param {number} seconds
 * @param {number} seed
 * @returns {Float32Array}
 */
function buildWindNoise(sampleRate, seconds, seed) {
  const len = Math.max(128, Math.round(sampleRate * seconds));
  const out = new Float32Array(len);
  const rng = createRng(seed);
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  for (let i = 0; i < len; i++) {
    const white = randSigned(rng);
    b0 = 0.997 * b0 + white * 0.029;
    b1 = 0.985 * b1 + white * 0.032;
    b2 = 0.950 * b2 + white * 0.048;
    out[i] = Math.max(-1, Math.min(1, (b0 + b1 + b2 + white * 0.05) * 2.2));
  }
  // Crossfade loop seam to eliminate clicks.
  const xf = Math.min(512, len >> 3);
  for (let i = 0; i < xf; i++) {
    const a = i / xf;
    out[i] = out[i] * a + out[len - xf + i] * (1 - a);
  }
  return out;
}

/**
 * Generate seamless looping textured rain + micro-drop crackle PCM (deterministic, zero Math.random()).
 * @param {number} sampleRate
 * @param {number} seconds
 * @param {number} seed
 * @returns {Float32Array}
 */
function buildRainNoise(sampleRate, seconds, seed) {
  const len = Math.max(128, Math.round(sampleRate * seconds));
  const out = new Float32Array(len);
  const rng = createRng(seed);
  let drop = 0;
  for (let i = 0; i < len; i++) {
    const white = randSigned(rng) * 0.45;
    if (rng() < 0.004) drop = randRange(rng, 0.5, 1.0) * (rng() < 0.5 ? 1 : -1);
    drop *= 0.86;
    out[i] = Math.max(-1, Math.min(1, white + drop * 0.65));
  }
  const xf = Math.min(512, len >> 3);
  for (let i = 0; i < xf; i++) {
    const a = i / xf;
    out[i] = out[i] * a + out[len - xf + i] * (1 - a);
  }
  return out;
}

/**
 * Create a zero-dependency pure WebAudio wind + rain ambience synthesizer directly wired into
 * engine.audio's single AudioContext and ambience bus (never creates a second AudioContext).
 * @param {any} engine
 * @param {Record<string, any> | null} [opts]
 */
export function createWeatherAmbience(engine, opts = {}) {
  const o = normalizeOpts(opts);
  const baseSeed = typeof o.seed === 'number' && Number.isFinite(o.seed) ? o.seed : 2026;
  let bus = typeof o.bus === 'string' && o.bus ? o.bus : 'ambience';
  let windLevel = clampFinite(o.wind, 0, 1, 0.25);
  let rainLevel = clampFinite(o.rain, 0, 1, 0.0);
  let masterVolume = clampFinite(o.volume, 0, 2, 0.5);

  let target = resolveAudioTarget(engine);
  let running = false;
  let disposed = false;
  let attachToken = 0;
  let graph = null;

  const teardownGraph = () => {
    if (!graph) return;
    const g = graph;
    graph = null;
    for (const src of g.sources) {
      safeStop(src);
      safeDisconnect(src);
    }
    for (const node of g.nodes) {
      safeDisconnect(node);
    }
    running = false;
  };

  const applyLevels = (fade = 0.08) => {
    if (!graph) return;
    const { ctx, windGain, rainGain, windLowFilter, windHighFilter, rainBandFilter, outputGain } = graph;
    rampAudioParam(ctx, outputGain.gain, masterVolume, fade);
    rampAudioParam(ctx, windGain.gain, windLevel * 0.55, fade);
    rampAudioParam(ctx, rainGain.gain, rainLevel * 0.5, fade);
    rampAudioParam(ctx, windLowFilter.frequency, 220 + windLevel * 340, fade);
    rampAudioParam(ctx, windHighFilter.frequency, 640 + windLevel * 760, fade);
    rampAudioParam(ctx, rainBandFilter.frequency, 2400 + rainLevel * 1800, fade);
  };

  const buildAndStartGraph = () => {
    const ctx = ensureAudioContext(target.engine ?? target.audio, { initIfNeeded: true });
    if (!ctx) return false;
    const dest = resolveBusNode(target.audio, bus);
    if (!dest) return false;

    const sources = [];
    const nodes = [];
    try {
      const sr = clampSampleRate(ctx.sampleRate, DEFAULT_SAMPLE_RATE);
      const windBuf = createAudioBufferFromSamples(ctx, buildWindNoise(sr, 2.0, baseSeed + 11), sr);
      const rainBuf = createAudioBufferFromSamples(ctx, buildRainNoise(sr, 2.0, baseSeed + 29), sr);

      const outputGain = ctx.createGain();
      nodes.push(outputGain);

      // Wind path: dual bandpass filters driven by looping pink/brown noise.
      const windSrc = ctx.createBufferSource();
      windSrc.buffer = windBuf;
      windSrc.loop = true;
      sources.push(windSrc);

      const windLowFilter = ctx.createBiquadFilter();
      windLowFilter.type = 'bandpass';
      if (windLowFilter.Q) windLowFilter.Q.value = 1.8;
      nodes.push(windLowFilter);

      const windHighFilter = ctx.createBiquadFilter();
      windHighFilter.type = 'bandpass';
      if (windHighFilter.Q) windHighFilter.Q.value = 2.4;
      nodes.push(windHighFilter);

      const windGain = ctx.createGain();
      nodes.push(windGain);

      windSrc.connect(windLowFilter);
      windSrc.connect(windHighFilter);
      windLowFilter.connect(windGain);
      windHighFilter.connect(windGain);
      windGain.connect(outputGain);

      // Rain path: highpass + bandpass filtered noise + raindrop crackle.
      const rainSrc = ctx.createBufferSource();
      rainSrc.buffer = rainBuf;
      rainSrc.loop = true;
      sources.push(rainSrc);

      const rainHighFilter = ctx.createBiquadFilter();
      rainHighFilter.type = 'highpass';
      if (rainHighFilter.frequency) rainHighFilter.frequency.value = 1100;
      nodes.push(rainHighFilter);

      const rainBandFilter = ctx.createBiquadFilter();
      rainBandFilter.type = 'bandpass';
      if (rainBandFilter.Q) rainBandFilter.Q.value = 0.85;
      nodes.push(rainBandFilter);

      const rainGain = ctx.createGain();
      nodes.push(rainGain);

      rainSrc.connect(rainHighFilter);
      rainHighFilter.connect(rainBandFilter);
      rainBandFilter.connect(rainGain);
      rainGain.connect(outputGain);

      outputGain.connect(dest);

      graph = {
        ctx,
        sources,
        nodes,
        outputGain,
        windGain,
        rainGain,
        windLowFilter,
        windHighFilter,
        rainBandFilter,
      };
      applyLevels(0);
      windSrc.start(0);
      rainSrc.start(0);
      running = true;
      return true;
    } catch (err) {
      for (const s of sources) {
        safeStop(s);
        safeDisconnect(s);
      }
      for (const n of nodes) {
        safeDisconnect(n);
      }
      graph = null;
      running = false;
      throw err;
    }
  };

  const start = () => {
    assertNotDisposed(disposed, 'WeatherAmbience');
    if (running && graph) return true;
    return buildAndStartGraph();
  };

  const stop = () => {
    teardownGraph();
  };

  const setWind = (level, fadeOpts = {}) => {
    assertNotDisposed(disposed, 'WeatherAmbience');
    const fo = normalizeOpts(fadeOpts);
    windLevel = clampFinite(level, 0, 1, windLevel);
    applyLevels(clampFinite(fo.fade, 0, 10, 0.08));
  };

  const setRain = (level, fadeOpts = {}) => {
    assertNotDisposed(disposed, 'WeatherAmbience');
    const fo = normalizeOpts(fadeOpts);
    rainLevel = clampFinite(level, 0, 1, rainLevel);
    applyLevels(clampFinite(fo.fade, 0, 10, 0.08));
  };

  const setVolume = (v, fadeOpts = {}) => {
    assertNotDisposed(disposed, 'WeatherAmbience');
    const fo = normalizeOpts(fadeOpts);
    masterVolume = clampFinite(v, 0, 2, masterVolume);
    applyLevels(clampFinite(fo.fade, 0, 10, 0.08));
  };

  const attachToEngine = (nextEngine, attachOpts = {}) => {
    assertNotDisposed(disposed, 'WeatherAmbience');
    const ao = normalizeOpts(attachOpts);
    const nextTarget = resolveAudioTarget(nextEngine);
    if (!nextTarget.audio) {
      throw new TypeError('WeatherAmbience.attachToEngine() requires an engine (with engine.audio) or Audio instance');
    }
    const wasRunning = running;
    const prevTarget = target;
    const prevBus = bus;
    const prevToken = attachToken;
    const token = ++attachToken;

    teardownGraph();
    target = nextTarget;
    if (typeof ao.bus === 'string' && ao.bus) bus = ao.bus;

    try {
      if (ao.autoStart || wasRunning) {
        buildAndStartGraph();
      }
    } catch (err) {
      teardownGraph();
      attachToken = prevToken;
      target = prevTarget;
      bus = prevBus;
      throw err;
    }

    return {
      remove() {
        if (attachToken !== token) return;
        teardownGraph();
        target = { engine: null, audio: null, ctx: null };
      },
    };
  };

  const getState = () => ({
    running,
    wind: windLevel,
    rain: rainLevel,
    volume: masterVolume,
    bus,
    attached: Boolean(target.audio),
    disposed,
  });

  const isRunning = () => running;

  const getRawAudioContext = () => graph?.ctx ?? target.audio?.ctx ?? target.ctx ?? null;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    attachToken++;
    teardownGraph();
    target = { engine: null, audio: null, ctx: null };
  };

  return {
    start,
    stop,
    setWind,
    setRain,
    setVolume,
    getState,
    isRunning,
    getRawAudioContext,
    attachToEngine,
    remove: dispose,
    dispose,
  };
}
