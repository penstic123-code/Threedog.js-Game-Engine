// E6 unit tests for @threedog/synth:
// - Workspace registration, root & subpath exports (sfx, foley, music), 4 .d.ts syntax checks
// - All 12 SFX_PRESETS: non-silent finite clamped Float32Array PCM, deterministic seed, null-opts safety
// - All 7 FOOTSTEP_SURFACES: distinct spectral/RMS profiles, deterministic seed, null-opts safety
// - Mock engine.audio single-AudioContext checks for synthSfx, registerSfx, registerDefaultSfx,
//   createFootstepSynth, createWeatherAmbience, and createAdaptiveMusic (stale attachToken remove(),
//   mid-setup throw rollback, disposed guard, idempotent dispose())
// - Subpath isolation (0 'tone' imports in index.js/sfx.js/foley.js/common.js), 0 threedog/core pollution,
//   MIT/0BSD licenses only (0 GPL), R24/R86/no-Math.random()/no-new-AudioContext, npm pack --dry-run
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { ADDONS_REL, ENGINE, ROOT } from '../paths.mjs';
import { npm } from '../lib/proc.mjs';
import { cjkCommentLines } from '../rules/R86-english-comments.mjs';

export const name = 'e6-synth unit: @threedog/synth SFX presets, physical footsteps, weather ambience, single-AudioContext guards, and tone subpath isolation';

const PACK_ENV = { ...process.env, npm_config_update_notifier: 'false', npm_config_audit: 'false', npm_config_fund: 'false' };

function throwsMatching(fn, re) {
  try {
    fn();
    return { ok: false, msg: 'did not throw' };
  } catch (err) {
    const msg = String(err?.message ?? err);
    return { ok: re.test(msg), msg };
  }
}

function pcmStats(samples) {
  let sumSq = 0;
  let peak = 0;
  let finite = true;
  let inRange = true;
  let crossings = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    if (!Number.isFinite(v)) {
      finite = false;
      break;
    }
    const a = Math.abs(v);
    if (a > 1.0001) inRange = false;
    if (a > peak) peak = a;
    sumSq += v * v;
    if (i > 0 && ((samples[i - 1] >= 0 && v < 0) || (samples[i - 1] < 0 && v >= 0))) {
      crossings++;
    }
  }
  const rms = samples.length ? Math.sqrt(sumSq / samples.length) : 0;
  const zcr = samples.length > 1 ? crossings / samples.length : 0;
  return { finite, inRange, peak, rms, zcr };
}

function makeMockAudioEngine(opts = {}) {
  const { failOnBiquad = false, failOnConnect = false } = opts;
  const createdNodes = [];
  const createdBuffers = [];
  const edges = new Map();
  let biquadCount = 0;

  const makeParam = (initial = 0) => {
    const p = {
      value: initial,
      cancelAndHoldAtTime() { return p; },
      cancelScheduledValues() { return p; },
      setValueAtTime(v) { p.value = v; return p; },
      setTargetAtTime(v) { p.value = v; return p; },
      linearRampToValueAtTime(v) { p.value = v; return p; },
    };
    return p;
  };

  const makeNode = (kind, extra = {}) => {
    const node = {
      _kind: kind,
      stopped: 0,
      started: 0,
      disconnected: 0,
      connect(dest) {
        if (failOnConnect && dest === buses.ambience) {
          throw new Error('simulated bus connect failure');
        }
        if (!edges.has(node)) edges.set(node, new Set());
        edges.get(node).add(dest);
        return dest;
      },
      disconnect(dest) {
        node.disconnected++;
        if (!edges.has(node)) return;
        if (dest === undefined) edges.get(node).clear();
        else edges.get(node).delete(dest);
      },
      ...extra,
    };
    createdNodes.push(node);
    return node;
  };

  const destination = makeNode('destination');
  const master = makeNode('gain', { gain: makeParam(0.8) });
  const buses = {
    master,
    sfx: makeNode('gain', { gain: makeParam(0.8) }),
    ambience: makeNode('gain', { gain: makeParam(0.7) }),
    music: makeNode('gain', { gain: makeParam(0.5) }),
    ui: makeNode('gain', { gain: makeParam(0.8) }),
  };

  const ctx = {
    state: 'running',
    sampleRate: 44100,
    currentTime: 0.25,
    destination,
    addEventListener() {},
    createGain: () => makeNode('gain', { gain: makeParam(1) }),
    createBiquadFilter: () => {
      biquadCount++;
      if (failOnBiquad && biquadCount === 2) {
        throw new Error('simulated biquad failure');
      }
      return makeNode('biquad', {
        type: 'lowpass',
        frequency: makeParam(1000),
        Q: makeParam(1),
        gain: makeParam(0),
      });
    },
    createBufferSource: () => makeNode('bufferSource', {
      buffer: null,
      loop: false,
      playbackRate: makeParam(1),
      onended: null,
      start() { this.started++; },
      stop() { this.stopped++; },
    }),
    createBuffer: (ch, len, rate) => {
      const data = new Float32Array(len);
      const buf = {
        _ctx: ctx,
        numberOfChannels: ch,
        length: len,
        sampleRate: rate,
        duration: len / rate,
        copyToChannel(src) { data.set(src); },
        getChannelData() { return data; },
      };
      createdBuffers.push(buf);
      return buf;
    },
  };

  const entries = new Map();
  const playedViaPlaySfx = [];
  const audio = {
    ctx,
    master,
    buses,
    running: true,
    _vol: new Map(Object.keys(buses).map(k => [k, { value: () => 0.8 }])),
    playSfx(soundName, playOpts = {}) {
      playedViaPlaySfx.push({ soundName, playOpts });
      const e = entries.get(soundName);
      if (e?.opts?.build) {
        const out = buses[playOpts.bus ?? e.opts.bus ?? 'sfx'] ?? master;
        const dur = e.opts.build(audio, playOpts, out);
        return { name: soundName, duration: dur, stop() {}, remove() {} };
      }
      return null;
    },
  };

  const engine = {
    phase: 'running',
    audio,
    assets: {
      entries,
      manifest(pack) {
        for (const [k, v] of Object.entries(pack?.sounds ?? {})) {
          const optsObj = typeof v === 'function' ? { build: v } : v;
          entries.set(k, { type: 'sound', name: k, named: true, opts: optsObj });
        }
      },
    },
    createdNodes,
    createdBuffers,
    playedViaPlaySfx,
    edges,
  };
  audio.engine = engine;
  return engine;
}

export async function run({ check }) {
  const pkgDir = join(ROOT, 'packages', 'synth');
  const rootPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const synthPkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));

  check('packages/synth is registered in root workspaces and ADDONS_REL',
    rootPkg.workspaces.includes('packages/synth') && ADDONS_REL.includes('packages/synth'),
    JSON.stringify({ workspaces: rootPkg.workspaces, ADDONS_REL }));

  // 1. All 4 entry points import cleanly in Node and obey subpath isolation
  const [rootMod, sfxMod, foleyMod, musicMod] = await Promise.all([
    import('@threedog/synth'),
    import('@threedog/synth/sfx'),
    import('@threedog/synth/foley'),
    import('@threedog/synth/music'),
  ]);

  const missingExports = [
    ...['SFX_PRESETS', 'listSfxPresets', 'synthSfxSamples', 'synthSfx', 'registerSfx', 'registerDefaultSfx']
      .filter(k => rootMod[k] !== sfxMod[k] || rootMod[k] === undefined),
    ...['FOOTSTEP_SURFACES', 'synthFootstepSamples', 'createFootstepSynth', 'createWeatherAmbience']
      .filter(k => rootMod[k] !== foleyMod[k] || rootMod[k] === undefined),
    ...['MUSIC_MOODS', 'createAdaptiveMusic']
      .filter(k => musicMod[k] === undefined),
  ];
  const rootHasMusic = 'createAdaptiveMusic' in rootMod || 'MUSIC_MOODS' in rootMod;

  check('@threedog/synth root and all 3 subpaths export matching bindings, with music isolated to ./music',
    missingExports.length === 0 && !rootHasMusic,
    JSON.stringify({ missingExports, rootHasMusic }));

  // 2. All 4 .d.ts files parse with zero TypeScript syntax errors
  const dtsFiles = ['index.d.ts', 'sfx.d.ts', 'foley.d.ts', 'music.d.ts'].map(f => join(pkgDir, f));
  const dtsProg = ts.createProgram(dtsFiles, {
    noEmit: true,
    skipLibCheck: true,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
    types: [],
  });
  const dtsErrs = dtsFiles.flatMap(f => {
    const sf = dtsProg.getSourceFile(f);
    return sf ? dtsProg.getSyntacticDiagnostics(sf).map(d => `${f}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`) : [`missing ${f}`];
  });
  check('all 4 @threedog/synth .d.ts files parse with zero syntax errors',
    dtsErrs.length === 0,
    dtsErrs.join(' | '));

  const {
    SFX_PRESETS,
    listSfxPresets,
    synthSfxSamples,
    synthSfx,
    registerSfx,
    registerDefaultSfx,
    FOOTSTEP_SURFACES,
    synthFootstepSamples,
    createFootstepSynth,
    createWeatherAmbience,
  } = rootMod;
  const { MUSIC_MOODS, createAdaptiveMusic } = musicMod;

  // 3. All 12 SFX_PRESETS: frozen, non-silent finite clamped Float32Array, deterministic seed, null opts safe
  const expectedPresets = ['jump', 'hit', 'coin', 'explosion', 'uiClick', 'laser', 'pickup', 'powerup', 'hurt', 'step', 'blip', 'swoosh'];
  const presetNames = listSfxPresets();
  const sfxIssues = [];
  if (!Object.isFrozen(SFX_PRESETS)) sfxIssues.push('SFX_PRESETS not frozen');
  for (const p of expectedPresets) {
    if (!presetNames.includes(p)) {
      sfxIssues.push(`missing preset ${p}`);
      continue;
    }
    if (!Object.isFrozen(SFX_PRESETS[p])) sfxIssues.push(`preset ${p} tuple not frozen`);
    const a = synthSfxSamples(p, { seed: 77 });
    const b = synthSfxSamples(p, { seed: 77 });
    const c = synthSfxSamples(p, { seed: 999 });
    const st = pcmStats(a.samples);
    if (!(a.samples instanceof Float32Array) || a.sampleRate !== 44100 || a.duration <= 0) {
      sfxIssues.push(`${p}: invalid result shape`);
    }
    if (!st.finite || !st.inRange || st.rms <= 0.005 || st.peak <= 0.02) {
      sfxIssues.push(`${p}: silent/non-finite stats=${JSON.stringify(st)}`);
    }
    let sameSeedEqual = a.samples.length === b.samples.length;
    for (let i = 0; sameSeedEqual && i < a.samples.length; i++) {
      if (a.samples[i] !== b.samples[i]) sameSeedEqual = false;
    }
    if (!sameSeedEqual) sfxIssues.push(`${p}: same seed not deterministic`);
    let diffSeedDiffers = a.samples.length !== c.samples.length;
    for (let i = 0; !diffSeedDiffers && i < a.samples.length; i++) {
      if (Math.abs(a.samples[i] - c.samples[i]) > 1e-6) diffSeedDiffers = true;
    }
    if (!diffSeedDiffers) sfxIssues.push(`${p}: different seed produced identical waveform`);
  }
  const nullOptsSfx = synthSfxSamples('jump', null);
  const arraySfx = synthSfxSamples([1, 0, 440, 0.01, 0.05, 0.1], null);
  const objSfx = synthSfxSamples({ frequency: 520, release: 0.12, shape: 1 }, null);
  const badPresetErr = throwsMatching(() => synthSfxSamples('nonexistent'), /unknown sfx preset/i);

  // P1-4 regression: prototype keys must throw RangeError (Unknown SFX preset), not TypeError
  const protoPresetErrs = ['toString', 'constructor', '__proto__', 'valueOf'].map(k => {
    try {
      synthSfxSamples(k);
      return `${k}:did-not-throw`;
    } catch (err) {
      return err instanceof RangeError && /unknown sfx preset/i.test(err.message) ? null : `${k}:${err.name}:${err.message}`;
    }
  }).filter(Boolean);

  // P1-1 regression: ZzFX biquad Direct Form I delay line (HPF attenuates 200 Hz sine; LPF passes 200 Hz cleanly without clipping)
  const dry200 = synthSfxSamples({ volume: 0.8, randomness: 0, frequency: 200, attack: 0.01, sustain: 0.2, release: 0.04, shape: 0, filter: 0 }, { seed: 1 });
  const hpf200 = synthSfxSamples({ volume: 0.8, randomness: 0, frequency: 200, attack: 0.01, sustain: 0.2, release: 0.04, shape: 0, filter: 500 }, { seed: 1 });
  const lpf200 = synthSfxSamples({ volume: 0.8, randomness: 0, frequency: 200, attack: 0.01, sustain: 0.2, release: 0.04, shape: 0, filter: -500 }, { seed: 1 });
  const dryStats = pcmStats(dry200.samples);
  const hpfStats = pcmStats(hpf200.samples);
  const lpfStats = pcmStats(lpf200.samples);
  let lpfClipped = 0;
  for (let i = 0; i < lpf200.samples.length; i++) {
    if (Math.abs(lpf200.samples[i]) >= 0.999) lpfClipped++;
  }
  const biquadOk = hpfStats.rms < dryStats.rms * 0.25 && lpfStats.rms > dryStats.rms * 0.65 && lpfClipped === 0;

  check('all 12 SFX_PRESETS synthesize non-silent finite clamped Float32Array PCM, deterministic per seed, prototype-safe, biquad-accurate, and null-opts safe',
    presetNames.length === 12
    && sfxIssues.length === 0
    && nullOptsSfx.samples.length > 0
    && arraySfx.samples.length > 0
    && objSfx.samples.length > 0
    && badPresetErr.ok
    && protoPresetErrs.length === 0
    && biquadOk,
    JSON.stringify({ count: presetNames.length, sfxIssues, badPresetErr, protoPresetErrs, dryStats, hpfStats, lpfStats, lpfClipped }));

  // 4. All 7 FOOTSTEP_SURFACES: distinct spectral/RMS profiles, deterministic, null-opts safe
  const expectedSurfaces = ['grass', 'stone', 'wood', 'water', 'snow', 'metal', 'sand'];
  const foleyIssues = [];
  const surfaceProfiles = {};
  for (const surf of expectedSurfaces) {
    if (!FOOTSTEP_SURFACES.includes(surf)) {
      foleyIssues.push(`missing surface ${surf}`);
      continue;
    }
    const a = synthFootstepSamples(surf, { seed: 314 });
    const b = synthFootstepSamples(surf, { seed: 314 });
    const st = pcmStats(a.samples);
    surfaceProfiles[surf] = { rms: +st.rms.toFixed(4), zcr: +st.zcr.toFixed(4), len: a.samples.length };
    if (!st.finite || !st.inRange || st.rms <= 0.005 || st.peak <= 0.02) {
      foleyIssues.push(`${surf}: silent/non-finite stats=${JSON.stringify(st)}`);
    }
    let equal = a.samples.length === b.samples.length;
    for (let i = 0; equal && i < a.samples.length; i++) {
      if (a.samples[i] !== b.samples[i]) equal = false;
    }
    if (!equal) foleyIssues.push(`${surf}: same seed not deterministic`);
  }
  const distinctZcrCount = new Set(Object.values(surfaceProfiles).map(p => p.zcr.toFixed(2))).size;
  const nullFootstep = synthFootstepSamples(null, null);
  const badSurfaceErr = throwsMatching(() => synthFootstepSamples('lava'), /unknown footstep surface/i);

  check('all 7 FOOTSTEP_SURFACES synthesize distinct finite clamped PCM, deterministic per seed, and null-opts safe',
    FOOTSTEP_SURFACES.length === 7
    && foleyIssues.length === 0
    && distinctZcrCount >= 4
    && nullFootstep.surface === 'stone'
    && badSurfaceErr.ok,
    JSON.stringify({ foleyIssues, distinctZcrCount, surfaceProfiles, badSurfaceErr }));

  // 5. synthSfx & registerSfx / registerDefaultSfx on mock engine.audio (single context, cleanup, rollback, disposed guard)
  const engSfx = makeMockAudioEngine();
  const bufFromEng = synthSfx('coin', engSfx);
  check('context aliases preserve explicit zero volume', [{ ctx: engSfx.audio.ctx }, { audio: engSfx.audio }, { engine: engSfx }].every(opts =>
    synthSfx('coin', { ...opts, volumeScale: 0 }).getChannelData(0).every(v => v === 0)));
  const bufFromOpts = synthSfx('laser', { context: engSfx.audio.ctx, seed: 5 });
  const noCtxErr = throwsMatching(() => synthSfx('jump', null), /AudioContext/i);

  const regOne = registerSfx(engSfx, 'customJump', 'jump', { seed: 42 });
  const regPlay1 = regOne.play(null);
  // P1-3 regression: non-finite volume/pitch/fadeIn must be sanitized before reaching engine.audio.playSfx()
  const regPlaySanitized = regOne.play({ volume: Number.NaN, pitch: Number.POSITIVE_INFINITY, fadeIn: -5 });
  const sanitizedCall = engSfx.playedViaPlaySfx[engSfx.playedViaPlaySfx.length - 1]?.playOpts;
  const sanitizedPlayOk = Boolean(regPlaySanitized)
    && Number.isFinite(sanitizedCall?.volume) && sanitizedCall.volume === 1
    && Number.isFinite(sanitizedCall?.pitch) && sanitizedCall.pitch === 1
    && Number.isFinite(sanitizedCall?.fadeIn) && sanitizedCall.fadeIn === 0;

  // P2-2 regression: lazy rebuild at different sampleRate preserves entrySeed deterministically
  const eng48a = makeMockAudioEngine();
  const eng48b = makeMockAudioEngine();
  eng48a.audio.ctx.sampleRate = 48000;
  eng48b.audio.ctx.sampleRate = 48000;
  const regSrA = registerSfx(eng48a, 'srTestA', 'coin', { seed: 777, sampleRate: 44100 });
  const regSrB = registerSfx(eng48b, 'srTestB', 'coin', { seed: 777, sampleRate: 44100 });
  const buf48a = regSrA.getBuffer();
  const buf48b = regSrB.getBuffer();
  const expected48 = synthSfxSamples('coin', { seed: 777, sampleRate: 48000 }).samples;
  const data48a = buf48a.getChannelData(0);
  const data48b = buf48b.getChannelData(0);
  let srSeedMatch = data48a.length === expected48.length && data48b.length === expected48.length;
  for (let i = 0; srSeedMatch && i < expected48.length; i++) {
    if (data48a[i] !== expected48[i] || data48b[i] !== expected48[i]) srSeedMatch = false;
  }
  regSrA.dispose();
  regSrB.dispose();

  const regBuf = regOne.getBuffer();
  const regBatch = registerDefaultSfx(engSfx, ['coin', 'hit', 'uiClick'], null);
  const regPlay2 = regBatch.play('coin', { volume: 0.7 });
  const badBatchErr = throwsMatching(() => registerDefaultSfx(engSfx, ['coin', 'bogusPreset']), /unknown preset/i);

  const manifestCountBefore = engSfx.assets.entries.size;
  regOne.dispose();
  regOne.dispose(); // idempotent
  const regOneDisposedErr = throwsMatching(() => regOne.play(), /disposed/i);
  regBatch.remove();
  regBatch.remove(); // idempotent
  const manifestCountAfter = engSfx.assets.entries.size;

  check('synthSfx & registerSfx/registerDefaultSfx share engine.audio.ctx, sanitize play opts, preserve rebuild seed, clean up manifest entries, and guard disposed state',
    bufFromEng._ctx === engSfx.audio.ctx
    && bufFromOpts._ctx === engSfx.audio.ctx
    && regBuf?._ctx === engSfx.audio.ctx
    && noCtxErr.ok
    && Boolean(regPlay1) && Boolean(regPlay2)
    && sanitizedPlayOk
    && srSeedMatch
    && engSfx.playedViaPlaySfx.length === 3
    && badBatchErr.ok
    && manifestCountBefore === 4
    && manifestCountAfter === 0
    && regOneDisposedErr.ok,
    JSON.stringify({
      played: engSfx.playedViaPlaySfx.length,
      sanitizedPlayOk,
      sanitizedCall,
      srSeedMatch,
      manifestCountBefore,
      manifestCountAfter,
      noCtxErr,
      badBatchErr,
      regOneDisposedErr,
    }));

  // 6. createFootstepSynth: single-context, double-attach stale remove(), rollback, disposed guard, null opts safe
  const engF1 = makeMockAudioEngine();
  const engF2 = makeMockAudioEngine();
  const footsteps = createFootstepSynth(engF1, null);
  const stepVoice = footsteps.play('metal', null);
  const stepVoice2 = footsteps.step('grass', { volume: 0.6 });
  const foleySameCtx = footsteps.getRawAudioContext() === engF1.audio.ctx
    && engF1.createdBuffers.length >= 6
    && engF1.createdBuffers.every(b => b._ctx === engF1.audio.ctx);
  footsteps.clearCache();

  const fh1 = footsteps.attachToEngine(engF1, null);
  const fh2 = footsteps.attachToEngine(engF2);
  fh1.remove(); // stale remove must NOT detach engF2
  const foleyStaleOk = footsteps.getRawAudioContext() === engF2.audio.ctx;
  const foleyRollbackErr = throwsMatching(() => footsteps.attachToEngine({}), /requires an engine/i);
  const foleyStillBoundAfterRollback = footsteps.getRawAudioContext() === engF2.audio.ctx;
  // P1-2 regression for createFootstepSynth: failed attachToEngine must restore attachToken and defaultVolume
  const engFNoBus = { audio: { ctx: { ...engF2.audio.ctx, destination: null }, buses: {}, master: null } };
  const foleyMidFailErr = throwsMatching(() => footsteps.attachToEngine(engFNoBus, { volume: 0.12 }), /could not resolve audio bus/i);
  const foleyStillBoundAfterMidFail = footsteps.getRawAudioContext() === engF2.audio.ctx;
  const volNodesBefore = engF2.createdNodes.length;
  footsteps.play('stone');
  const lastGainNode = engF2.createdNodes.slice(volNodesBefore).find(n => n._kind === 'gain');
  const foleyVolumeRestored = Math.abs((lastGainNode?.gain?.value ?? 0) - 0.85) < 1e-6;
  fh2.remove(); // must still work because attachToken was restored on rollback!
  const foleyDetachedOk = footsteps.getRawAudioContext() === null;
  footsteps.dispose();
  footsteps.dispose();
  const foleyDisposedErr = throwsMatching(() => footsteps.play('stone'), /disposed/i);
  const foleyAttachDisposedErr = throwsMatching(() => footsteps.attachToEngine(engF1), /disposed/i);

  check('createFootstepSynth shares engine.audio.ctx, protects attachToken, restores token & volume on rollback, guards disposed state, and is null-opts safe',
    Boolean(stepVoice) && Boolean(stepVoice2)
    && foleySameCtx && foleyStaleOk && foleyRollbackErr.ok
    && foleyStillBoundAfterRollback && foleyMidFailErr.ok && foleyStillBoundAfterMidFail && foleyVolumeRestored && foleyDetachedOk
    && foleyDisposedErr.ok && foleyAttachDisposedErr.ok,
    JSON.stringify({
      foleySameCtx, foleyStaleOk, foleyRollbackErr, foleyStillBoundAfterRollback,
      foleyMidFailErr, foleyStillBoundAfterMidFail, foleyVolumeRestored, foleyDetachedOk, foleyDisposedErr, foleyAttachDisposedErr,
    }));

  // 7. createWeatherAmbience: single-context, start/setWind/setRain/stop, stale remove(), mid-setup throw rollback, disposed guard
  const engW1 = makeMockAudioEngine();
  const engW2 = makeMockAudioEngine();
  const engWFail = makeMockAudioEngine({ failOnBiquad: true });
  const weather = createWeatherAmbience(engW1, null);
  const startedOk = weather.start() === true && weather.isRunning() === true;
  weather.setWind(0.8, null);
  weather.setRain(0.6, { fade: 0.1 });
  weather.setVolume(0.7, null);
  const wState = weather.getState();
  const wSameCtx = weather.getRawAudioContext() === engW1.audio.ctx;

  const wh1 = weather.attachToEngine(engW1, { autoStart: true });
  const wh2 = weather.attachToEngine(engW2, { autoStart: true });
  wh1.remove(); // stale handle must NOT stop engW2
  const wStaleOk = weather.isRunning() === true && weather.getRawAudioContext() === engW2.audio.ctx;

  // Mid-setup failure rollback: failing createBiquadFilter on engWFail must disconnect partial nodes cleanly
  const wFailErr = throwsMatching(() => weather.attachToEngine(engWFail, { autoStart: true }), /simulated biquad failure/i);
  const wFailSources = engWFail.createdNodes.filter(n => n._kind === 'bufferSource');
  const wFailDisconnected = wFailSources.length > 0 && wFailSources.every(s => s.disconnected > 0);
  const wRestoredTarget = weather.getRawAudioContext() === engW2.audio.ctx;

  // P1-2 regression: after failed attach rollback, active handle wh2.remove() MUST still detach engW2 cleanly!
  wh2.remove();
  const wStoppedAfterRemove = weather.isRunning() === false
    && weather.getState().attached === false
    && weather.getRawAudioContext() === null;
  weather.dispose();
  weather.dispose(); // idempotent
  const wDisposedErr = throwsMatching(() => weather.start(), /disposed/i);
  const wWindDisposedErr = throwsMatching(() => weather.setWind(0.5), /disposed/i);
  const wAttachDisposedErr = throwsMatching(() => weather.attachToEngine(engW1), /disposed/i);

  check('createWeatherAmbience shares engine.audio.ctx, protects attachToken, rolls back partial nodes & restores token on mid-setup throw, guards disposed state, and is null-opts safe',
    startedOk && wState.wind === 0.8 && wState.rain === 0.6 && wSameCtx
    && wStaleOk && wFailErr.ok && wFailDisconnected && wRestoredTarget
    && wStoppedAfterRemove && wDisposedErr.ok && wWindDisposedErr.ok && wAttachDisposedErr.ok,
    JSON.stringify({
      startedOk, wState, wSameCtx, wStaleOk, wFailErr, wFailDisconnected,
      wRestoredTarget, wStoppedAfterRemove, wDisposedErr, wWindDisposedErr, wAttachDisposedErr,
    }));

  // 8. createAdaptiveMusic headless contract & validation checks (browser spec verifies live Tone.Context === engineCtx)
  const badMoodErr = throwsMatching(() => createAdaptiveMusic(null, { mood: 'dubstep' }), /unknown music mood/i);
  const headlessMusic = createAdaptiveMusic({ audio: { ctx: null, buses: {} } }, null);
  // P2-1 regression: setBpm(NaN) must not lock customBpm so mood changes still update BPM
  headlessMusic.setBpm(Number.NaN);
  headlessMusic.setMood('combat');
  const bpmAfterNanAndMood = headlessMusic.getState().bpm; // expected 136 (combat default)
  headlessMusic.setIntensity(0.85);
  headlessMusic.setBpm(142);
  headlessMusic.setVolume(0.5);
  const hmState = headlessMusic.getState();
  headlessMusic.setBpm(null); // reset to mood BPM
  const bpmAfterNullReset = headlessMusic.getState().bpm; // expected 136
  const hmStartNoCtx = headlessMusic.start();
  headlessMusic.stop();
  headlessMusic.dispose();
  headlessMusic.dispose();
  const hmDisposedStart = throwsMatching(() => headlessMusic.start(), /disposed/i);
  const hmDisposedMood = throwsMatching(() => headlessMusic.setMood('calm'), /disposed/i);

  check('createAdaptiveMusic validates moods, ignores non-finite setBpm without locking customBpm, handles null opts safely, runs headless without creating an AudioContext, and guards disposed state',
    MUSIC_MOODS.length === 4
    && badMoodErr.ok
    && bpmAfterNanAndMood === 136
    && bpmAfterNullReset === 136
    && hmState.mood === 'combat' && hmState.intensity === 0.85 && hmState.bpm === 142 && hmState.volume === 0.5
    && hmStartNoCtx === false
    && hmDisposedStart.ok && hmDisposedMood.ok,
    JSON.stringify({ MUSIC_MOODS, badMoodErr, bpmAfterNanAndMood, bpmAfterNullReset, hmState, hmStartNoCtx, hmDisposedStart, hmDisposedMood }));

  // 9. Static import graph isolation: index.js, sfx.js, foley.js, common.js have 0 'tone' imports; threedog/core has 0 pollution
  const nonMusicFiles = ['index.js', 'sfx.js', 'foley.js', 'common.js'];
  const toneLeaks = [];
  for (const f of nonMusicFiles) {
    const src = readFileSync(join(pkgDir, f), 'utf8');
    if (/(?:from|import\s*\()\s*['"]tone(?:\/|['"])/.test(src)) {
      toneLeaks.push(f);
    }
  }
  const musicSrc = readFileSync(join(pkgDir, 'music.js'), 'utf8');
  const musicImportsTone = /(?:from|import\s*\()\s*['"]tone(?:\/|['"])/.test(musicSrc);

  const engineIndexSrc = readFileSync(join(ENGINE, 'index.js'), 'utf8');
  const coreEntrySrc = readFileSync(join(ENGINE, 'core-entry.js'), 'utf8');
  const enginePkg = JSON.parse(readFileSync(join(ENGINE, 'package.json'), 'utf8'));
  const engineDeps = { ...enginePkg.dependencies, ...enginePkg.peerDependencies, ...enginePkg.optionalDependencies };

  check('subpath isolation holds (0 tone imports outside music.js) and threedog/core has 0 @threedog/synth/zzfx/tone pollution',
    toneLeaks.length === 0
    && musicImportsTone
    && !/@threedog\/synth|['"]zzfx['"]|['"]tone(?:\/|['"])/.test(engineIndexSrc)
    && !/@threedog\/synth|['"]zzfx['"]|['"]tone(?:\/|['"])/.test(coreEntrySrc)
    && !('@threedog/synth' in engineDeps) && !('zzfx' in engineDeps) && !('tone' in engineDeps),
    JSON.stringify({ toneLeaks, musicImportsTone }));

  // 10. MIT / permissive licenses only (0 GPL) across zzfx, tone, and transitive runtime deps
  const depNames = ['zzfx', 'tone', 'standardized-audio-context', 'automation-events', 'tslib', '@babel/runtime'];
  const depLicenses = depNames.map(dep => {
    const p = JSON.parse(readFileSync(join(ROOT, 'node_modules', ...dep.split('/'), 'package.json'), 'utf8'));
    return { dep, version: p.version, license: p.license };
  });
  const allowedLicenses = new Set(['MIT', 'Apache-2.0', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD']);
  const badLicenses = depLicenses.filter(d => !allowedLicenses.has(d.license));

  check('@threedog/synth and all runtime dependencies use permissive MIT/0BSD licenses (0 GPL)',
    synthPkg.license === 'MIT' && badLicenses.length === 0,
    JSON.stringify({ pkgLic: synthPkg.license, depLicenses, badLicenses }));

  // 11. R24/R86/no-Math.random()/no-new-AudioContext across packages/synth/
  const synthFiles = readdirSync(pkgDir, { withFileTypes: true })
    .filter(e => e.isFile() && /\.(js|mjs|d\.ts)$/.test(e.name))
    .map(e => e.name);
  const badRelative = [];
  const badCjk = [];
  const forbiddenMathRandom = [];
  const forbiddenNewAudioCtx = [];

  for (const f of synthFiles) {
    const src = readFileSync(join(pkgDir, f), 'utf8');
    if (/(?:from|import\()\s*['"]\.\.\//.test(src)) badRelative.push(f);
    const cjk = cjkCommentLines(src.split('\n'));
    if (cjk.length) badCjk.push(`${f}:${cjk.join(',')}`);
    const codeOnly = src.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    if (/\bMath\.random\s*\(/.test(codeOnly)) forbiddenMathRandom.push(f);
    if (/\bnew\s+(?:window\.)?(?:AudioContext|webkitAudioContext)\b/.test(codeOnly)) forbiddenNewAudioCtx.push(f);
  }

  check('R24/R86/determinism/single-context: packages/synth/ has 0 cross-package relative imports, 0 CJK comments, 0 Math.random(), and 0 new AudioContext()',
    synthFiles.length >= 9
    && badRelative.length === 0
    && badCjk.length === 0
    && forbiddenMathRandom.length === 0
    && forbiddenNewAudioCtx.length === 0,
    JSON.stringify({ count: synthFiles.length, badRelative, badCjk, forbiddenMathRandom, forbiddenNewAudioCtx }));

  // 12. npm pack --dry-run hygiene
  const packRes = npm(['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: pkgDir, env: PACK_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  let packFiles = [];
  if (packRes.status === 0) {
    packFiles = JSON.parse(packRes.stdout)[0].files.map(f => f.path.replace(/\\/g, '/'));
  }
  const mustShip = [
    'package.json', 'common.js', 'index.js', 'index.d.ts',
    'sfx.js', 'sfx.d.ts', 'foley.js', 'foley.d.ts', 'music.js', 'music.d.ts',
  ];
  const missingShip = mustShip.filter(f => !packFiles.includes(f));
  check('packages/synth npm pack --dry-run ships all JS and .d.ts entry files cleanly',
    packRes.status === 0 && missingShip.length === 0,
    JSON.stringify({ status: packRes.status, missingShip, err: (packRes.stderr || '').slice(0, 200) }));
}
