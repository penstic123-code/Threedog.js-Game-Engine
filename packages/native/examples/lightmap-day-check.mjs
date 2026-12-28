#!/usr/bin/env node
// Lightmap time keys and the GPU sum (design 2026-12-09-lightmap-baker-design.md section 8 item 12, and the numbers of 5.3), on the native runtime:
//   the bake: examples/lightmap-game with a running clock (LM_VARIANT=day) and --keys 3 takes two day keys and one night key along the sun's track; the manifest carries
//     their times, sun levels and the package size
//   the runtime: one day walked across all three keys: blend weights follow the clock, the pages are redrawn into the pool (RG11B10 on both levels) without one new
//     program, the source layers are freed after each draw, the key after the current pair is read ahead (no file read again over the day), and the frame time a band adds is read from the GPU timer (frameGpuMs) with and without a band in the frame
//   the default pool of each level for 1024 and 2048 pages: its GPU bytes as the backend counts them (renderer.info.memory.textureBytes) = what describe() reports, under 320 MB;
//     both levels in RG11B10, so the high level keeps 16 slots of 2048^2 (285 MB)
//   section 8 item 9: a bake with the automatic keys (7 by day on the equinox track + 1 at night); the GPU blend between two keys (the middle of the widest pair before noon and
//     after it), and the same morning time at the summer and the winter solstice (the equinox keys scaled by the sun's level), each read back from the pool and compared region by
//     region (box faces, the ground around each box, the open ground) with a pt bake of one key at that very time and day: the same tracer, so what differs is what the blend and
//     the seasons cost. Line: middle times 0.85-1.15; the seasons are reported (beyond 0.8-1.2 the design asks for keys along more tracks)
// Needs DX12 ray tracing hardware (the bake). One heavy test: run it alone.
//   node examples/lightmap-day-check.mjs [--keep]
import '../src/register.js';
import { exposureToEv100 } from '../../engine/render/units.js';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { isolateTestSession, tempProject } from './fixtures/tempProject.mjs';

isolateTestSession();
const work = tempProject('3dog-lmday-', { keep: process.argv.includes('--keep') });
const HERE = import.meta.dirname, OUT = join(work, 'day'), GAME = join(HERE, 'lightmap-game'), BIN = resolve(HERE, '../bin/bakeLightmap.mjs');
const fails = [];
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) fails.push(msg); };

// ---- the bake
const t0 = performance.now();
const baked = spawnSync(process.execPath, [BIN, GAME, '--quality', 'preview', '--page', '1024', '--spp', '32', '--keys', '3', '--out', OUT], { env: { ...process.env, LM_VARIANT: 'day' }, encoding: 'utf8' });
check(baked.status === 0, `bake --keys 3: exit ${baked.status}, ${((performance.now() - t0) / 1000).toFixed(1)} s${baked.status ? '\n' + (baked.stderr || baked.stdout).slice(-800) : ''}`);
console.log(baked.stdout.split('\n').filter(l => /keys|package|baked/.test(l)).join('\n'));
const man = JSON.parse(readFileSync(join(OUT, 'manifest.json'), 'utf8'));
const times = man.keys.map(k => k.time), dayKeys = man.keys.filter(k => k.sunIlluminance > 0);
check(man.keys.length === 3 && new Set(times).size === 3 && dayKeys.length === 2 && man.layers.length === 7 && man.layers.includes('sun.k2') && man.layers.includes('local.static'),
  `manifest: keys at ${times.map(t => t.toFixed(3)).join(', ')} (sun ${man.keys.map(k => k.sunIlluminance.toFixed(2)).join(' / ')}), layers ${man.layers.join(' ')}`);
check(man.package?.totalMB > 0 && man.package.perKeyMB > 0, `package ${JSON.stringify(man.package)} (${man.pages.length} page(s) of ${man.settings.page}^2)`);

// ---- the runtime
// three and the engine are imported here, after register.js ran: a static import is resolved before register installs its three resolve hook, so it would load a second three
// (and a second copy of the engine's lightmap modules, whose pool the running engine does not know: its read-back is all zeros)
const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');
const { rasterTexels } = await import('../src/lightmapTexels.js');
const { poolShape, POOL_CEILING_MB, keyBlend } = await import('../../engine/render/lightmap.js');
const { LightmapPool } = await import('../../engine/render/lightmapComposite.js');
const { buildScene, useDay } = await import('./lightmap-game/scene.mjs');
const run = async level => {
  const engine = createEngine({ tools: true, title: 'lmday', name: 'lmday', width: 64, height: 64, headless: true, picture: false, lightmap: OUT, quality: { preset: level, rt: false, exposure: { ev100: exposureToEv100(1) } },
    assets: { root: dirname(HERE), cacheDir: join(work, 'cache') } });
  engine.gfx.gi.set({ auto: false });
  buildScene(engine);
  await useDay(engine);
  await engine.start();
  const cal = engine.calendar;
  cal.dayLength = Infinity;   // the test moves the clock itself
  const lm = engine._lightmap; await lm?.whenReady;
  // every layer file the runtime reads from here on: the pair around the clock and the key after it are read ahead and kept, so no file is read twice
  const reads = [], hostFetch = engine.host.fetch.bind(engine.host);
  engine.host.fetch = (url, ...rest) => { if (/\.ktx2$/.test(String(url))) reads.push(String(url).split('/').pop()); return hostFetch(url, ...rest); };
  const busy = () => lm._job || lm._preparing || [...lm._resident.values()].some(x => lm._behind(x));
  const step = async () => { await engine.dev.step(1 / 60); await new Promise(r => setTimeout(r, 2)); };
  for (let i = 0; i < 5; i++) await step();
  // three's own pipeline cache: a new program is a new entry
  const d0 = engine.describe().render.lightmap, programs = () => engine.renderer._pipelines?.caches?.size ?? -1, p0 = programs();
  // one day across the three keys: 12 clock steps, each drawn to the end
  const out = { level, format: d0.format, memoryMB: d0.memoryMB, size: d0.size, slots: d0.slots, blends: [], redraws: 0, bandMs: [], idleMs: [], maxSource: 0 };
  const sorted = [...times].sort((a, b) => a - b);
  out.misses = [];
  for (let i = 0; i < 12; i++) {
    const t = (sorted[0] + i / 12) % 1;
    // before the clock moves: the layers the new time draws with are already on the CPU (read ahead while the previous time was drawn)
    if (i > 0) for (const b of keyBlend(man.keys, t)) if (b.w > 0) for (const p of lm._resident.keys()) for (const L of ['sun', 'sky']) if (!lm._bytes.has(`${p}|${L}.${man.keys[b.i].id}`)) out.misses.push(`${t.toFixed(3)} ${p}|${L}.${man.keys[b.i].id}`);
    cal.timeOfDay = t;
    for (let f = 0; f < 600 && (f < 2 || busy()); f++) {
      const drawing = !!lm._job;
      await step();
      out.maxSource = Math.max(out.maxSource, lm.pool.sourceBytes);
      (drawing ? out.bandMs : out.idleMs).push(engine.renderer.backend.gpuMs ?? NaN);
      if (drawing && !lm._job) out.redraws++;
    }
    out.blends.push(engine.describe().render.lightmap.blend.map(b => `${b.key}:${b.w.toFixed(2)}`).join(' '));
  }
  const d1 = engine.describe().render.lightmap;
  out.reads = reads; out.ahead = [...lm._bytes.keys()];
  out.programs = [p0, programs()]; out.after = { memoryMB: d1.memoryMB, src: lm.pool.sourceBytes, loaded: d1.loaded, pages: d1.pages };
  // the level's default pool for a world of many pages: made and drawn into (so the GPU texture exists), counted by the backend, then freed
  out.pools = [1024, 2048].map(page => {
    const shape = poolShape(engine.renderer, level, page, Infinity), before = engine.renderer.info.memory.textureBytes, pool = new LightmapPool(engine.renderer, shape.size, shape.slots, shape.compact);
    const job = pool.begin([]); while (!job.step());
    const counted = engine.renderer.info.memory.textureBytes - before, row = { page, ...shape, countedMB: counted / 1e6, describedMB: pool.poolBytes / 1e6 };
    pool.dispose();
    return row;
  });
  await engine.dispose?.();
  return out;
};
const med = a => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : NaN; };
for (const level of ['high', 'low']) {
  const r = await run(level);
  console.log(`  ${level}: ${r.format}, pool ${r.size}^2 x (${r.slots} + 1), blends ${r.blends.join(' | ')}`);
  check(r.blends.some(b => b.includes('k0') && b.includes('k1')) && r.blends.some(b => b.includes('k1') && b.includes('k2')) && r.blends.some(b => b.includes('k2') && b.includes('k0')),
    `${level}: the clock crossed all three key pairs (k0-k1, k1-k2, k2-k0)`);
  check(r.redraws >= 6 && r.programs[0] > 0 && r.programs[0] === r.programs[1], `${level}: ${r.redraws} page redraws over the day, programs ${r.programs[0]} -> ${r.programs[1]} (no new program)`);
  const twice = r.reads.filter((f, i) => r.reads.indexOf(f) !== i);
  check(r.misses.length === 0 && twice.length === 0, `${level}: the keys the clock moves to were read ahead: ${r.misses.length} layer(s) missing when the clock moved${r.misses.length ? ' (' + r.misses.slice(0, 4).join(', ') + ')' : ''}, ${r.reads.length} file read(s) over the day, ${twice.length} read twice; CPU holds ${r.ahead.length} layer files at the end`);
  check(r.after.src === 0 && r.maxSource > 0 && r.after.loaded === r.after.pages, `${level}: source layers on the GPU only while drawn (peak ${(r.maxSource / 1e6).toFixed(2)} MB, 0 after); memoryMB ${JSON.stringify(r.after.memoryMB)}`);
  const band = med(r.bandMs), idle = med(r.idleMs);
  console.log(`  ${level}: GPU frame ${idle.toFixed(3)} ms without a band, ${band.toFixed(3)} ms with one (median of ${r.bandMs.length} / ${r.idleMs.length} frames): a band adds ${(band - idle).toFixed(3)} ms`);
  check(Number.isFinite(band - idle) ? band - idle <= 0.2 : true, `${level}: a band of the GPU sum adds <= 0.2 ms of GPU time per frame (${Number.isFinite(band - idle) ? (band - idle).toFixed(3) + ' ms' : 'no GPU timer: not measured'})`);
  // both levels store RG11B10 here (the resolve rounds to the nearest value it holds), so the high level's 2048^2 default keeps all 16 slots: 17 x 16.78 MB
  const big = r.pools.find(p => p.page === 2048);
  check(big.format === 'rg11b10' && big.slots === (level === 'high' ? 16 : 9), `${level}: the 2048^2 default pool is ${big.slots} slots in ${big.format} (want ${level === 'high' ? 16 : 9} in rg11b10)`);
  for (const p of r.pools) check(p.countedMB > 0 && Math.abs(p.countedMB - p.describedMB) < 1e-3 && p.countedMB <= POOL_CEILING_MB,
    `${level}: default pool for ${p.page}^2 pages: ${p.slots} slots + 1 spare x ${p.size}^2 ${p.format} = ${p.countedMB.toFixed(2)} MB on the GPU (describe ${p.describedMB.toFixed(2)} MB, ceiling ${POOL_CEILING_MB})`);
}

// ---- section 8 item 9: the blend against pt at the very time
const bake = (out, extra, env = {}) => {
  const t = performance.now(), r = spawnSync(process.execPath, [BIN, GAME, '--quality', 'preview', '--page', '1024', ...extra, '--out', out], { env: { ...process.env, LM_VARIANT: 'day', ...env }, encoding: 'utf8' });
  check(r.status === 0, `bake ${extra.join(' ')} ${JSON.stringify(env)}: exit ${r.status}, ${((performance.now() - t) / 1000).toFixed(1)} s${r.status ? '\n' + (r.stderr || r.stdout).slice(-800) : ''}`);
  return JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
};
const AUTO = join(work, 'auto'), auto = bake(AUTO, ['--keys', 'auto']);
const dayTimes = auto.keys.filter(k => k.sunIlluminance > 0).map(k => k.time).sort((a, b) => a - b);
console.log(`  auto keys: ${auto.keys.map(k => `${k.id} ${k.time.toFixed(4)} sun ${k.sunIlluminance.toFixed(2)}`).join(', ')}`);
/** the middle of the widest pair of neighbouring day keys on one side of noon */
const widest = side => { let best = null; for (let i = 0; i + 1 < dayTimes.length; i++) { const [a, b] = [dayTimes[i], dayTimes[i + 1]]; if ((side < 0 ? b <= 0.5 : a >= 0.5) && (!best || b - a > best[1] - best[0])) best = [a, b]; } return best; };
const pairs = [widest(-1), widest(1)];
check(auto.keys.length === 8 && dayTimes.length === 7 && pairs.every(Boolean), `auto bake: ${auto.keys.length} keys, ${dayTimes.length} by day; widest pairs ${pairs.map(p => p?.map(t => t.toFixed(4)).join('-')).join(' and ')}`);
const morning = (pairs[0][0] + pairs[0][1]) / 2, afternoon = (pairs[1][0] + pairs[1][1]) / 2;
const cases = [
  { name: 'morning, between two keys', t: morning, day: 1, line: [0.85, 1.15] },
  { name: 'afternoon, between two keys', t: afternoon, day: 1, line: [0.85, 1.15] },
  { name: 'summer solstice, same morning time', t: morning, day: 92, report: [0.8, 1.2] },
  { name: 'winter solstice, same morning time', t: morning, day: 274, report: [0.8, 1.2] },
];
for (const [i, c] of cases.entries()) {
  c.dir = join(work, `ref${i}`);
  const m = bake(c.dir, ['--keys', '1'], { LM_TIME: String(c.t), LM_DAY: String(c.day) });
  c.t = m.keys[0].time; c.day = m.keys[0].day;   // the clock moved a little while the game settled: the reference's own time is the one compared at
}

/**
 * Read page 0 of the pool back at each (day, time) on the high level (RG11B10 here, RGBA16F where a device has no such target), as luminance per texel in the bake's own texel order, and the regions of the page: texels drawn from
 * the mounted meshes (their uv1 through the ST, the same rasterTexels the bake uses), named by mesh and face; the ground's top by its distance to the nearest box
 */
/** One unsigned small float: a 5-bit exponent (bias 15) over m mantissa bits @param {number} bits @param {number} m */
const unpackSmallFloat = (bits, m) => { const e = bits >>> m, f = bits & ((1 << m) - 1); return e === 0 ? f * 2 ** (-14 - m) : e === 31 ? (f ? NaN : Infinity) : (1 + f / 2 ** m) * 2 ** (e - 15); };
const readPool = async (dir, at) => {
  const engine = createEngine({ tools: true, title: 'lmday9', name: 'lmday9', width: 64, height: 64, headless: true, picture: false, lightmap: dir, quality: { preset: 'high', rt: false, exposure: { ev100: exposureToEv100(1) } },
    assets: { root: dirname(HERE), cacheDir: join(work, 'cache') } });
  engine.gfx.gi.set({ auto: false });
  buildScene(engine);
  await useDay(engine);
  await engine.start();
  const cal = engine.calendar; cal.dayLength = Infinity;
  const lm = engine._lightmap; await lm?.whenReady;
  const busy = () => lm._job || lm._preparing || [...lm._resident.values()].some(x => lm._behind(x));
  const step = async () => { await engine.dev.step(1 / 60); await new Promise(r => setTimeout(r, 2)); };
  const size = lm.size, half = THREE.DataUtils.fromHalfFloat, out = [];
  // the regions, from the meshes as mounted
  const tris = [], names = [];
  for (const [mesh, x] of lm._entries) {
    if (x.page !== 0) continue;
    names.push(mesh.name);
    const g = mesh.geometry, pos = g.attributes.position, uv = g.attributes.uv1, ix = g.index, n = ix ? ix.count : pos.count, [s, , ox, oy] = x.st;
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), nrm = new THREE.Vector3();
    for (let t = 0; t < n; t += 3) {
      const v = [0, 1, 2].map(k => ix ? ix.getX(t + k) : t + k);
      a.fromBufferAttribute(pos, v[0]).applyMatrix4(mesh.matrixWorld); b.fromBufferAttribute(pos, v[1]).applyMatrix4(mesh.matrixWorld); c.fromBufferAttribute(pos, v[2]).applyMatrix4(mesh.matrixWorld);
      nrm.subVectors(b, a).cross(c.clone().sub(a)).normalize();
      tris.push({ uv: v.flatMap(k => [(uv.getX(k) * s + ox) * size, (uv.getY(k) * s + oy) * size]), pos: [a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z], normal: nrm.toArray(), chart: names.length });
    }
  }
  const gb = rasterTexels(tris, size), region = new Array(size * size).fill(null);
  const boxes = [['A', 0], ['B', 40]];
  for (let i = 0; i < size * size; i++) {
    if (gb[i * 8 + 3] < 0.5) continue;
    const name = names[gb[i * 8 + 7] - 1], nx = gb[i * 8 + 4], ny = gb[i * 8 + 5], nz = gb[i * 8 + 6];
    if (name === 'ground') {
      if (ny < 0.9) continue;   // the slab's thin sides
      const [id, d] = boxes.map(([id, bx]) => [id, Math.max(Math.abs(gb[i * 8] - bx), Math.abs(gb[i * 8 + 2])) - 1]).sort((p, q) => p[1] - q[1])[0];
      if (d < 0.1) continue;   // under the box and its contact edge
      region[i] = d < 2 ? `ground within 2 m of box ${id}` : 'ground in the open';
    } else {
      const ax = [Math.abs(nx), Math.abs(ny), Math.abs(nz)], k = ax.indexOf(Math.max(...ax)), sign = [nx, ny, nz][k] > 0 ? '+' : '-';
      if (k === 1 && sign === '-') continue;   // the face on the ground
      region[i] = `${name} ${sign}${'xyz'[k]}`;
    }
  }
  for (const c of at) {
    cal.day = c.day; cal.timeOfDay = c.t;
    for (let f = 0; f < 600 && (f < 2 || busy()); f++) await step();
    const slot = lm._resident.get(0)?.slot ?? -1;
    const px = slot >= 0 ? await engine.renderer.readRenderTargetPixelsAsync(lm.pool.target, 0, 0, size, size, 0, slot) : null;
    const L = new Float32Array(size * size), rg11 = lm.pool.format === 'rg11b10';
    // RG11B10 comes back as one 32-bit word a texel (R in bits 0-10, G 11-21, B 22-31), RGBA16F as four halves
    const words = px && rg11 ? new Uint32Array(px.buffer, px.byteOffset, px.byteLength >> 2) : null, ok = rg11 ? words?.length === size * size : px?.length === size * size * 4;
    if (ok) for (let i = 0; i < L.length; i++) {
      const [r, g, b] = rg11 ? [unpackSmallFloat(words[i] & 0x7ff, 6), unpackSmallFloat((words[i] >>> 11) & 0x7ff, 6), unpackSmallFloat(words[i] >>> 22, 5)] : [half(px[i * 4]), half(px[i * 4 + 1]), half(px[i * 4 + 2])];
      L[i] = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    out.push({ L, blend: engine.describe().render.lightmap.blend.map(b => `${b.key}:${b.w.toFixed(2)}`).join(' '), slot, ok });
  }
  await engine.dispose?.();
  return { size, region, reads: out };
};
/** The read-back rows may be in either order (the pool is a render target): the one whose lit texels cover the drawn regions is the bake's */
const orient = (L, region, size) => {
  const cover = flip => { let n = 0, lit = 0; for (let i = 0; i < L.length; i++) if (region[i]) { n++; const y = Math.floor(i / size), j = flip ? (size - 1 - y) * size + i % size : i; if (L[j] > 0) lit++; } return lit / Math.max(1, n); };
  const a = cover(false), b = cover(true);
  return { flip: b > a, cover: Math.max(a, b) };
};
const blended = await readPool(AUTO, cases);
for (const [i, c] of cases.entries()) {
  const ref = (await readPool(c.dir, [c])).reads[0], got = blended.reads[i], { size, region } = blended;
  const o = orient(ref.L, region, size), at = j => { const y = Math.floor(j / size); return o.flip ? (size - 1 - y) * size + j % size : j; };
  const sum = new Map();
  for (let j = 0; j < region.length; j++) if (region[j]) { const r = sum.get(region[j]) ?? { n: 0, b: 0, p: 0 }; r.n++; r.b += got.L[at(j)]; r.p += ref.L[at(j)]; sum.set(region[j], r); }
  const rows = [...sum].filter(([, r]) => r.n >= 16).map(([name, r]) => ({ name, n: r.n, ratio: r.b / r.p, pt: r.p / r.n })).sort((a, b) => a.name < b.name ? -1 : 1);
  console.log(`  ${c.name} (day ${c.day}, time ${c.t.toFixed(4)}; blend ${got.blend}; rows ${o.flip ? 'flipped' : 'as read'}, regions covered ${(o.cover * 100).toFixed(1)} %):`);
  for (const r of rows) console.log(`    ${r.name.padEnd(28)} L/pt ${r.ratio.toFixed(3)}  (pt ${r.pt.toExponential(3)}, ${r.n} texels)`);
  const lo = Math.min(...rows.map(r => r.ratio)), hi = Math.max(...rows.map(r => r.ratio));
  check(got.ok && ref.ok && o.cover > 0.98 && rows.length >= 8, `${c.name}: page read back from the pool (blend and reference: read ${got.ok}/${ref.ok}, layer ${got.slot}/${ref.slot}, lit texels ${got.L.filter(v => v > 0).length}/${ref.L.filter(v => v > 0).length}), ${rows.length} regions`);
  if (c.line) check(lo >= c.line[0] && hi <= c.line[1], `${c.name}: every region's L/pt ${lo.toFixed(3)}-${hi.toFixed(3)} within ${c.line.join('-')}`);
  else console.log(`  ${c.name}: L/pt ${lo.toFixed(3)}-${hi.toFixed(3)}${lo >= c.report[0] && hi <= c.report[1] ? ` within ${c.report.join('-')} (reported only)` : ` OUTSIDE ${c.report.join('-')}: the design asks for keys along more tracks`}`);
}
console.log(fails.length ? `${fails.length} FAILED` : 'all passed');
process.exit(fails.length ? 1 : 0);
