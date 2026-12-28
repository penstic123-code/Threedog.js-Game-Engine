#!/usr/bin/env node
// Compliance probe for node-web-audio-api, the WebAudio the native host hands to core/audio (docs/plans/native/2026-12-09-native-audio-design.md).
// It exercises every node type and AudioParam method the engine's audio code uses and checks the result by measuring real output on an
// AnalyserNode (none sink: no sound device is opened, the clock still runs in real time). If an upgrade of the library drops or breaks one,
// this goes red instead of the game going quiet.
//   - opus is expected NOT to decode (the library has no opus codec); if that ever changes this fails so the docs get updated.
//   - the parent process starts the real check as a child and requires that the child EXITS by itself after ctx.close(): a context that
//     is not closed keeps node alive forever, and every exit path of the engine has to close it.
// Fixtures: examples/fixtures/audio/sine-1s.{ogg,mp3,opus} (1 s, 440 Hz, made with ffmpeg: libvorbis -q:a 2, libmp3lame -q:a 4, libopus); wav is built here.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

if (!process.argv.includes('--child')) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child'], { stdio: 'inherit', timeout: 60000 });
  if (r.error || r.status !== 0) { console.error(`FAIL audio probe child (exit ${r.status}, ${r.error?.code ?? r.signal ?? 'no signal'}): a hang here means the context was not closed`); process.exit(1); }
  console.log(`ok   the probe process exited by itself after ctx.close() (${Date.now() - t0} ms)`);
  process.exit(0);
}

const { AudioContext } = await import('node-web-audio-api');
const dbOf = r => 20 * Math.log10(r);
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const ctx = new AudioContext({ sinkId: { type: 'none' } });
// headless never opens the sound device: none sink is "running" at once (a real device starts "suspended") and reports itself
check(ctx.sinkId?.type === 'none' && ctx.state === 'running', `none sink: sinkId=${JSON.stringify(ctx.sinkId)} state=${ctx.state}`);

// ---- measuring ------------------------------------------------------------------------------------------------------------------
// RMS of the last fftSize samples of an analyser; `settle` ms after the signal started so the window holds only the steady part.
const analyserOf = (node, fftSize = 2048) => { const a = ctx.createAnalyser(); a.fftSize = fftSize; node.connect(a); return a; };
const rms = a => { const b = new Float32Array(a.fftSize); a.getFloatTimeDomainData(b); let s = 0; for (const v of b) s += v * v; return Math.sqrt(s / b.length); };
// a sine source; returns { osc, out } where out is the node to listen to
const tone = (freq = 440, type = 'sine') => { const osc = ctx.createOscillator(); osc.type = type; osc.frequency.value = freq; osc.start(); return osc; };
const stopAll = (...nodes) => { for (const n of nodes) { try { n.stop?.(); } catch {} try { n.disconnect(); } catch {} } };

// ---- every node type the engine creates exists and builds -------------------------------------------------------------------------
const made = {};
for (const k of ['createGain', 'createBufferSource', 'createBiquadFilter', 'createBuffer', 'createConvolver', 'createPanner', 'createStereoPanner', 'createOscillator', 'createConstantSource', 'createAnalyser']) {
  try { made[k] = k === 'createBuffer' ? ctx.createBuffer(1, 128, ctx.sampleRate) : ctx[k](); } catch (e) { made[k] = null; console.log(`     ${k}: ${e.message}`); }
}
check(Object.values(made).every(Boolean), `node types: ${Object.keys(made).join(', ')}`);
const pan = made.createPanner;
pan.panningModel = 'equalpower'; pan.distanceModel = 'linear'; pan.refDistance = 1; pan.maxDistance = 10; pan.rolloffFactor = 1;
check(pan.panningModel === 'equalpower' && pan.distanceModel === 'linear', 'panner: equalpower + linear distance model settable');
for (const k of ['positionX', 'positionY', 'positionZ']) pan[k].value = 0;
{ const p = ctx.createPanner(); p.panningModel = 'HRTF'; check(p.panningModel === 'HRTF', 'panner: HRTF model settable'); }
for (const t of ['sine', 'square', 'sawtooth', 'triangle']) { const o = ctx.createOscillator(); o.type = t; if (o.type !== t) check(false, `oscillator type ${t}`); }
check(true, 'oscillator types sine/square/sawtooth/triangle');
for (const t of ['lowpass', 'highpass', 'bandpass']) { const f = ctx.createBiquadFilter(); f.type = t; f.frequency.value = 1000; f.Q.value = 1; if (f.type !== t) check(false, `biquad ${t}`); }
check(true, 'biquad lowpass/highpass/bandpass + frequency + Q');

// ---- gain: 0.5 halves the amplitude (-6 dB +-0.5) -----------------------------------------------------------------------------------
{
  const osc = tone(), g = ctx.createGain(), full = analyserOf(osc), half = analyserOf(g);
  g.gain.value = 0.5; osc.connect(g);
  await sleep(300);
  const d = dbOf(rms(half) / rms(full));
  check(Math.abs(d + 6.02) <= 0.5, `gain 0.5: ${d.toFixed(2)} dB (want -6.02 +-0.5)`);
  stopAll(osc, g);
}

// ---- 1 kHz lowpass takes >20 dB off an 8 kHz sine ---------------------------------------------------------------------------------
{
  const osc = tone(8000), f = ctx.createBiquadFilter(), raw = analyserOf(osc), out = analyserOf(f);
  f.type = 'lowpass'; f.frequency.value = 1000; osc.connect(f);
  await sleep(300);
  const d = dbOf(rms(out) / rms(raw));
  check(d < -20, `lowpass 1 kHz on 8 kHz sine: ${d.toFixed(1)} dB (want < -20)`);
  stopAll(osc, f);
}

// ---- panner on the right: right/left energy ratio > 6 dB (equalpower, listener at the origin); stereo panner too --------------------------
{
  const osc = tone(), p = ctx.createPanner(), split = ctx.createChannelSplitter(2);
  p.panningModel = 'equalpower'; p.distanceModel = 'linear'; p.positionX.value = 3; p.positionY.value = 0; p.positionZ.value = 0;
  osc.connect(p); p.connect(split);
  const L = ctx.createAnalyser(), R = ctx.createAnalyser(); split.connect(L, 0); split.connect(R, 1);
  await sleep(300);
  const d = dbOf(rms(R) / Math.max(rms(L), 1e-9));
  check(d > 6, `panner at +x: right/left ${d.toFixed(1)} dB (want > 6)`);
  stopAll(osc, p, split);
  const osc2 = tone(), sp = ctx.createStereoPanner(), split2 = ctx.createChannelSplitter(2), L2 = ctx.createAnalyser(), R2 = ctx.createAnalyser();
  sp.pan.value = 1; osc2.connect(sp); sp.connect(split2); split2.connect(L2, 0); split2.connect(R2, 1);
  await sleep(300);
  check(rms(R2) > 0.1 && rms(L2) < 0.01, `stereo panner pan=1: L ${rms(L2).toFixed(3)} R ${rms(R2).toFixed(3)}`);
  stopAll(osc2, sp, split2);
}

// ---- buffers: filled through getChannelData (what audioReverb / Audio noise do today) and through copyToChannel play with sound ----------------
const sine = (n, f = 440) => { const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = 0.5 * Math.sin(2 * Math.PI * f * i / ctx.sampleRate); return a; };
const loopOf = buf => { const s = ctx.createBufferSource(); s.buffer = buf; s.loop = true; s.start(); return s; };
{
  const n = ctx.sampleRate;
  const viaGet = ctx.createBuffer(1, n, ctx.sampleRate); viaGet.getChannelData(0).set(sine(n));
  const viaCopy = ctx.createBuffer(1, n, ctx.sampleRate); viaCopy.copyToChannel(sine(n), 0);
  for (const [name, buf] of [['getChannelData', viaGet], ['copyToChannel', viaCopy]]) {
    const s = loopOf(buf), a = analyserOf(s);
    await sleep(300);
    const r = rms(a);
    check(r > 0.3 && r < 0.4, `buffer written by ${name} plays: rms ${r.toFixed(3)} (sine 0.5 -> 0.354)`);
    stopAll(s);
  }
}

// ---- convolver: a 20 ms burst through a 0.6 s impulse response still rings 150 ms after the burst; without it silence ----------------------------
{
  const sr = ctx.sampleRate, ir = ctx.createBuffer(2, Math.floor(0.6 * sr), sr);
  for (let c = 0; c < 2; c++) { const d = new Float32Array(ir.length); for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * Math.exp(-4 * i / d.length); ir.copyToChannel(d, c); }
  const burst = ctx.createBuffer(1, Math.floor(0.02 * sr), sr), bd = new Float32Array(burst.length).map(() => Math.random() * 2 - 1); burst.copyToChannel(bd, 0);
  const run = async wet => {
    const s = ctx.createBufferSource(); s.buffer = burst;
    const conv = ctx.createConvolver(); conv.buffer = ir;
    const a = ctx.createAnalyser(); a.fftSize = 2048;
    (wet ? (s.connect(conv), conv) : s).connect(a);
    s.start(); await sleep(170);   // burst is 20 ms, so this reads 150 ms after its end
    const r = rms(a); stopAll(s, conv); return r;
  };
  const wet = await run(true), dry = await run(false);
  check(wet > 1e-3 && dry < 1e-6, `convolver tail: wet ${wet.toExponential(1)}, dry ${dry.toExponential(1)}`);
}

// ---- ConstantSource wired into an AudioParam drives it -----------------------------------------------------------------------------------------
{
  const osc = tone(), g = ctx.createGain(), cs = ctx.createConstantSource(), a = analyserOf(g);
  g.gain.value = 0; cs.offset.value = 0.5; cs.connect(g.gain); cs.start(); osc.connect(g);
  await sleep(300);
  const r = rms(a);
  check(Math.abs(r - 0.354) < 0.03, `constantSource -> gain.gain: rms ${r.toFixed(3)} (want 0.354)`);
  stopAll(osc, g, cs);
}

// ---- AudioParam methods ---------------------------------------------------------------------------------------------------------------------
{
  const level = async (setup, wait) => {
    const osc = tone(), g = ctx.createGain(), a = analyserOf(g); osc.connect(g);
    setup(g.gain, ctx.currentTime); await sleep(wait);
    const r = rms(a); stopAll(osc, g); return r;
  };
  const full = 0.707;
  let r = await level((p, t) => { p.setValueAtTime(0, t); p.linearRampToValueAtTime(1, t + 0.1); }, 400);
  check(Math.abs(r - full) < 0.05, `setValueAtTime + linearRampToValueAtTime reach 1: rms ${r.toFixed(3)}`);
  r = await level((p, t) => { p.setValueAtTime(0.001, t); p.exponentialRampToValueAtTime(0.5, t + 0.1); }, 400);
  check(Math.abs(r - 0.354) < 0.03, `exponentialRampToValueAtTime reaches 0.5: rms ${r.toFixed(3)}`);
  r = await level((p, t) => { p.value = 1; p.setTargetAtTime(0, t, 0.02); }, 500);
  check(r < 0.01, `setTargetAtTime -> 0 decays: rms ${r.toExponential(1)}`);
  r = await level((p, t) => { p.setValueAtTime(0, t + 0.05); p.cancelScheduledValues(t); p.value = 1; }, 300);
  check(Math.abs(r - full) < 0.05, `cancelScheduledValues drops the scheduled change: rms ${r.toFixed(3)}`);
  // cancelAndHoldAtTime keeps the value reached so far: a 0 -> 1 ramp over 2 s held at 0.4 s stays put instead of continuing to rise
  {
    const osc = tone(), g = ctx.createGain(), a = analyserOf(g); osc.connect(g);
    const t = ctx.currentTime; g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(1, t + 2);
    await sleep(400); g.gain.cancelAndHoldAtTime(ctx.currentTime);
    await sleep(150); const r1 = rms(a); await sleep(500); const r2 = rms(a);
    check(r1 > 0.02 && r1 < 0.5 && Math.abs(r2 - r1) / r1 < 0.08, `cancelAndHoldAtTime holds mid-ramp: ${r1.toFixed(3)} then ${r2.toFixed(3)}`);
    stopAll(osc, g);
  }
}

// ---- events: onended, statechange --------------------------------------------------------------------------------------------------------------
{
  const s = ctx.createBufferSource(); s.buffer = ctx.createBuffer(1, 2205, ctx.sampleRate); s.connect(ctx.destination);
  let ended = false; s.onended = () => { ended = true; }; s.start(); await sleep(200);
  check(ended, 'BufferSource onended fires');
  const states = []; ctx.addEventListener('statechange', () => states.push(ctx.state));
  await ctx.suspend(); await ctx.resume(); await sleep(50);
  check(states.join() === 'suspended,running', `statechange on suspend/resume: ${states.join() || '(none)'}`);
}

// ---- decoding -------------------------------------------------------------------------------------------------------------------------------
{
  const wavOf = (n, rate) => {   // 16-bit mono PCM wav
    const pcm = Buffer.alloc(n * 2), x = sine(n); for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round(x[i] * 32767), i * 2);
    const h = Buffer.alloc(44); h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
    h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([h, pcm]);
  };
  const ab = b => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  const fx = f => ab(readFileSync(join(here, 'fixtures/audio', f)));
  for (const [name, data] of [['ogg (vorbis)', fx('sine-1s.ogg')], ['mp3', fx('sine-1s.mp3')], ['wav', ab(wavOf(44100, 44100))]]) {
    try {
      const b = await ctx.decodeAudioData(data.slice(0));
      check(Math.abs(b.duration - 1) < 0.1 && b.numberOfChannels >= 1, `decode ${name}: ${b.duration.toFixed(3)} s, ${b.numberOfChannels} ch, ${b.sampleRate} Hz`);
    } catch (e) { check(false, `decode ${name}: ${e.message}`); }
  }
  const opus = fx('sine-1s.opus');
  let opusFailed = false;
  try { await ctx.decodeAudioData(opus); } catch { opusFailed = true; }
  check(opusFailed, 'opus does NOT decode (unsupported by the library; if this turns red, update the native audio docs: opus is now usable)');
}

// ---- close: the child must now exit on its own (the parent enforces it) -------------------------------------------------------------------------------
await ctx.close();
check(ctx.state === 'closed', `close(): state ${ctx.state}`);
if (failed) { console.error(`${failed} check(s) failed`); process.exitCode = 1; } else console.log('all audio API checks passed');
