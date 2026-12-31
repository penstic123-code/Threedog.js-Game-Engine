#!/usr/bin/env node
// node bin/quality.mjs [scene] [--warp] [--quality auto|low|medium|high|ultra] [--frames N]
// Demo: [--target-fps N] [--shot out.png]. A frame budget, not a guaranteed frame rate.
// Walk: --walk [--lights N] [--exposure X] [--out dir] [--profile]. See qualityWalk.mjs.
import '../src/register.js';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { PRESETS } from '../../engine/render/pictureOptions.js';

const string = { type: 'string' }, flag = { type: 'boolean' };
const { values: v, positionals } = parseArgs({ allowPositionals: true, options: {
  walk: flag, warp: flag, quality: string, frames: string, 'target-fps': string, shot: string,
  lights: string, exposure: string, out: string, profile: flag,
} });
for (const key of v.walk ? ['target-fps', 'shot'] : ['lights', 'exposure', 'out', 'profile']) {
  if (v[key] !== undefined) throw Error(`--${key} ${v.walk ? 'cannot be used with' : 'requires'} --walk`);
}
// Preserve the interactive demo's ceiling light and the walk's daylight baseline.
const name = positionals[0] ?? (v.walk ? 'bedroom' : 'bedroom-lit');
if (positionals.length > 1 || !/^[\w-]+$/.test(name)) throw Error('expected one scene name');
const warp = !!v.warp, quality = v.quality ?? 'auto';
if (quality !== 'auto' && !Object.hasOwn(PRESETS, quality)) throw Error('unknown quality preset: ' + quality);
const frames = Number(v.frames ?? (v.walk ? 40 : 400));
if (!Number.isSafeInteger(frames) || frames < 1) throw Error('--frames must be a positive integer');
if (v.walk) {
  console.warn('[3Dog] --walk exercises standalone Quality presets. For Native game frames use the game entry with --bench.');
  const lights = Number(v.lights ?? 0), exposure = Number(v.exposure ?? 1);
  if (!Number.isSafeInteger(lights) || lights < 0) throw Error('--lights must be a nonnegative integer');
  if (!Number.isFinite(exposure) || exposure <= 0) throw Error('--exposure must be positive');
  const { walk } = await import('./qualityWalk.mjs');
  await walk({ name, warp, quality, frames, lights, exposure, profile: v.profile, out: v.out ?? 'out' });
  process.exit(0);
}
const targetFps = v['target-fps'] === undefined ? undefined : Number(v['target-fps']);
if (targetFps !== undefined && !(Number.isFinite(targetFps) && targetFps >= 1)) throw Error('--target-fps must be at least 1');
const { build, SIZE } = await import(new URL(`../scene/${name}.js`, import.meta.url));
const { createEngine } = await import('../src/engine.js');
const { runFrames } = await import('../src/scripted.js');
const engine = createEngine({ headless: true, lights: false, warp, ...SIZE, quality: { preset: quality }, adaptiveResolution: true,
  ...(targetFps !== undefined && { targetFps }) });
try {
  await engine.start();
  const built = build();
  await built.beforeRender?.(engine.renderer);
  engine.scene = built.scene;
  engine.camera = built.camera;
  built.configureShadows?.(engine);
  let last = 0;
  const gaps = [];
  // runFrames bypasses the real-time loop. Its meter closes before the optional final readback.
  const meter = { take(i) {
    const now = performance.now();
    if (i) {
      const ms = now - last;
      gaps.push(ms);
      engine._adapt(ms / 1000, Math.max(ms, engine._gpu?.ms ?? 0));
    }
    last = now;
  } };
  await runFrames(engine, frames, { shot: v.shot, meter, sample: i => built.step?.(i, frames, engine.renderer) });
  const q = engine.describe('quality').quality;
  console.log('Native scene', name, 'target fps',engine.view.adaptive.target);
  console.log('Final quality',q.preset,q.path,q.levers,q.limitations);
  const g = gaps.slice(2).sort((a, b) => a - b);
  if (!g.length) console.log('frame wall ms: n/a (warm-up only)');
  else console.log(`frame wall ms: median ${g[g.length >> 1].toFixed(1)}, p99 ${g[Math.floor(g.length * 0.99)].toFixed(1)}, max ${g.at(-1).toFixed(1)}`);
} finally {
  await engine.dispose();
}
