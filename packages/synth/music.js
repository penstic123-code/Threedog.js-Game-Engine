// Optional adaptive music engine powered by tone@15.1.22.
// Strictly binds to engine.audio's single AudioContext (never constructs a second AudioContext)
// and routes output into engine.audio's music bus so engine.audio.addDsp/setVolume/duck apply cleanly.
// Imports Tone core/classes subpaths to avoid Tone's top-level index.js eager AudioContext creation.
import { setContext } from 'tone/build/esm/core/Global.js';
import {
  Context as ToneContext,
  Filter as ToneFilter,
  Gain as ToneGain,
  Loop as ToneLoop,
  PolySynth as TonePolySynth,
  Synth as ToneSynth,
} from 'tone/build/esm/classes.js';
import {
  assertNotDisposed,
  clampFinite,
  createRng,
  ensureAudioContext,
  hashString,
  normalizeOpts,
  resolveAudioTarget,
  resolveBusNode,
  safeDisconnect,
} from './common.js';

export const MUSIC_MOODS = Object.freeze(['calm', 'explore', 'tension', 'combat']);

const MOOD_PROFILES = Object.freeze({
  calm: Object.freeze({
    bpm: 74,
    rootMidi: 57, // A3
    scale: Object.freeze([0, 2, 3, 5, 7, 10, 12]),
    chords: Object.freeze([
      Object.freeze([0, 3, 7]),
      Object.freeze([5, 8, 12]),
      Object.freeze([3, 7, 10]),
      Object.freeze([2, 5, 9]),
    ]),
    bassSteps: Object.freeze([0, -1, -1, -1, 0, -1, -1, -1]),
    leadChance: 0.28,
    cutoffBase: 900,
    cutoffSpan: 1100,
    padGain: 0.24,
    bassGain: 0.2,
    leadGain: 0.14,
  }),
  explore: Object.freeze({
    bpm: 96,
    rootMidi: 60, // C4
    scale: Object.freeze([0, 2, 4, 7, 9, 12, 14]),
    chords: Object.freeze([
      Object.freeze([0, 4, 7]),
      Object.freeze([9, 12, 16]),
      Object.freeze([5, 9, 12]),
      Object.freeze([7, 11, 14]),
    ]),
    bassSteps: Object.freeze([0, -1, 0, -1, 4, -1, 2, -1]),
    leadChance: 0.48,
    cutoffBase: 1400,
    cutoffSpan: 1800,
    padGain: 0.22,
    bassGain: 0.26,
    leadGain: 0.2,
  }),
  tension: Object.freeze({
    bpm: 112,
    rootMidi: 50, // D3
    scale: Object.freeze([0, 1, 3, 5, 6, 8, 10]),
    chords: Object.freeze([
      Object.freeze([0, 3, 6]),
      Object.freeze([1, 5, 8]),
      Object.freeze([0, 3, 7]),
      Object.freeze([6, 10, 13]),
    ]),
    bassSteps: Object.freeze([0, 0, -1, 1, 0, -1, 3, 1]),
    leadChance: 0.52,
    cutoffBase: 1100,
    cutoffSpan: 2200,
    padGain: 0.2,
    bassGain: 0.32,
    leadGain: 0.22,
  }),
  combat: Object.freeze({
    bpm: 136,
    rootMidi: 52, // E3
    scale: Object.freeze([0, 2, 3, 5, 7, 8, 10, 12]),
    chords: Object.freeze([
      Object.freeze([0, 3, 7]),
      Object.freeze([8, 12, 15]),
      Object.freeze([5, 8, 12]),
      Object.freeze([7, 10, 14]),
    ]),
    bassSteps: Object.freeze([0, 0, 2, 0, 4, 0, 3, 2]),
    leadChance: 0.72,
    cutoffBase: 1800,
    cutoffSpan: 3200,
    padGain: 0.18,
    bassGain: 0.36,
    leadGain: 0.28,
  }),
});

const toneContextByRaw = new WeakMap();
const activePlayersByToneCtx = new WeakMap();

function midiToHz(midi) {
  return 440 * (2 ** ((midi - 69) / 12));
}

function validateMood(mood) {
  if (typeof mood !== 'string' || !Object.prototype.hasOwnProperty.call(MOOD_PROFILES, mood)) {
    throw new RangeError(`Unknown music mood '${mood}'. Supported moods: ${MUSIC_MOODS.join(', ')}`);
  }
  return mood;
}

/**
 * Wrap an existing engine AudioContext in a shared Tone.Context without creating a second AudioContext.
 * Never disposes or closes the underlying engine AudioContext.
 * @param {any} rawCtx
 * @returns {ToneContext}
 */
function getSharedToneContext(rawCtx) {
  let toneCtx = toneContextByRaw.get(rawCtx);
  if (!toneCtx) {
    toneCtx = new ToneContext({ context: rawCtx, clockSource: 'timeout' });
    toneContextByRaw.set(rawCtx, toneCtx);
    activePlayersByToneCtx.set(toneCtx, new Set());
    if (typeof rawCtx.addEventListener === 'function') {
      rawCtx.addEventListener('statechange', () => {
        if (rawCtx.state === 'closed') {
          try { toneCtx._ticker?.dispose?.(); } catch { /* ticker already stopped */ }
        }
      });
    }
  }
  // Always call setContext() directly without probing getContext() first:
  // Tone's getContext() lazily constructs a default AudioContext when globalContext is still dummyContext.
  setContext(toneCtx, false);
  return toneCtx;
}

function safeDisposeTone(node) {
  if (!node) return;
  try { node.disconnect?.(); } catch { /* already disconnected */ }
  try { node.dispose?.(); } catch { /* already disposed */ }
}

/**
 * Create a lightweight procedural adaptive soundtrack bound directly to engine.audio's single AudioContext.
 * Connects into engine.audio.buses.music (or custom bus) so engine.audio volume, ducking, and addDsp filter it.
 * @param {any} engine
 * @param {Record<string, any> | null} [opts]
 */
export function createAdaptiveMusic(engine, opts = {}) {
  const o = normalizeOpts(opts);
  const baseSeed = typeof o.seed === 'number' && Number.isFinite(o.seed) ? o.seed : 42;
  let mood = o.mood != null ? validateMood(o.mood) : 'explore';
  let intensity = clampFinite(o.intensity, 0, 1, 0.5);
  let customBpm = typeof o.bpm === 'number' && Number.isFinite(o.bpm)
    ? clampFinite(o.bpm, 40, 240, MOOD_PROFILES[mood].bpm)
    : null;
  let bpm = customBpm ?? MOOD_PROFILES[mood].bpm;
  let volume = clampFinite(o.volume, 0, 2, 0.6);
  let bus = typeof o.bus === 'string' && o.bus ? o.bus : 'music';

  let target = resolveAudioTarget(engine);
  let toneCtx = null;
  let boundRawCtx = null;
  let playing = false;
  let disposed = false;
  let attachToken = 0;
  let stepIndex = 0;
  let rng = createRng(baseSeed ^ hashString(mood));
  let graph = null;

  // The most recently started live player sets the shared transport tempo.
  const playerToken = { get bpm() { return bpm; } };
  const syncTempo = () => {
    const active = activePlayersByToneCtx.get(toneCtx);
    if (active?.size && toneCtx.transport.bpm) toneCtx.transport.bpm.value = [...active].at(-1).bpm;
  };
  const releaseTransport = () => {
    const active = activePlayersByToneCtx.get(toneCtx);
    if (!active?.delete(playerToken)) return;
    if (active.size) syncTempo();
    else {
      try { if (toneCtx.transport.state === 'started') toneCtx.transport.stop(); } catch { /* already stopped */ }
    }
  };

  const applyMixParams = () => {
    if (!graph) return;
    const prof = MOOD_PROFILES[mood];
    const cutoff = prof.cutoffBase + prof.cutoffSpan * intensity;
    try {
      graph.filter.frequency.rampTo(cutoff, 0.15);
    } catch {
      if (graph.filter.frequency) graph.filter.frequency.value = cutoff;
    }
    try {
      graph.masterGain.gain.rampTo(volume, 0.08);
    } catch {
      if (graph.masterGain.gain) graph.masterGain.gain.value = volume;
    }
  };

  const triggerStep = time => {
    if (disposed || !playing || !graph) return;
    const prof = MOOD_PROFILES[mood];
    const chordIdx = Math.floor(stepIndex / 8) % prof.chords.length;
    const stepInBar = stepIndex % 8;
    const chord = prof.chords[chordIdx];

    // Pad chord on bar downbeat
    if (stepInBar === 0) {
      const freqs = chord.map(semi => midiToHz(prof.rootMidi + semi));
      const vel = clampFinite(prof.padGain * (0.7 + 0.3 * intensity), 0.05, 1, 0.25);
      try {
        graph.padSynth.triggerAttackRelease(freqs, '2n', time, vel);
      } catch { /* ignore transient scheduling edge during stop */ }
    }

    // Bass pattern driven by mood and intensity
    const bassDeg = prof.bassSteps[stepInBar];
    if (bassDeg >= 0 && (stepInBar % 2 === 0 || intensity >= 0.4)) {
      const semi = prof.scale[bassDeg % prof.scale.length];
      const bassHz = midiToHz(prof.rootMidi - 12 + semi);
      const vel = clampFinite(prof.bassGain * (0.65 + 0.35 * intensity), 0.05, 1, 0.25);
      try {
        graph.bassSynth.triggerAttackRelease(bassHz, '8n', time, vel);
      } catch { /* ignore transient scheduling edge during stop */ }
    }

    // Lead motif scaled by intensity (deterministic PRNG)
    const chance = clampFinite(prof.leadChance * (0.35 + 0.9 * intensity), 0, 0.95, 0.4);
    if (rng() < chance) {
      const scaleIdx = Math.floor(rng() * prof.scale.length);
      const octaveBoost = intensity > 0.7 && rng() < 0.35 ? 12 : 0;
      const leadHz = midiToHz(prof.rootMidi + 12 + prof.scale[scaleIdx] + octaveBoost);
      const dur = mood === 'combat' ? '16n' : '8n';
      const vel = clampFinite(prof.leadGain * (0.5 + 0.5 * intensity), 0.05, 1, 0.2);
      try {
        graph.leadSynth.triggerAttackRelease(leadHz, dur, time, vel);
      } catch { /* ignore transient scheduling edge during stop */ }
    }

    stepIndex++;
  };

  const teardownGraph = () => {
    releaseTransport();
    if (graph) {
      const g = graph;
      graph = null;
      try { g.loop?.stop?.(0); } catch { /* loop already stopped */ }
      try { g.padSynth?.releaseAll?.(); } catch { /* synth already silent */ }
      safeDisposeTone(g.loop);
      safeDisposeTone(g.padSynth);
      safeDisposeTone(g.bassSynth);
      safeDisposeTone(g.leadSynth);
      safeDisposeTone(g.filter);
      safeDisconnect(g.masterGain?.output);
      safeDisposeTone(g.masterGain);
    }
    playing = false;
  };

  const bindContext = (initIfNeeded = false) => {
    const rawCtx = ensureAudioContext(target.engine ?? target.audio, { initIfNeeded });
    if (!rawCtx) return null;
    boundRawCtx = rawCtx;
    toneCtx = getSharedToneContext(rawCtx);
    return toneCtx;
  };

  const ensureGraph = () => {
    if (graph) return true;
    const ctx = bindContext(true);
    if (!ctx) return false;
    const dest = resolveBusNode(target.audio, bus);
    if (!dest) return false;

    const created = {};
    try {
      created.masterGain = new ToneGain({ context: ctx, gain: volume });
      created.filter = new ToneFilter({
        context: ctx,
        type: 'lowpass',
        frequency: MOOD_PROFILES[mood].cutoffBase + MOOD_PROFILES[mood].cutoffSpan * intensity,
        Q: 1.1,
      });
      created.padSynth = new TonePolySynth({
        context: ctx,
        voice: ToneSynth,
        maxPolyphony: 6,
        options: {
          oscillator: { type: 'triangle' },
          envelope: { attack: 0.25, decay: 0.35, sustain: 0.6, release: 0.9 },
        },
      });
      created.bassSynth = new ToneSynth({
        context: ctx,
        oscillator: { type: 'sawtooth' },
        envelope: { attack: 0.015, decay: 0.14, sustain: 0.35, release: 0.22 },
      });
      created.leadSynth = new ToneSynth({
        context: ctx,
        oscillator: { type: 'sine' },
        envelope: { attack: 0.01, decay: 0.12, sustain: 0.25, release: 0.28 },
      });

      created.padSynth.connect(created.filter);
      created.bassSynth.connect(created.filter);
      created.leadSynth.connect(created.filter);
      created.filter.connect(created.masterGain);
      created.masterGain.connect(dest);

      created.loop = new ToneLoop({
        context: ctx,
        callback: triggerStep,
        interval: '8n',
      });

      graph = created;
      applyMixParams();
      return true;
    } catch (err) {
      safeDisposeTone(created.loop);
      safeDisposeTone(created.padSynth);
      safeDisposeTone(created.bassSynth);
      safeDisposeTone(created.leadSynth);
      safeDisposeTone(created.filter);
      safeDisconnect(created.masterGain?.output);
      safeDisposeTone(created.masterGain);
      graph = null;
      throw err;
    }
  };

  // Bind immediately if engine.audio already has a live AudioContext so getRawAudioContext() matches immediately.
  if (target.audio?.ctx) {
    bindContext(false);
  }

  const start = () => {
    assertNotDisposed(disposed, 'AdaptiveMusic');
    if (playing && graph) return true;
    if (!ensureGraph()) return false;
    activePlayersByToneCtx.get(toneCtx).add(playerToken);
    try {
      syncTempo();
      playing = true;
      graph.loop.start(0);
      if (toneCtx.transport.state !== 'started') toneCtx.transport.start();
      return true;
    } catch (err) {
      teardownGraph();
      throw err;
    }
  };

  const stop = () => {
    if (!playing) return;
    playing = false;
    try { graph.loop.stop(0); } catch { /* loop already stopped */ }
    try { graph.padSynth.releaseAll(); } catch { /* synth already silent */ }
    releaseTransport();
  };

  const setMood = nextMood => {
    assertNotDisposed(disposed, 'AdaptiveMusic');
    mood = validateMood(nextMood);
    if (customBpm === null) {
      bpm = MOOD_PROFILES[mood].bpm;
    }
    rng = createRng(baseSeed ^ hashString(mood));
    if (playing) syncTempo();
    applyMixParams();
  };

  const setIntensity = level => {
    assertNotDisposed(disposed, 'AdaptiveMusic');
    intensity = clampFinite(level, 0, 1, intensity);
    applyMixParams();
  };

  const setBpm = nextBpm => {
    assertNotDisposed(disposed, 'AdaptiveMusic');
    if (nextBpm != null && !Number.isFinite(nextBpm)) return;
    customBpm = nextBpm == null ? null : clampFinite(nextBpm, 40, 240, bpm);
    bpm = customBpm ?? MOOD_PROFILES[mood].bpm;
    if (playing) syncTempo();
  };

  const setVolume = v => {
    assertNotDisposed(disposed, 'AdaptiveMusic');
    volume = clampFinite(v, 0, 2, volume);
    applyMixParams();
  };

  const attachToEngine = (nextEngine, attachOpts = {}) => {
    assertNotDisposed(disposed, 'AdaptiveMusic');
    const ao = normalizeOpts(attachOpts);
    const nextTarget = resolveAudioTarget(nextEngine);
    if (!nextTarget.audio) {
      throw new TypeError('AdaptiveMusic.attachToEngine() requires an engine (with engine.audio) or Audio instance');
    }
    const wasPlaying = playing;
    const prevTarget = target;
    const prevBus = bus;
    const prevToneCtx = toneCtx;
    const prevRawCtx = boundRawCtx;
    const prevToken = attachToken;
    const token = ++attachToken;

    teardownGraph();
    target = nextTarget;
    if (typeof ao.bus === 'string' && ao.bus) bus = ao.bus;
    toneCtx = null;
    boundRawCtx = null;

    try {
      if (target.audio.ctx) bindContext(false);
      if (ao.autoStart || wasPlaying) {
        start();
      }
    } catch (err) {
      teardownGraph();
      attachToken = prevToken;
      target = prevTarget;
      bus = prevBus;
      toneCtx = prevToneCtx;
      boundRawCtx = prevRawCtx;
      throw err;
    }

    return {
      remove() {
        if (attachToken !== token) return;
        teardownGraph();
        target = { engine: null, audio: null, ctx: null };
        toneCtx = null;
        boundRawCtx = null;
      },
    };
  };

  const isPlaying = () => playing;

  const getState = () => ({
    mood,
    intensity,
    bpm,
    volume,
    bus,
    playing,
    disposed,
  });

  const getRawAudioContext = () => toneCtx?.rawContext ?? boundRawCtx ?? target.audio?.ctx ?? null;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    attachToken++;
    teardownGraph();
    target = { engine: null, audio: null, ctx: null };
    toneCtx = null;
    boundRawCtx = null;
  };

  return {
    start,
    stop,
    setMood,
    setIntensity,
    setBpm,
    setVolume,
    isPlaying,
    getState,
    getRawAudioContext,
    attachToEngine,
    remove: dispose,
    dispose,
  };
}
