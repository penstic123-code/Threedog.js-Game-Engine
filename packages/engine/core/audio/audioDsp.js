// Lightweight declarative WebAudio DSP inserts for engine.audio.addDsp(bus, spec).
// Zero external dependencies; native WebAudio nodes are allocated lazily once audio unlocks
// and wired through Audio._inserts / Audio._relink(bus) with clean bypass and idempotent removal.
import { codedError } from '../base/errorHints.js';
import { isObject } from '../base/util.js';
import { safeDisconnect } from './audioVoice.js';

const DSP_KINDS = Object.freeze([
  'lowpass', 'highpass', 'bandpass', 'lowshelf', 'highshelf', 'peaking', 'compressor', 'gain',
]);

const BIQUAD_KINDS = new Set(['lowpass', 'highpass', 'bandpass', 'lowshelf', 'highshelf', 'peaking']);

const nullProto = obj => Object.freeze(Object.assign(Object.create(null), obj));

const BIQUAD_SCHEMA = nullProto({
  frequency: { min: 20, max: 20000, def: 1000, prop: 'frequency' },
  q: { min: 0.0001, max: 1000, def: 0.7071, prop: 'Q' },
  gain: { min: -40, max: 40, def: 0, prop: 'gain' },
  detune: { min: -4800, max: 4800, def: 0, prop: 'detune' },
});

const COMPRESSOR_SCHEMA = nullProto({
  threshold: { min: -100, max: 0, def: -24, prop: 'threshold' },
  knee: { min: 0, max: 40, def: 30, prop: 'knee' },
  ratio: { min: 1, max: 20, def: 12, prop: 'ratio' },
  attack: { min: 0, max: 1, def: 0.003, prop: 'attack' },
  release: { min: 0, max: 1, def: 0.25, prop: 'release' },
});

const GAIN_SCHEMA = nullProto({
  gain: { min: 0, max: 4, def: 1, prop: 'gain' },
});

function schemaOf(kind) {
  if (BIQUAD_KINDS.has(kind)) return BIQUAD_SCHEMA;
  if (kind === 'compressor') return COMPRESSOR_SCHEMA;
  if (kind === 'gain') return GAIN_SCHEMA;
  return null;
}

function parseNumber(where, key, value, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw codedError('audio-option', `${where}: '${key}' must be a finite number in ${min}..${max}, got ${JSON.stringify(value)}`);
  }
  return value;
}

function parseFade(opts, where) {
  if (opts === undefined) return 0;
  if (!isObject(opts)) {
    throw codedError('audio-option', `${where}: opts must be an object { fade? }, got ${JSON.stringify(opts)}`);
  }
  for (const k of Object.keys(opts)) {
    if (k !== 'fade') throw codedError('audio-option', `${where}: unknown option '${k}' (only { fade } is accepted)`);
  }
  const fade = opts.fade ?? 0;
  if (typeof fade !== 'number' || !Number.isFinite(fade) || fade < 0) {
    throw codedError('audio-option', `${where}: fade must be a finite number >= 0, got ${JSON.stringify(fade)}`);
  }
  return fade;
}

function applyAudioParam(ctx, param, value, fade) {
  if (!param) return;
  const t = ctx.currentTime;
  if (param.cancelAndHoldAtTime) param.cancelAndHoldAtTime(t);
  else {
    param.cancelScheduledValues(t);
    param.setValueAtTime(param.value, t);
  }
  if (fade > 0) param.setTargetAtTime(value, t, fade / 3);
  else param.setValueAtTime(value, t);
}

/**
 * Create and register a declarative DSP insert on `bus` ('master' or any registered bus).
 * @param {any} audio
 * @param {string} bus
 * @param {import('../../types/core').DspOptions} spec
 * @returns {import('../../types/core').DspHandle}
 */
export function createDsp(audio, bus, spec) {
  if (typeof bus !== 'string' || (bus !== 'master' && !audio._vol.has(bus))) audio._bus(bus);
  if (!isObject(spec)) {
    throw codedError('audio-option', `audio.addDsp('${bus}'): spec must be an object { kind, ... }, got ${JSON.stringify(spec)}`);
  }
  const kind = spec.kind;
  const schema = typeof kind === 'string' ? schemaOf(kind) : null;
  if (!schema) {
    throw codedError('audio-option', `audio.addDsp('${bus}'): unknown kind ${JSON.stringify(kind)} (expected one of: ${DSP_KINDS.join(', ')})`);
  }
  if (spec.bypassed !== undefined && typeof spec.bypassed !== 'boolean') {
    throw codedError('audio-option', `audio.addDsp('${bus}'): 'bypassed' must be a boolean, got ${JSON.stringify(spec.bypassed)}`);
  }
  const state = {};
  for (const [k, def] of Object.entries(schema)) state[k] = def.def;
  const allowedKeys = Object.keys(schema);
  for (const [k, v] of Object.entries(spec)) {
    if (k === 'kind' || k === 'bypassed') continue;
    if (!Object.hasOwn(schema, k)) {
      throw codedError('audio-option', `audio.addDsp('${bus}', { kind: '${kind}' }): unknown parameter '${k}' (valid: ${allowedKeys.join(', ')})`);
    }
    if (v !== undefined) state[k] = parseNumber(`audio.addDsp('${bus}', { kind: '${kind}' })`, k, v, schema[k].min, schema[k].max);
  }

  const make = ctx => {
    let node;
    if (BIQUAD_KINDS.has(kind)) {
      node = ctx.createBiquadFilter();
      node.type = kind;
    } else if (kind === 'compressor') {
      node = ctx.createDynamicsCompressor();
    } else {
      node = ctx.createGain();
    }
    for (const [k, def] of Object.entries(schema)) {
      if (node[def.prop]) node[def.prop].value = state[k];
    }
    return node;
  };

  const entry = { bus, make, node: null, bypassed: spec.bypassed ?? false, dsp: true, kind };
  audio._inserts.push(entry);
  if (audio.ctx) {
    entry.node = make(audio.ctx);
    if (!entry.bypassed) audio._relink(bus);
  }

  return {
    get kind() { return kind; },
    get bus() { return bus; },
    get bypassed() { return entry.bypassed; },
    get params() { return { ...state }; },
    set(patch, opts) {
      const where = `audio.addDsp('${bus}', { kind: '${kind}' }).set()`;
      if (!isObject(patch)) {
        throw codedError('audio-option', `${where}: patch must be an object, got ${JSON.stringify(patch)}`);
      }
      const fade = parseFade(opts, where);
      const next = [];
      for (const [k, v] of Object.entries(patch)) {
        if (!Object.hasOwn(schema, k)) {
          throw codedError('audio-option', `${where}: unknown parameter '${k}' (valid: ${allowedKeys.join(', ')})`);
        }
        if (v !== undefined) next.push([k, parseNumber(where, k, v, schema[k].min, schema[k].max)]);
      }
      if (!audio._inserts.includes(entry)) return;
      for (const [k, v] of next) {
        state[k] = v;
        if (audio.ctx && entry.node) applyAudioParam(audio.ctx, entry.node[schema[k].prop], v, fade);
      }
    },
    bypass(on = true) {
      if (typeof on !== 'boolean') {
        throw codedError('audio-option', `audio.addDsp('${bus}').bypass(): argument must be a boolean, got ${JSON.stringify(on)}`);
      }
      if (!audio._inserts.includes(entry) || entry.bypassed === on) return;
      entry.bypassed = on;
      if (audio.ctx && entry.node && (bus === 'master' || audio._duckNodes[bus])) audio._relink(bus);
    },
    remove() {
      if (!audio._inserts.includes(entry)) return;
      const node = entry.node;
      audio._unwire(entry);
      entry.node = null;
      safeDisconnect(node);
    },
  };
}

/** Concise DSP summary for audio.info when at least one DSP insert exists; null when none. */
export function dspInfo(audio) {
  let count = 0, active = 0;
  const buses = {};
  for (const e of audio._inserts) {
    if (!e.dsp) continue;
    count++;
    if (!e.bypassed) active++;
    buses[e.bus] = Object.hasOwn(buses, e.bus) ? buses[e.bus] + 1 : 1;
  }
  return count ? { count, active, buses } : null;
}
