#!/usr/bin/env node
// Native sound end to end (docs/plans/native/2026-12-09-native-audio-design.md, step 3): core/audio runs unchanged on node-web-audio-api behind host.audioContext().
// Headless uses the 'none' sink (no sound card, no fault), so every check reads the REAL output of the bus chain with an AnalyserNode that the
// check puts in through the public engine.audio.addNode. Waiting is by wall clock (the headless loop may run faster than real time).
//   sfx / music / ambience / a 3D sound / the volume settings make sound; fade() on a handle works; reverb has a tail; a host that gives no
//   context is told once at the shared _init; and the process EXITS by itself after dispose (normal) and after a fatal fault (an unclosed
//   AudioContext keeps node alive for ever). The parent starts the children and times their exit.
//   node examples/native-audio-check.mjs            (ffmpeg on the PATH adds the music-switch frame measurement)
import { spawnSync, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { isolateTestSession, tempProject } from './fixtures/tempProject.mjs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

isolateTestSession();
const self = fileURLToPath(import.meta.url);
const mode = process.argv.includes('--run') ? 'run' : process.argv.includes('--fatal') ? 'fatal' : process.argv.includes('--throw') ? 'throw' : 'parent';

/** a child process: its stdout is echoed, and the time from the line `marker` to its exit is returned */
function child(flag, marker) {
  return new Promise(res => {
    const p = spawn(process.execPath, [self, flag], { stdio: ['ignore', 'pipe', 'inherit'] });
    let t0 = 0, buf = '';
    const killer = setTimeout(() => p.kill(), 90000);
    p.stdout.on('data', d => {
      process.stdout.write(d); buf += d;
      if (!t0 && buf.includes(marker)) t0 = Date.now();
    });
    p.on('close', (code, signal) => { clearTimeout(killer); res({ code, signal, exitMs: t0 ? Date.now() - t0 : Infinity, ranMarker: !!t0 }); });
  });
}

if (mode === 'parent') {
  let failed = false;
  const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed = true; };
  const n = await child('--run', 'QUIT');
  check(n.code === 0, `the checks pass (exit ${n.code})`);
  check(n.ranMarker && n.exitMs < 5000, `normal quit: the process exits by itself within 5 s (${n.exitMs} ms)`);
  const f = await child('--fatal', 'FATAL_AUDIO_CLOSED');
  check(f.code === 0 && !f.signal && f.ranMarker && f.exitMs < 5000, `fatal fault: the process exits by itself within 5 s (${f.exitMs} ms)`);
  const t = await child('--throw', 'never-printed');
  check(t.code === 0, `the dispose-throws child passes (exit ${t.code})`);
  process.exit(failed ? 1 : 0);
}

// ================================ child ================================
await import('../src/register.js');
const { performance } = await import('node:perf_hooks');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const { createEngine } = await import('../src/engine.js');
const { tagNativeError } = await import('../src/addon.js');
const eng = await import('../../engine/index.js');
const { ambience } = await import('../../engine/modules/ambience/Ambience.js');
const { settings } = await import('../../engine/modules/settings/Settings.js');

const dir = tempProject('native-audio-');
let failed = false;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed = true; };

/** a mono 16-bit sine WAV, 8 s (long enough for every wait here), peak 0.5 */
function wav(name, freq) {
  const rate = 22050, n = rate * 8, b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / rate * freq * 2 * Math.PI) * 16000), 44 + i * 2);
  const f = join(dir, name); writeFileSync(f, b); return f;
}
const sfxWav = wav('sfx.wav', 440), humWav = wav('hum.wav', 220), calmWav = wav('calm.wav', 330), fightWav = wav('fight.wav', 550), voiceWav = wav('voice.wav', 660);

async function makeEngine(o = {}, withAudio = true) {
  const engine = createEngine({ tools: true, gameplay: true, streaming: true, cameras: true, state: { files: true, restart: false }, title: 'native-audio', name: 'native-audio', width: 64, height: 64, headless: true, warp: true, quality: 'low', saveDir: dir,
    ...(withAudio ? { audio: { sounds: { beep: sfxWav, hum: { src: humWav, loop: true }, voice: voiceWav }, ambience: [{ sound: 'hum', volume: 1, fade: 0.05 }],
      music: { tracks: { calm: calmWav, fight: fightWav } } } } : {}), ...o });
  return engine;
}

/** the steady loudness of one bus: an Analyser the game put into it (the public addNode), read as RMS of the newest samples */
function tap(engine, bus) {
  const out = { rms: () => 0 };
  engine.audio.addNode(bus, ctx => {
    const a = ctx.createAnalyser(); a.fftSize = 2048;
    const buf = new Float32Array(a.fftSize);
    out.rms = () => { a.getFloatTimeDomainData(buf); let s = 0; for (const v of buf) s += v * v; return Math.sqrt(s / buf.length); };
    return a;
  });
  return out;
}
const db = r => 20 * Math.log10(Math.max(r, 1e-9));

/** run until `ok()` holds or `ms` passed: a level change is a ramp on the audio thread, and a loaded machine is late */
async function until(engine, ok, ms = 3000) {
  const end = performance.now() + ms;
  while (performance.now() < end && !ok()) { await engine.dev.step(1 / 60); await sleep(8); }
}

/** run the game for `ms` of wall time (frames at ~60 Hz: music and ambience rules are frame driven) */
async function run(engine, ms) {
  const end = performance.now() + ms;
  while (performance.now() < end) { await engine.dev.step(1 / 60); await sleep(8); }
}

// ---- a host that gives no AudioContext: said once at the shared _init, not a silent engine ----
{
  const warns = [], w = console.warn; console.warn = (...a) => { warns.push(a.join(' ')); };
  const engine = await makeEngine({ audioContext: () => null }, false);
  try {
    await engine.start();
    await engine.audio.load(sfxWav).catch(() => {});
    await engine.audio.load(sfxWav).catch(() => {});
  } finally { console.warn = w; await engine.dispose(); }
  const n = warns.filter(s => s.includes('audio-unsupported')).length;
  check(n === 1, `no AudioContext from the host: one clear warning at _init (${n})`);
}


if (mode === 'throw') {
  // a dispose step before core's throws: the audio context must still be closed (in a finally), or its keep-alive timer would hold the process.
  // (the rest of the engine is half disposed then, so this child ends by process.exit and the assertion is the context's state)
  const engine = await makeEngine();
  await engine.start();
  await engine.audio.load(sfxWav);
  const ctx = engine.audio.ctx;
  engine.hot.close = () => { throw new Error('hot.close failed on purpose'); };
  await engine.dispose().catch(() => {});
  check(ctx.state === 'closed', `a dispose that throws halfway still closes the audio context immediately (${ctx.state})`);
  process.exit(failed ? 1 : 0);
} else if (mode === 'fatal') {
  // a fatal fault ends the game through the default onFatal (engine.dispose): the context must be closed on that path too
  const engine = await makeEngine();
  await engine.start();
  await engine.audio.load(sfxWav);
  engine.audio.playSfx('beep', { loop: true });
  await run(engine, 300);
  const ctx = engine.audio.ctx;
  const { untilDisposed } = await import('../src/scripted.js');
  engine.host.frames.request(() => { throw tagNativeError(new Error('NativeBackend: device-removed: DXGI_ERROR_DEVICE_HUNG')); });
  await untilDisposed(engine);
  const fault = engine.faults.describe();
  if (ctx?.state !== 'closed' || !fault.stopped || !fault.last.some(e => e.level === 'fatal' && e.code === 'native-device-removed')) {
    throw new Error('Expected device removal to dispose the audio context');
  }
  console.log('FATAL_AUDIO_CLOSED');
} else {
// ---- a lost output device: the clock stops, the host's watch reopens the default device with setSinkId('') (a real unplug cannot be done in a test: the clock of a real none context is frozen the way a lost device's is) ----
{
  const awa = await import('node-web-audio-api');
  const real = new awa.AudioContext({ sinkId: { type: 'none' } });
  let stalled = false, frozenAt = 0; const sinkCalls = [];
  const fake = new Proxy(real, {
    get(t, k) {
      if (k === 'currentTime') return stalled ? frozenAt : t.currentTime;
      if (k === 'setSinkId') return id => { sinkCalls.push(id); stalled = false; return Promise.resolve(); };
      const v = t[k]; return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  const engine = await makeEngine({ audioContext: () => fake }, false);
  try {
    await engine.start();
    await engine.audio.load(sfxWav);
    await run(engine, 600);
    frozenAt = real.currentTime; stalled = true;
    await until(engine, () => sinkCalls.length > 0, 6000);
    check(sinkCalls.length >= 1 && sinkCalls[0] === '', `a stopped audio clock makes the host reopen the default device (setSinkId calls: ${JSON.stringify(sinkCalls)})`);
  } finally { await engine.dispose(); }
}
{
  const engine = await makeEngine();
  await engine.start();
  engine.use(eng.world(), ambience({ interval: 0.1 }), eng.music(), settings());
  engine.cameras.add(eng.followRig());
  engine.assets.manifest({ name: 'na', sounds: { ping: (a, p, out) => { a.playTone({ freq: 660, dur: 1.5, out }); return 1.5; } } });
  const taps = { master: tap(engine, 'master'), sfx: tap(engine, 'sfx'), music: tap(engine, 'music'), ambience: tap(engine, 'ambience') };
  // the first load makes the context (the way a game's first sound does); none sink: running at once
  await engine.audio.load(sfxWav);
  check(engine.audio.running && engine.audio.ctx.sinkId?.type === 'none', `headless: a running context on the none sink (${engine.audio.ctx?.state}, ${JSON.stringify(engine.audio.ctx?.sinkId)})`);

  // ---- sfx: a file, and a synth ----
  const h = engine.audio.playSfx('beep', { loop: true });
  await run(engine, 700);
  const sfx = db(taps.sfx.rms());
  check(sfx > -40, `sfx (a file sound) is audible on the sfx bus (${sfx.toFixed(1)} dBFS)`);
  // fade(): it threw native-unimplemented before; now the level goes down and stays down
  let threw = null;
  try { h.fade({ to: 0, seconds: 0.3 }); } catch (e) { threw = e; }
  await run(engine, 800);
  const faded = db(taps.sfx.rms());
  check(!threw && faded < -60, `fade() on a handle works: ${sfx.toFixed(1)} -> ${faded.toFixed(1)} dBFS (${threw?.message ?? 'no throw'})`);
  h.stop({ fade: 0 });
  engine.audio.playSfx('ping');
  await run(engine, 400);
  check(db(taps.sfx.rms()) > -50, `a synthesized sound (assets.manifest sounds) is audible (${db(taps.sfx.rms()).toFixed(1)} dBFS)`);

  // ---- music: a track starts, switching replaces it, the music slider silences the bus ----
  engine.audio.music.play('calm', { fade: 0.1 });
  await run(engine, 1200);
  check(db(taps.music.rms()) > -40, `music is audible (${db(taps.music.rms()).toFixed(1)} dBFS, ${JSON.stringify(engine.audio.music.state.playing)})`);
  // ---- ambience: the rule plays the loop on the ambience bus ----
  engine.audio.ambience.rules([{ sound: 'hum', volume: 1, fade: 0.05 }]);
  await run(engine, 1200);
  check(db(taps.ambience.rms()) > -40, `ambience is audible (${db(taps.ambience.rms()).toFixed(1)} dBFS)`);

  // ---- volume settings: master and the music slider move the measured output ----
  const musicOn = taps.music.rms(), masterOn = taps.master.rms();
  engine.settings.set('vol.music', 0);
  await run(engine, 500);
  const musicOff = db(taps.music.rms());
  check(musicOff < -80 && musicOff < db(musicOn) - 40, `the music slider at 0 silences the music bus (${db(musicOn).toFixed(1)} -> ${musicOff.toFixed(1)} dBFS)`);
  engine.settings.set('vol.music', 1);
  engine.audio.setVolume('master', 0.4);
  await run(engine, 500);
  const half = taps.master.rms();
  check(half < masterOn * 0.75, `master volume changes the output RMS (${db(masterOn).toFixed(1)} -> ${db(half).toFixed(1)} dBFS)`);
  engine.audio.setVolume('master', 0.8);
  engine.settings.set('vol.music', 1);

  // ---- a 3D sound to the right of the listener: master right/left energy ----
  const sides = {};
  engine.audio.addNode('master', ctx => {
    const sp = ctx.createChannelSplitter(2), l = ctx.createAnalyser(), r = ctx.createAnalyser(), pass = ctx.createGain();
    pass.connect(sp); sp.connect(l, 0); sp.connect(r, 1);
    const mk = a => { const b = new Float32Array(a.fftSize); return () => { a.getFloatTimeDomainData(b); let s = 0; for (const v of b) s += v * v; return s; }; };
    sides.l = mk(l); sides.r = mk(r);
    return pass;
  });
  engine.audio.music.stop({ fade: 0 }); engine.audio.ambience.rules(null); engine.audio.ambience._stop?.(0);
  await run(engine, 700);
  const v3 = engine.audio.playSfx('voice', { at: [3, 0, -1], loop: true });
  await run(engine, 800);
  const ratio = 10 * Math.log10(Math.max(sides.r(), 1e-12) / Math.max(sides.l(), 1e-12));
  check(!!v3 && ratio > 6, `a 3D sound on the right is louder in the right channel (${ratio.toFixed(1)} dB)`);
  v3?.stop({ fade: 0 });

  // ---- duck and a bus filter act on the real signal ----
  const loud = engine.audio.playSfx('beep', { loop: true });
  await run(engine, 500);
  const before = taps.sfx.rms();
  const d = engine.audio.duck({ sfx: 0.2 });
  await until(engine, () => taps.sfx.rms() < before * 0.5);
  check(taps.sfx.rms() < before * 0.5, `duck lowers the bus (${db(before).toFixed(1)} -> ${db(taps.sfx.rms()).toFixed(1)} dBFS)`);
  d.remove();
  await run(engine, 800);
  const f = engine.audio.addFilter({ sfx: 100 });
  await until(engine, () => taps.sfx.rms() < before * 0.2);
  check(taps.sfx.rms() < before * 0.2, `addFilter (low-pass at 100 Hz) removes a 440 Hz tone (${db(before).toFixed(1)} -> ${db(taps.sfx.rms()).toFixed(1)} dBFS)`);
  f.remove?.();
  loud.stop({ fade: 0 });

  // ---- reverb: after a short sound ends, its tail is still audible on master (the impulse response was written with copyToChannel) ----
  await run(engine, 1500);
  const quiet = db(taps.master.rms());
  engine.audio.reverb({ wet: 1, decay: 2, size: 0.3, sends: { sfx: 1 } });
  await run(engine, 300);
  engine.audio.playTone({ freq: 440, dur: 0.1, volume: 1 });
  await run(engine, 700);
  const tail = db(taps.master.rms());
  check(quiet < -90 && tail > -100 && tail > quiet + 6, `reverb has a tail after the dry sound ended (silence ${quiet.toFixed(1)} -> tail ${tail.toFixed(1)} dBFS)`);

  // ---- no errors in the log, no audio fault ----
  check(!engine.faults.describe().last.some(e => e.code === 'native-audio-unavailable'), 'headless raises no native-audio-unavailable');

  // ---- the music switch on a 4 minute track: the longest frame (needs ffmpeg; information, the way out is issue #91) ----
  const big = join(dir, 'big.ogg');
  const ff = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', "aevalsrc='0.3*sin(2*PI*330*t)+0.2*sin(2*PI*(440+30*sin(t))*t)|0.3*sin(2*PI*277*t)':d=240:s=44100", '-c:a', 'libvorbis', '-q:a', '4', big]);
  if (ff.status === 0) {
    engine.audio.music.define('big', big);
    engine.audio.music.play('calm', { fade: 0 });
    await run(engine, 600);
    // baseline: the longest frame of the same 3 s loop with no switch (WARP rendering and the sleep(2) loop jitter belong to the baseline, not to the decode)
    let base = 0, last = performance.now();
    for (const end = performance.now() + 3000; performance.now() < end;) { await engine.dev.step(1 / 60); await sleep(2); const n = performance.now(); base = Math.max(base, n - last); last = n; }
    let worst = 0;
    last = performance.now();
    engine.audio.music.play('big', { fade: 0.2 });
    const end = performance.now() + 3000;
    while (performance.now() < end) { await engine.dev.step(1 / 60); await sleep(2); const n = performance.now(); worst = Math.max(worst, n - last); last = n; }
    console.log(`info music switch to a 4 min ogg: worst frame ${worst.toFixed(0)} ms, no-switch baseline ${base.toFixed(0)} ms, switch minus baseline ${(worst - base).toFixed(0)} ms, playing=${engine.audio.music.state.playing}`);
    check(engine.audio.music.state.playing === 'big', 'the 4 min track is playing after the switch');
  } else console.log('info no ffmpeg: music-switch frame measurement skipped');

  console.log('QUIT');
  await engine.dispose();
}

}
process.exitCode = failed ? 1 : 0;
