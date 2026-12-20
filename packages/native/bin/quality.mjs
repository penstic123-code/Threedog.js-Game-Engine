#!/usr/bin/env node
// Quality tier demo: the bedroom scene through createEngine({ quality }), prints what 'auto' picked and why, then runs frames so the
// auto controller can move along its ladder (log lines '[quality] ...'). A high --target-fps forces steps down for the demo.
// --walk: steps a fixed best tier down through every tier on a scene (default bedroom; `quality.mjs manylights --walk`), draws frames on each, checks the picture,
// prints GPU ms per tier, the ReSTIR / clustered state and the shader compiles after prepare (must be 0); fails on a frame stall after any step (see qualityWalk.mjs).
// Usage: node bin/quality.mjs [scene] [--walk [--lights N] [--exposure X] [--out dir] [--profile]] [--warp] [--quality auto|low|medium|high|ultra] [--target-fps N] [--frames N] [--shot out.png]
import '../src/register.js';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const argv = process.argv.slice(2);
if (argv.includes('--walk')) {
  const { walk } = await import('./qualityWalk.mjs');
  await walk(argv);
  process.exit(0);
}
const val = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
const warp = argv.includes('--warp');
const frames = Number(val('--frames', 400));
const { createEngine } = await import('../src/engine.js');
// Show the furniture shadows in the interactive demo. Keep --walk on its
// original daylight benchmark so existing tier comparisons stay reproducible.
const { build } = await import(pathToFileURL(resolve(import.meta.dirname, '../scene/bedroom-lit.js')));

const engine = createEngine({ headless: true, lights: false, warp, width: 1280, height: 720, quality: { preset: val('--quality', 'auto') }, adaptiveResolution: true });
await engine.start();
const bedroom = build();
await bedroom.beforeRender(engine.renderer);
engine.scene = bedroom.scene;
engine.camera = bedroom.camera;
bedroom.configureShadows(engine);

// Shader compiles counted per frame: a tier switch must add none (no material recompiles).
let compiles = 0;
const createProgram = engine.renderer.backend.createProgram.bind(engine.renderer.backend);
engine.renderer.backend.createProgram = p => { compiles++; return createProgram(p); };
const t = { last: performance.now(), gaps: [], compiles: [] };
const { runFrames } = await import('../src/scripted.js');
await runFrames(engine, frames, { shot: val('--shot', null), update: () => {
  const now = performance.now();
  t.gaps.push(now - t.last);
  t.compiles.push(compiles);
  t.last = now;
} });

const q = engine.describe('quality').quality;
console.log(`start: ${q.why}`);
console.log(`end: levels=${JSON.stringify(q.levels)} upscale=${q.levers.upscalePreset}`);
const g = t.gaps.slice(2).sort((a, b) => a - b);
console.log(`frame wall ms: median ${g[g.length >> 1].toFixed(1)}, p99 ${g[Math.floor(g.length * 0.99)].toFixed(1)}, max ${g.at(-1).toFixed(1)}`);
await engine.dispose();
