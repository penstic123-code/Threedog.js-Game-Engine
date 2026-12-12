#!/usr/bin/env node
// One-frame-lag discriminator for the upscale() node. Camera yaws a large fixed step per frame (scene/uplag.js); the last
// upscaled frame N is compared with non-upscaled frames N, N-1, N+1 (mean abs diff / 255). Lowest = which frame the upscaler shows.
//   node bin/uplag.mjs [fsr3|dlss ...] [--frames N] [--warp]
import '../src/register.js';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const argv = process.argv.slice(2);
const warp = argv.includes('--warp');
const fi = argv.indexOf('--frames');
const N = fi >= 0 ? parseInt(argv[fi + 1], 10) : 12;
const modes = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--frames');
if (!modes.length) modes.push('fsr3', 'dlss');

const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { RenderPipeline } = await import('three/webgpu');
const { pass } = await import('three/tsl');
const { upscale, upscaleMRT } = await import('../src/upscale/UpscaleNode.js');
const { build, SIZE } = await import(pathToFileURL(resolve(import.meta.dirname, '../scene/uplag.js')));

const mad = (a, b) => { let s = 0; for (let i = 0; i < a.length; i += 4) for (let c = 0; c < 3; c++) s += Math.abs(a[i + c] - b[i + c]); return s / (a.length / 4 * 3) / 255; };


// Upscaled run renders frames 0..N-1 (history builds up, last one is index N-1); native run gives every frame for reference.
const native = [];
{
  const renderer = await new NativeRenderer({ ...SIZE, warp, reversedDepthBuffer: true }).init();
  const { scene, camera, step } = build();
  for (let f = 0; f <= N; f++) { step(f); renderer.beginFrame(); renderer.render(scene, camera); native.push(Buffer.from(renderer.readPixels())); }
  await renderer.dispose();
}
const upRun = async mode => {
  const renderer = await new NativeRenderer({ ...SIZE, warp, reversedDepthBuffer: true }).init();
  if (!renderer.info.upscale[mode]) { console.log(`skip ${mode}: unsupported`); await renderer.dispose(); return null; }
  const { scene, camera, step } = build();
  const pipeline = new RenderPipeline(renderer);
  const scenePass = pass(scene, camera);
  scenePass.setMRT(upscaleMRT(mode));   // the upscaler's inputs are the caller's to set
  pipeline.outputNode = upscale(scenePass, { mode, quality: 'quality' });
  for (let f = 0; f < N; f++) { step(f); renderer.beginFrame(); pipeline.render(); }
  const px = Buffer.from(renderer.readPixels());
  pipeline.dispose(); await renderer.dispose();
  return px;
};
const last = N - 1;
console.log(`native frame-to-frame step diff (scale reference): ${mad(native[last], native[last - 1]).toFixed(4)}`);
for (const mode of modes) {
  const px = await upRun(mode);
  if (!px) continue;
  const r = o => mad(px, native[last + o]).toFixed(4);
  console.log(`${mode} all offsets: ${native.map((n, i) => i + ':' + mad(px, n).toFixed(3)).join(' ')}`);
  console.log(`${mode}: vs native N-1(lag 1)=${r(-1)}  vs N(same)=${r(0)}  vs N+1(lead)=${r(1)}`);
}
