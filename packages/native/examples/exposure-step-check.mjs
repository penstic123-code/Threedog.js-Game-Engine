#!/usr/bin/env node
// Exposure step through the upscaler: the bedroom camera looks down at the floor in the bed's shade, swings up to the sunlit back wall in a few frames and holds.
// Constant lights do not imply a converged GI or reconstruction history.
// Per frame it records the engine's exposure, the mean of the upscaler's output (linear, before exposure) and the mean luminance on screen, on a fixed
// 60 Hz picture clock (so the exposure's easing is the same on every machine). What must hold:
//   - no upward step over 2% on screen after stopping;
//   - a ten-step low-variation window in the upscaled output. Report cumulative drift separately.
// Writes a CSV of the curve and screenshots of the frames around the swing to --out (default out/exposure-step), for a review by eye.
//   node examples/exposure-step-check.mjs [--quality medium|high] [--upscale fsr3 (instead of the tier's DLSS)] [--out dir] [--skip-unsupported]
import '../src/register.js';
import { randomUUID } from 'node:crypto';
import { checkExposure } from './exposure-trip-report.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');
const { build, SIZE } = await import('../scene/bedroom.js');

const argv = process.argv.slice(2);
const val = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
const tier = val('--quality', 'medium');
const forceMode = val('--upscale', null);
const run = { id: randomUUID(), tier, forceMode, status: 'running' };
if (argv.includes('--out') && (!val('--out') || val('--out').startsWith('--'))) throw Error('--out needs a directory');
const outDir = resolve(import.meta.dirname, '..', val('--out', `out/exposure-step/${forceMode || tier}/${run.id}`));
mkdirSync(outDir, { recursive: true });
console.log('exposure step', outDir);
const save = () => writeFileSync(resolve(outDir, 'run.json'), JSON.stringify(run, null, 2));
save();

const HOLD_DARK = 30, SWING = 4, HOLD_BRIGHT = 150, DT = 1 / 60;
const N = HOLD_DARK + SWING + HOLD_BRIGHT;
const stop = HOLD_DARK + SWING;   // first frame with the camera at rest on the bright view

let engine;
let failed = 0;
const check = (ok, msg) => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };
async function capture() {
  if (argv.includes('--upscale') && !['dlss', 'fsr3'].includes(forceMode)) throw Error('expected --upscale dlss or fsr3');
  if (!['medium', 'high'].includes(tier)) throw Error('expected --quality medium or high');
  engine = createEngine({ headless: true, lights: false, autoExposure: true, ...SIZE, quality: { preset: tier, rt: false, upscaler: forceMode ?? 'auto', log: false } });
  await engine.start();
  const q = engine.quality;
  if (forceMode && q.upscaleMode !== forceMode) {
    const note = engine.describe().renderer.method.fallbacks.find(f =>
      f.point === 'render.upscaler' && f.asked === forceMode && f.got === (q.upscaleMode ?? 'off') && f.source === 'vendor-probe');
    if (!note || engine.renderer.backend.upscaleInfo[forceMode] !== false) throw Error(`expected ${forceMode}, got ${q.upscaleMode}`);
    console.log('skip:', run.reason = note.why);
    return 'unsupported';
  }
  const clock = { time: 0 };
  q.clock = clock;   // fixed 60 Hz picture time: the exposure eases by frames, not by how fast this machine draws
  const bedroom = build();
  await bedroom.beforeRender(engine.renderer);
  const { scene, camera } = bedroom;
  await q.prepare(scene, camera);
  if (!q.upscaler) {
    if (q.upscaleMode || forceMode || q.caps.dlss !== false || q.caps.fsr3 !== false) throw Error('requested upscaler did not mount');
    console.log('skip:', run.reason = 'no upscaler on this adapter');
    return 'unsupported';
  }
  console.log(`upscaler ${q.upscaleMode}, levels ${JSON.stringify(q.describe().levels)}, preset ${q.res}`);

  // views relative to the scene's camera: the dark one down at the floor beside the bed, the bright one turned round onto the back wall in the window's light
  const view = (yaw, pitch) => camera.quaternion.clone().multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(pitch, yaw, 0, 'YXZ')));
  const dark = view(-0.2, -1.1), bright = view(Math.PI * 0.8, -0.45);
  const rows = [];
  const lin = v => { v /= 255; return v > 0.04045 ? ((v + 0.055) / 1.055) ** 2.4 : v / 12.92; };
  const half = h => THREE.DataUtils.fromHalfFloat(h);
  for (let f = 0; f < N; f++) {
    const t = Math.min(1, Math.max(0, (f - HOLD_DARK + 1) / SWING));
    camera.quaternion.slerpQuaternions(dark, bright, t * t * (3 - 2 * t));
    camera.updateMatrixWorld();
    clock.time += DT;
    // this loop owns the frames: engine.start() already ran engine frames, so the renderer leaves frame boundaries to its caller (framesDriven) and q.render alone would redraw nothing new
    engine.renderer.beginFrame();
    q.render(scene, camera);
    const px = engine.renderer.readPixels();
    let screen = 0;
    for (let i = 0; i < px.length; i += 4) screen += 0.2126 * lin(px[i]) + 0.7152 * lin(px[i + 1]) + 0.0722 * lin(px[i + 2]);
    screen /= px.length / 4;
    const ot = q.upscaler._outputTarget;
    const up = await engine.renderer.readRenderTargetPixelsAsync(ot, 0, 0, ot.width, ot.height);
    let upLum = 0;
    const get = up instanceof Uint16Array ? half : x => x;
    for (let i = 0; i < up.length; i += 4) upLum += 0.2126 * get(up[i]) + 0.7152 * get(up[i + 1]) + 0.0722 * get(up[i + 2]);
    upLum /= up.length / 4;
    const exposure = await q.readExposure();
    if (f === 0 || f === N - 1) {
      const { exposure: effective, path, levels, levers } = q.describe();
      const actual = run[f === 0 ? 'first' : 'last'] = { exposure: effective, path, levels, upscaler: levers.upscaleMode, gain: exposure };
      checkExposure(actual, 'auto', exposure);
      if (levels.shadows !== tier || path.giState.state !== run.first.path.giState.state) throw Error('quality path mismatch');
      if (!actual.upscaler || (forceMode && actual.upscaler !== forceMode) || actual.upscaler !== run.first.upscaler) throw Error('upscaler mismatch');
    }
    if (![exposure, screen, upLum].every(v => Number.isFinite(v) && v > 0)) throw Error('invalid sample at frame ' + f);
    rows.push({ f, exposure, upLum, screen });
    // the dark hold is deliberately near black: a plain frame is what is measured here, so the blank-picture guard is off
    if ((f >= stop - SWING - 2 && f <= stop + 8) || [HOLD_DARK - 10, stop + 30, stop + 60, N - 1].includes(f)) engine.writePng(resolve(outDir, `f${String(f).padStart(3, '0')}.png`), { allowBlank: true });
  }
  writeFileSync(resolve(outDir, 'curve.csv'), 'frame,exposure,upscaledLinearMean,screenLinearLuminance\n' + rows.map(r => `${r.f},${r.exposure.toFixed(5)},${r.upLum.toFixed(5)},${r.screen.toFixed(5)}`).join('\n') + '\n');
  for (const r of rows) if (r.f >= stop - SWING - 2 && r.f <= stop + 12 || r.f % 30 === 0) console.log(`f${r.f}\texposure ${r.exposure.toFixed(4)}\tupscaled ${r.upLum.toFixed(4)}\tscreen ${r.screen.toFixed(4)}`);

  // Historical per-step limit, not a bound on cumulative drift.
  const NOISE = 0.02;
  const tail = rows.slice(stop);
  const steady = i => tail.slice(i, i + 11).every((x, k, a) => k === 0 || Math.abs(x.upLum / a[k - 1].upLum - 1) < NOISE);
  const settle = tail.findIndex((r, i) => i + 11 <= tail.length && steady(i));
  const drift = key => tail.at(-1)[key] / tail[0][key] - 1;
  run.observation = { from: stop, to: N - 1, upscaledChange: drift('upLum'), screenChange: drift('screen'), firstQuietWindow: settle };
  console.log('Cumulative change after stop (observation only, convergence unknown)', JSON.stringify(run.observation));
  const rises = tail.slice(1).filter((r, i) => r.screen > tail[i].screen * (1 + NOISE));
  run.observation.rises = rises.map(r => ({ frame: r.f, rise: r.screen / rows[r.f - 1].screen - 1 }));
  check(rows[stop - SWING - 1].exposure > rows.at(-1).exposure * 1.3, 'the swing is an exposure step (the dark start meters at least 1.3x the bright end; the compensation curve keeps part of the dark view lift, so the step is smaller than a flat meter 1.7x)');
  check(rises.length === 0, `no flash after the camera stops (screen brightness rose by more than ${NOISE * 100}% on ${rises.length} frames${rises.length ? ': ' + rises.map(r => r.f).join(',') : ''})`);
  check(settle >= 0 && settle <= 6, `first 10-step window below 2% starts within 6 frames (took ${settle})`);
  return failed ? 'failed' : 'complete';
}
try {
  let status;
  try { status = await capture(); } finally { await engine?.dispose(); }
  run.status = status;
  if (status !== 'complete' && !(status === 'unsupported' && argv.includes('--skip-unsupported'))) process.exitCode = 1;
} catch (error) {
  run.status = 'failed';
  run.error = error.message;
  throw error;
} finally { save(); }
