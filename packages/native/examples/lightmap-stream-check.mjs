#!/usr/bin/env node
// Lightmap pages by block, signatures and the runtime checks (design 2026-12-09-lightmap-baker-design.md section 8 items 10, 13, 15), on the native runtime:
//   the CLI: `bakeLightmap` bakes examples/lightmap-game (two boxes 40 m apart, an 8 m block grid: pages of several blocks), `--check` says "up to date" (exit 0) and exits 1
//     for a box 1 cm off, another ground colour, another sun colour (10)
//   the runtime: a source near one box reads the pages of the blocks around it only, the far box is on the probes (13); the ray path holds no page and the raster path takes them
//     back (15); a mounted box the game moves 1 m goes back to the probes and says "moved at runtime" (15)
// Needs DX12 ray tracing hardware (the bake). One heavy test: run it alone.
//   node examples/lightmap-stream-check.mjs [--keep]
import '../src/register.js';
import { exposureToEv100 } from '../../engine/render/units.js';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { isolateTestSession, tempProject } from './fixtures/tempProject.mjs';

isolateTestSession();
const HERE = import.meta.dirname, GAME = join(HERE, 'lightmap-game'), BIN = resolve(HERE, '../bin/bakeLightmap.mjs');
const OUT = tempProject('3dog-lmstream-', { keep: process.argv.includes('--keep') });
const fails = [];
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) fails.push(msg); };
const cli = (args, variant = '') => spawnSync(process.execPath, [BIN, GAME, '--quality', 'preview', '--page', '1024', '--spp', '64', '--chunk', '8', '--out', OUT, ...args], { env: { ...process.env, LM_VARIANT: variant }, encoding: 'utf8' });

// ---- the bake and --check (10)
const baked = cli([]);
check(baked.status === 0, `bake: exit ${baked.status}${baked.status ? '\n' + (baked.stderr || baked.stdout).slice(-600) : ''}`);
const man = JSON.parse(readFileSync(join(OUT, 'manifest.json'), 'utf8'));
const chunks = new Set(man.pages.map(p => p.chunk.join(',')));
check(man.settings.chunk === 8 && chunks.size >= 2 && man.pages.every(p => p.file.startsWith(`p${p.chunk[0]}_${p.chunk[1]}_`) && p.materials), `manifest: ${man.pages.length} page(s) in ${chunks.size} blocks (${[...chunks].join(' | ')}), pages carry a materials signature`);
const same = cli(['--check']);
check(same.status === 0 && /up to date/.test(same.stdout), `--check on the scene as baked: exit ${same.status} (${same.stdout.trim().split('\n').pop()})`);
for (const [variant, word] of [['moved', 'moved'], ['color', 'materials'], ['light', 'lights']]) {
  const r = cli(['--check'], variant);
  check(r.status === 1 && r.stdout.includes(word), `--check with ${variant}: exit ${r.status}, says "${word}": ${r.stdout.includes(word)}`);
}

// ---- the runtime: blocks, the ray path, a mesh moved
const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');
const { buildScene } = await import('./lightmap-game/scene.mjs');
const { placeOf } = await import('../../engine/render/lightmapPlace.js');
const engine = createEngine({ tools: true, streaming: true, title: 'lmstream', name: 'lmstream', width: 64, height: 64, headless: true, picture: false, lightmap: OUT, quality: { preset: 'low', rt: true, exposure: { ev100: exposureToEv100(1) } },
  assets: { root: dirname(HERE), cacheDir: join(OUT, 'cache') } });
engine.gfx.gi.set({ auto: false });
const S = buildScene(engine);
engine.stream.radius = 4;   // the block of 8 m the source stands in and its neighbours, not the box 40 m away
// Load Ray Reconstruction at device creation, then start on raster so both path transitions are real.
const rt = engine.mod.get('render.rayTracing');
rt.setBase(false);
await engine.start();
const src = engine.stream.addSource([0, 0, 0], { radius: 4, physics: false });
const st = m => placeOf(m)[1], lm = () => engine.describe().render.lightmap;
const settle = async (frames = 40) => { for (let i = 0; i < frames; i++) { await engine.dev.step(1 / 60); await new Promise(r => setTimeout(r, 5)); } };
await engine._lightmap?.whenReady; await settle();
const d1 = lm();
check(d1.pages === man.pages.length && d1.loaded >= 1 && d1.loaded < d1.pages && st(S.a) >= 0 && st(S.b) === -1, `source at box A: ${d1.loaded} of ${d1.pages} pages read (slots ${d1.slots}), A on slot ${st(S.a)}, far box B on the probes (${st(S.b)}), GPU ${d1.memoryMB.gpu} MB`);
const pool = engine._lightmap.pool, bytes = pool.poolBytes / 1e6;
check(Math.abs(d1.memoryMB.gpu - bytes) < 1e-6 && pool.sourceBytes === 0 && (d1.slots + 1) * d1.size ** 2 * pool.bytesPerTexel / 1e6 === bytes && d1.memoryMB.cpu > 0,
  `memoryMB ${JSON.stringify(d1.memoryMB)}: gpu = the pool (${d1.slots} slots + 1 spare x ${d1.size}^2 x ${pool.bytesPerTexel} B, ${d1.format}), source layers freed; cpu = compressed files held; package ${d1.packageMB} MB`);
// the far block comes in with a second source
const far = engine.stream.addSource([40, 0, 0], { radius: 4, physics: false }); await settle();
check(lm().loaded > d1.loaded && st(S.b) >= 0, `a source at box B too: ${lm().loaded} pages, B on slot ${st(S.b)}`);
// All resident pages drift on every update. Each must get a turn before any repeats.
const set = engine._lightmap, refreshed = new Set();
for (let i = 0; i < set._resident.size; i++) {
  for (const page of set._resident.values()) page.coef[0] = -1;
  set._startNext();
  await set._preparing;
  if (!set._job) break;
  refreshed.add(set._job.p);
  while (set._job) set._step();
}
check(refreshed.size === set._resident.size, 'continuous changes refresh every resident page');
await set._drain();
far.remove(); await settle();
check(st(S.b) === -1 && lm().loaded === d1.loaded, `that source gone: B back on the probes, ${lm().loaded} pages (slots freed)`);
// the ray path holds no page; back on raster the pages come again
const onRays = async on => { rt.setBase(on); await settle(60); return lm(); };
const r1 = await onRays(true);
check(r1.onRayPath && r1.loaded === 0 && st(S.a) === -1, `ray path: onRayPath ${r1.onRayPath}, ${r1.loaded} pages, A ${st(S.a)}`);
const r2 = await onRays(false);
check(!r2.onRayPath && r2.loaded === d1.loaded && st(S.a) >= 0 && st(S.b) === -1, `raster again: ${r2.loaded} pages, A on slot ${st(S.a)}`);
const r3 = await onRays(true), r4 = await onRays(false);
check(r3.loaded === 0 && r4.loaded === d1.loaded && st(S.a) >= 0, `and back and forth once more: ${r3.loaded} then ${r4.loaded} pages`);
// a game moving a mounted box
S.a.position.x += 1; await settle(30);
const d5 = lm();
check(st(S.a) === -1 && d5.skipped.some(s => s.why === 'moved at runtime') && d5.fallback >= 1, `A moved 1 m: slot ${st(S.a)}, skipped ${JSON.stringify(d5.skipped.map(s => s.why))}`);
S.a.position.x -= 1; await settle(30);
check(st(S.a) >= 0 && lm().skipped.length === 0, `A back: slot ${st(S.a)}, skipped ${lm().skipped.length}`);
src.remove();
await engine.dispose?.();
console.log(fails.length ? `${fails.length} FAILED` : 'all passed');
process.exit(fails.length ? 1 : 0);
void THREE;
