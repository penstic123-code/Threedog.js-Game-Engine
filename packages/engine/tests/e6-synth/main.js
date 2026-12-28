// Browser WebAudio integration harness for @threedog/synth (SFX + foley + weather + optional Tone adaptive music).
// Verifies strict single-AudioContext equality (Tone rawContext === engine.audio.ctx), DSP integration, and leak-free teardown.
import { createEngine } from 'threedog';
import {
  synthSfx,
  registerSfx,
  registerDefaultSfx,
  createFootstepSynth,
  createWeatherAmbience,
} from '@threedog/synth';
import { createAdaptiveMusic } from '@threedog/synth/music';

const engine = window.engine = createEngine({
  canvas: document.getElementById('view'),
  headless: true,
  ui: { loading: false },
  urlState: false,
  saveKey: 'e6-synth-browser',
});
engine.start();

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

window.runE6SynthSuite = async () => {
  const audioCtxCountBefore = window.__e6AudioCtxCount;
  const engineCtx = engine.audio.ctx;
  if (!engineCtx || engine.audio.ctx.state !== 'running') {
    return { ok: false, stage: 'audio-locked', state: engineCtx?.state ?? null, audioCtxCountBefore };
  }

  // 1. Install real WebAudio DSP inserts on engine.audio buses
  const sfxDsp = engine.audio.addDsp('sfx', { kind: 'lowpass', frequency: 1800 });
  const musicDsp = engine.audio.addDsp('music', { kind: 'lowpass', frequency: 2400 });
  const ambDsp = engine.audio.addDsp('ambience', { kind: 'highpass', frequency: 120 });

  // 2. ZzFX procedural SFX: AudioBuffer creation + registerSfx + registerDefaultSfx playback through engine.audio & DSP
  const jumpBuf = synthSfx('jump', engine);
  const jumpBufValid = jumpBuf instanceof AudioBuffer && jumpBuf.length > 0 && jumpBuf.sampleRate === engineCtx.sampleRate;

  const customSfx = registerSfx(engine, 'e6CustomBlip', 'blip', { seed: 11 });
  const batchSfx = registerDefaultSfx(engine, ['jump', 'coin', 'laser'], { seed: 23 });
  const playCustom = customSfx.play({ volume: 0.4 });
  const playJump = batchSfx.play('jump', { volume: 0.4 });
  const playCoin = engine.audio.playSfx('coin', { volume: 0.4 });
  const playLaser = batchSfx.play('laser', { volume: 0.35 });

  // 3. Zero-dependency physical footsteps (grass, stone, metal) + weather ambience (wind & rain)
  const footsteps = createFootstepSynth(engine, { seed: 42, volume: 0.4 });
  const stepGrass = footsteps.play('grass');
  const stepStone = footsteps.play('stone');
  const stepMetal = footsteps.step('metal');
  const footstepsSameCtx = footsteps.getRawAudioContext() === engineCtx;

  const weather = createWeatherAmbience(engine, { wind: 0.3, rain: 0.2, volume: 0.3, seed: 99 });
  const weatherStarted = weather.start();
  weather.setWind(0.75, { fade: 0.05 });
  weather.setRain(0.6, { fade: 0.05 });
  const weatherState = weather.getState();
  const weatherSameCtx = weather.getRawAudioContext() === engineCtx;

  // 4. Optional @threedog/synth/music (tone@15.1.22) sharing the EXACT single engine AudioContext
  const music = createAdaptiveMusic(engine, { mood: 'explore', intensity: 0.45, seed: 7, volume: 0.35 });
  const musicRawCtxBeforeStart = music.getRawAudioContext();
  const musicStarted = music.start();
  const musicRawCtxAfterStart = music.getRawAudioContext();
  const musicPlayingAfterStart = music.isPlaying();

  await sleep(180);
  music.setMood('combat');
  music.setIntensity(0.9);
  music.setBpm(140);
  music.setVolume(0.4);
  const musicStateCombat = music.getState();
  await sleep(180);

  // Measure live signal at engine.audio.master while ambience + adaptive music run
  const analyser = engineCtx.createAnalyser();
  analyser.fftSize = 256;
  engine.audio.master.connect(analyser);
  await sleep(120);
  const timeData = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(timeData);
  let masterPeak = 0;
  for (let i = 0; i < timeData.length; i++) {
    const a = Math.abs(timeData[i]);
    if (a > masterPeak) masterPeak = a;
  }
  engine.audio.master.disconnect(analyser);

  // 5. P2-3: Two concurrent createAdaptiveMusic(engine) instances sharing the single AudioContext & Tone.Context
  const m1 = createAdaptiveMusic(engine, { mood: 'calm', intensity: 0.4, seed: 101, volume: 0.25 });
  const m2 = createAdaptiveMusic(engine, { mood: 'tension', intensity: 0.7, seed: 202, volume: 0.25 });
  const m1Started = m1.start();
  const m2Started = m2.start();
  const dualRawCtxOk = m1.getRawAudioContext() === engineCtx && m2.getRawAudioContext() === engineCtx;
  await sleep(120);
  // Disposing m1 must leave m2 playing, Tone.Context active, and engineCtx running
  m1.dispose();
  m1.dispose();
  await sleep(80);
  const m2StillPlayingAfterM1Dispose = m2.isPlaying() === true;
  const m2RawCtxAfterM1Dispose = m2.getRawAudioContext() === engineCtx;
  const engineCtxRunningAfterM1Dispose = engineCtx.state === 'running';
  m2.stop();
  m2.dispose();
  m2.dispose();

  // 6. Idempotent stop & dispose of every remaining handle
  music.stop();
  const musicPlayingAfterStop = music.isPlaying();
  music.dispose();
  music.dispose();

  weather.stop();
  const weatherRunningAfterStop = weather.isRunning();
  weather.dispose();
  weather.dispose();

  footsteps.dispose();
  footsteps.dispose();

  customSfx.dispose();
  customSfx.dispose();
  batchSfx.dispose();
  batchSfx.dispose();

  sfxDsp.remove();
  musicDsp.remove();
  ambDsp.remove();

  const audioCtxCountAfter = window.__e6AudioCtxCount;
  const engineCtxStillRunning = engine.audio.ctx === engineCtx && engineCtx.state === 'running';
  const manifestLeftovers = ['e6CustomBlip', 'jump', 'coin', 'laser'].filter(n => engine.assets.entries.has(n));
  const dspLeftovers = 'dsp' in engine.audio.info;

  return {
    ok: true,
    audioCtxCountBefore,
    audioCtxCountAfter,
    singleAudioContextEnforced: audioCtxCountAfter === 1 && window.__e6AudioCtxList[0] === engineCtx,
    jumpBufValid,
    sfxPlayed: Boolean(playCustom) && Boolean(playJump) && Boolean(playCoin) && Boolean(playLaser),
    footstepsPlayed: Boolean(stepGrass) && Boolean(stepStone) && Boolean(stepMetal),
    footstepsSameCtx,
    weatherStarted,
    weatherState,
    weatherSameCtx,
    weatherRunningAfterStop,
    musicStarted,
    musicPlayingAfterStart,
    musicPlayingAfterStop,
    musicStateCombat,
    musicRawCtxMatchesBefore: musicRawCtxBeforeStart === engineCtx,
    musicRawCtxMatchesAfter: musicRawCtxAfterStart === engineCtx,
    dualMusicOk: Boolean(m1Started) && Boolean(m2Started)
      && dualRawCtxOk
      && m2StillPlayingAfterM1Dispose
      && m2RawCtxAfterM1Dispose
      && engineCtxRunningAfterM1Dispose,
    masterPeak,
    engineCtxStillRunning,
    manifestLeftovers,
    dspLeftovers,
  };
};
