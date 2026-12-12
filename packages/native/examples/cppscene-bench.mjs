#!/usr/bin/env node
// CPU frame time of the fixed scene (scene/cppscene.js): warm-up frames, then measured frames; per-frame time of step + render
// (the GPU wait in beginFrame is outside it), the median and p95, and how often each addon function was called per frame.
// Without --quality the bare renderer draws it (ray tracing on unless --no-rt); --quality <tier> draws it through that Quality tier
// (AO pre-pass, shadow passes, the tier's own ray tracing) with a fixed exposure, so runs do not depend on the wall clock.
// --no-records turns the draw-record shortcut off (src/scene/records.js; then every object goes three's own _renderObjectDirect), the before/after switch in one binary.
// Usage: node examples/cppscene-bench.mjs [--frames 300] [--warmup 60] [--shot out.png] [--no-rt] [--quality low|medium|high|ultra] [--no-records]
import '../src/register.js';
import { exposureToEv100 } from '../../engine/render/units.js';
import { writePng, pictureStats } from '../src/png.js';
import { profileCpu } from '../tools/bench-profile.mjs';

const argv = process.argv.slice(2);
const flag = (name, dflt) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const frames = +flag('--frames', 300), warmup = +flag('--warmup', 60), shot = flag('--shot', null);
const tier = flag('--quality', null);
const rt = !tier && !argv.includes('--no-rt');
const now = () => Number(process.hrtime.bigint()) / 1e6;

const { build, SIZE } = await import('../scene/cppscene.js');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { updateRaytracingScene } = await import('../src/raytracing.js');
const { scene, camera, step } = build();
const renderer = await new NativeRenderer({ ...SIZE }).init();
renderer.shadowMap.enabled = true;
renderer.records.enabled = !argv.includes('--no-records');
if (rt) {
  if (!renderer.info.raytracing.supported) { console.log(`skip: raytracing unsupported on ${renderer.backend.adapter}`); await renderer.dispose(); process.exit(0); }
  renderer.raytracing = { shadows: true, reflections: true, sunAngularSize: 0 };
}

let quality = null;
if (tier) {
  const { Quality, presetSettings } = await import('../src/quality.js');
  quality = new Quality(renderer, { settings: () => presetSettings(tier === 'auto' || !tier ? 'high' : tier), log: false, exposure: { ev100: exposureToEv100(1) } });
  await quality.prepare(scene, camera);
}
// the Quality frame is what engine.js host.render does: the ray-traced scene first (a no-op when the tier traces no rays), then the tier's pipeline
const frame = f => {
  renderer.beginFrame(); const t = now(); step(f);
  if (quality) quality.render(scene, camera); else { if (rt) updateRaytracingScene(renderer, scene); renderer.render(scene, camera); }
  return now() - t;
};
for (let f = 0; f < warmup; f++) frame(f);
renderer.readPixels();
const prof = profileCpu();
const times = [];
for (let f = 0; f < frames; f++) times.push(frame(warmup + f));
const rgba = renderer.readPixels();
const sorted = [...times].sort((a, b) => a - b);
console.log(`cppscene ${tier ? `quality ${tier}` : rt ? '--rt' : 'raster'} on ${renderer.backend.adapter}: ${frames} frames, CPU per frame median ${sorted[frames >> 1].toFixed(2)} ms, p95 ${sorted[Math.floor(frames * 0.95)].toFixed(2)} ms, mean ${(times.reduce((s, v) => s + v, 0) / frames).toFixed(2)} ms`);
console.log(prof.report(frames, times.reduce((s, v) => s + v, 0)).split('\n').slice(0, 14).join('\n'));
const stats = pictureStats(rgba);
const sc = renderer.records.summary();
console.log(`draw records last frame: ${sc.fast} shortcut, ${sc.js} three path${sc.reasons.length ? ` (${sc.reasons.map(r => `${r.reason} ${r.count}`).join(', ')})` : ''}`);
console.log(`picture: lumMean ${stats.mean.toFixed(4)} lumStd ${stats.std.toFixed(4)} opaque ${stats.opaque}`);
if (shot) writePng(shot, rgba, SIZE.width, SIZE.height);
await renderer.dispose();
process.exit(0);
