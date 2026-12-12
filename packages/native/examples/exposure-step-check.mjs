#!/usr/bin/env node
// Exposure step through the upscaler: the bedroom camera looks down at the floor in the bed's shade, swings up to the sunlit back wall in a few frames and holds.
// The lights stay as they are, so the ray-traced GI stays converged and whatever settles after the stop is the upscaler's history. (The room is lit evenly:
// these two views are its darkest and brightest, about 1.5x apart in exposure. Dimming the sun for a bigger step would leave the GI probes converging for a second.)
// Per frame it records the engine's exposure, the mean of the upscaler's output (linear, before exposure) and the mean luminance on screen, on a fixed
// 60 Hz picture clock (so the exposure's easing is the same on every machine). What must hold:
//   - no flicker: once the camera stops, the picture only eases back towards middle grey (the screen's mean luminance moves one way, within noise);
//   - no trail: the upscaler's output (scene light, exposure not applied) settles within a few frames of the camera stopping. A history kept in
//     another exposure than the frame's would drag the old brightness along (the "exposure lag" of the DLSS guide, section 3.9).
// Writes a CSV of the curve and screenshots of the frames around the swing to --out (default out/exposure-step), for a review by eye.
//   node examples/exposure-step-check.mjs [--quality medium|high] [--upscale fsr3 (instead of the tier's DLSS)] [--out dir] [--skip-unsupported]
import '../src/register.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');
const { build, SIZE } = await import('../scene/bedroom.js');

const argv = process.argv.slice(2);
const val = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
const tier = val('--quality', 'medium');
const forceMode = val('--upscale', null);
const outDir = resolve(import.meta.dirname, '..', val('--out', `out/exposure-step/${forceMode || tier}`));
mkdirSync(outDir, { recursive: true });

const HOLD_DARK = 30, SWING = 4, HOLD_BRIGHT = 150, DT = 1 / 60;
const N = HOLD_DARK + SWING + HOLD_BRIGHT;
const stop = HOLD_DARK + SWING;   // first frame with the camera at rest on the bright view

const engine = createEngine({ headless: true, lights: false, ...SIZE, quality: { preset: tier, log: false } });
await engine.start();
let failed = 0;
const check = (ok, msg) => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };
try {
  const q = engine.quality;
  if (forceMode) {
    if (!q.caps[{ fsr3: 'fsr3', dlss: 'dlss', 'dlss-rr': 'dlssRR' }[forceMode]]) {
      console.log(`skip: ${forceMode} not supported on ${engine.renderer.backend.adapter}`);
      if (argv.includes('--skip-unsupported')) process.exit(0);
      process.exit(1);
    }
    q.upscaleMode = forceMode;   // test only: the tier's pick is DLSS on an RTX card, FSR 3 is the path of the other vendors
  }
  const clock = { time: 0 };
  q.clock = clock;   // fixed 60 Hz picture time: the exposure eases by frames, not by how fast this machine draws
  const bedroom = build();
  await bedroom.beforeRender(engine.renderer);
  const { scene, camera } = bedroom;
  await q.prepare(scene, camera);
  if (!q.upscaler) { console.log('skip: no upscaler on this adapter'); process.exit(argv.includes('--skip-unsupported') ? 0 : 1); }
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
    rows.push({ f, exposure, upLum, screen });
    // the dark hold is deliberately near black: a plain frame is what is measured here, so the blank-picture guard is off
    if ((f >= stop - SWING - 2 && f <= stop + 8) || [HOLD_DARK - 10, stop + 30, stop + 60, N - 1].includes(f)) engine.writePng(resolve(outDir, `f${String(f).padStart(3, '0')}.png`), { allowBlank: true });
  }
  writeFileSync(resolve(outDir, 'curve.csv'), 'frame,exposure,upscaledLinearMean,screenLinearLuminance\n' + rows.map(r => `${r.f},${r.exposure.toFixed(5)},${r.upLum.toFixed(5)},${r.screen.toFixed(5)}`).join('\n') + '\n');
  for (const r of rows) if (r.f >= stop - SWING - 2 && r.f <= stop + 12 || r.f % 30 === 0) console.log(`f${r.f}\texposure ${r.exposure.toFixed(4)}\tupscaled ${r.upLum.toFixed(4)}\tscreen ${r.screen.toFixed(4)}`);

  // NOISE: the frame-to-frame change of a still camera on a still exposure. Measured on this scene before the upscalers took the engine's exposure: the
  // ray-traced GI drifts the mean by up to 1.3 % in one frame when its probes update (and by ~4 % over seconds), so 2 % is the line above the scene's own noise
  const NOISE = 0.02;
  const tail = rows.slice(stop);
  // settled = from here on, ten frames in a row each move the upscaled mean by less than NOISE; a history dragging the old exposure along would keep moving it
  const steady = i => tail.slice(i, i + 11).every((x, k, a) => k === 0 || Math.abs(x.upLum / a[k - 1].upLum - 1) < NOISE);
  const settle = tail.findIndex((r, i) => i + 11 <= tail.length && steady(i));
  console.log(`dark exposure ${rows[stop - SWING - 1].exposure.toFixed(3)} -> bright ${rows.at(-1).exposure.toFixed(3)}; upscaled output steady (10 frames each within ${NOISE * 100}% of the last) from ${settle} frames after the camera stopped`);
  // flicker: after the stop the screen only darkens (exposure easing down); a rise beyond noise is a flash
  const rises = tail.slice(1).filter((r, i) => r.screen > tail[i].screen * (1 + NOISE));
  check(rows[stop - SWING - 1].exposure > rows.at(-1).exposure * 1.3, 'the swing is an exposure step (the dark start meters at least 1.3x the bright end; the compensation curve keeps part of the dark view lift, so the step is smaller than a flat meter 1.7x)');
  check(rises.length === 0, `no flash after the camera stops (screen brightness rose by more than ${NOISE * 100}% on ${rises.length} frames${rises.length ? ': ' + rises.map(r => r.f).join(',') : ''})`);
  check(settle >= 0 && settle <= 6, `no trail: the upscaled output settles within 6 frames of the stop (took ${settle})`);
} finally { await engine.dispose(); }
process.exit(failed ? 1 : 0);
