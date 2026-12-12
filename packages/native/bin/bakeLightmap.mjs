#!/usr/bin/env node
// `threedog bake lightmap` on the native runtime: start the game headless, let its scene settle, bake the static meshes into <dir> (default public/light/<scene>, scene main:
// the directory the engine mounts by itself, in the browser and on native).
//   node bin/bakeLightmap.mjs <game dir | main.js> [--scene name] [--quality preview|low|high] [--page 1024|2048] [--spp n] [--keys auto|N] [--resume] [--tile texels] [--chunk metres] [--out dir] [--check]
// --check bakes nothing: it compares the directory's manifest with the scene the game builds (meshes missing or moved, lights, sky, materials, settings, and the key count when
// --keys is given) and exits 1 when anything differs (CI). --tile and --resume are not compared: neither changes a texel.
// Needs DX12 ray tracing hardware (the path tracer uses inline ray queries); without it the run stops with code lightmap-bake-needs-rt.
// Ctrl+C stops after the current pass: finished pages stay on disk, run again with --resume. Why a separate process from the game: the bake owns the GPU for minutes.
import '../src/register.js';
import { existsSync, statSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2), flag = f => args.includes(f), val = f => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const positional = args.filter((a, i) => !a.startsWith('--') && !['--scene', '--quality', '--page', '--spp', '--keys', '--out', '--tile', '--chunk'].includes(args[i - 1]));
if (!positional.length) { console.error('usage: bakeLightmap <game dir | main.js> [--scene name] [--quality preview|low|high] [--page 1024|2048] [--spp n] [--keys auto|N] [--resume] [--tile texels] [--chunk metres] [--out dir] [--check]'); process.exit(2); }
let entry = resolve(positional[0]);
if (existsSync(entry) && statSync(entry).isDirectory()) entry = join(entry, 'main.js');
if (!existsSync(entry)) { console.error(`Entry file not found: ${entry}`); process.exit(2); }
const keysArg = val('--keys') ?? 'auto';
if (keysArg !== 'auto' && !(Number.isInteger(+keysArg) && +keysArg >= 1)) { console.error(`lightmap bake: --keys is auto or a whole number >= 1; got ${keysArg}`); process.exit(2); }

const { createEngine } = await import('../src/engine.js');
const { setDefaultEngineFactory } = await import('../../engine/core/engine/Engine.js');
const { runFrames } = await import('../src/scripted.js');
const { createLightmapBaker, settingsDiffer } = await import('../src/lightmapBake.js');
const { checkScene } = await import('../../engine/render/lightmapSign.js');
const { readManifest, DEFAULT_SCENE } = await import('../../engine/render/lightmapFormat.js');

let engine = null;
setDefaultEngineFactory(opts => (engine = createEngine({ devRoot: dirname(entry), ...opts, argv: args, headless: true, lightmap: false })));
await import(pathToFileURL(entry).href);
if (!engine) { console.error('lightmap bake: the game did not create an engine'); process.exit(1); }
await runFrames(engine, 30);   // the scene is built and settled before the first ray is cast
const scene = val('--scene') ?? DEFAULT_SCENE, dir = resolve(val('--out') ?? join(dirname(entry), 'public/light', scene));
if (flag('--check')) {
  // the settings the directory was baked with, with the command line's changes on top: a flag that would bake other texels shows up as "settings" / "keys"
  // (--tile and --resume never change a texel, so they are not compared: settingsDiffer says why)
  const manifest = readManifest(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')));
  const r = checkScene(manifest, engine.scene), num = f => (val(f) ? +val(f) : undefined);
  const stale = [...r.stale, ...settingsDiffer(manifest, { quality: val('--quality') ?? undefined, page: num('--page'), spp: num('--spp'), chunk: num('--chunk'), keys: val('--keys') ? (keysArg === 'auto' ? 'auto' : +keysArg) : undefined }, engine.calendar)];
  console.log(`lightmap check ${dir}: ${manifest.meshes.length} meshes, ${manifest.pages.length} page(s)`);
  for (const k of r.missing) console.log(`  missing ${k}`);
  for (const k of r.moved) console.log(`  moved ${k}`);
  for (const w of stale) console.log(`  stale: ${w}`);
  const bad = r.missing.length + r.moved.length + stale.length;
  console.log(bad ? 'out of date: bake again with threedog bake lightmap' : 'up to date');
  await engine.dispose();
  process.exit(bad ? 1 : 0);
}
if (!engine.renderer?.info?.raytracing?.supported) { console.error('lightmap-bake-needs-rt: this machine has no DX12 ray tracing; a lightmap is baked only where the path tracer runs'); process.exit(1); }

const baker = createLightmapBaker(engine, {
  dir, quality: val('--quality') ?? 'low', page: val('--page') ? +val('--page') : undefined, spp: val('--spp') ? +val('--spp') : undefined, chunk: val('--chunk') ? +val('--chunk') : undefined, keys: keysArg === 'auto' ? 'auto' : +keysArg, settle: () => runFrames(engine, 6), resume: flag('--resume'), tile: val('--tile') ? +val('--tile') : undefined,
  onProgress: p => console.log(`page ${p.page}/${p.pages}  spp ${p.spp}/${p.sppTotal}  ${p.graysPerSec.toFixed(3)} Gray/s  ${Math.round(p.etaSec)} s left`),
});
process.on('SIGINT', () => { console.log('stopping after this pass; run again with --resume'); baker.cancel(); });
const report = await baker.done;
const kb = n => `${(n / 1024).toFixed(0)} KB`;
console.log(`${report.cancelled ? 'cancelled' : 'baked'} ${report.meshes} meshes in ${report.groups} geometries, ${report.pages.length} page(s), ${report.seconds.toFixed(1)} s (${(report.raysPerSecond / 1e9).toFixed(3)} Gray/s over ${report.traceSeconds.toFixed(1)} s of tracing) -> ${dir}`);
for (const p of report.pages) console.log(`  ${p.file}  occupancy ${(100 * p.occupancy).toFixed(0)} %${p.resumed ? '  (kept from an earlier run)' : `  valid ${(100 * p.validTexels).toFixed(0)} %  solid texels ${p.invalidTexels}  raster ${p.rasterSeconds.toFixed(1)} s, trace ${p.traceSeconds.toFixed(1)} s, clean-up ${p.cleanSeconds.toFixed(1)} s`}`);
if (report.package) console.log(`  keys ${report.keys.length} (${report.keys.map(t => t === null ? 'fixed' : t.toFixed(3)).join(', ')}); package ${report.package.totalMB} MB (uv1 ${report.package.uv1MB} MB, ${report.package.perKeyMB} MB per key)`);
if (report.nonUniform) console.log(`  ${report.nonUniform} stretched instance(s) unwrapped on their own`);
for (const w of report.warnings) console.log(`  unwrap: ${JSON.stringify(w)}`);
for (const s of report.skipped) console.log(`  skipped ${s.key}: ${s.reason}`);
await engine.dispose();
process.exit(report.cancelled ? 130 : 0);
