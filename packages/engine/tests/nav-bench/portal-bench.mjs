#!/usr/bin/env node
// Maintainer script (under engine/tests so it may import the engine by relative path; no index.html, so `threedog test` skips it), not part of `npm test`:
// M3 of docs/plans/2026-12-08-collision-nav-design.md: what does the coarse layer (modules/characters/pathCoarse.js, the portal graph of 64 m blocks) cost on the main thread?
//   node packages/engine/tests/nav-bench/portal-bench.mjs [--density=100,25] [--km=5]
// Scene: flat ground, one tree (circle collider, r 0.4 m) per `density` m2 on a jittered grid, body r 0.4 m. Measures (a) one lattice sample and one portal's flood fill, (b) a 5 km route at 3 slices a step as pathAsync.js spends them, threads 0 (graph built and searched here)
// and threads on (lattices sampled here, linking and search in the worker's mirror; a reply is taken to land the step after it was asked), (c) the same route again from the cache, (d) heap.
//   --ridge adds the wall of spec 'long path 5 km crosses ridge' (z = 0, x -1500..1500, a 40 m gap at x 400..440; the route then runs z -2500 -> 2500).
import { Colliders } from '../../modules/collision/Collision.js';
import { PortalGraph, BlockSampler, BLOCK, WAIT, MISSING, blockOf } from '../../modules/characters/pathCoarse.js';
import { runToEnd } from '../../core/base/util.js';
const arg = (k, d) => (process.argv.find(a => a.startsWith(`--${k}=`)) ?? `--${k}=${d}`).split('=')[1];
const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(s.length * p))].toFixed(3); };
const stat = a => ({ median: q(a, .5), p99: q(a, .99), max: +Math.max(...a).toFixed(2) });

for (const density of arg('density', '100,25').split(',').map(Number)) {
  const km = +arg('km', 5), half = km * 500 + 200, per = Math.ceil(2 * half / Math.sqrt(density));
  const engine = { control: { movement: { slopeRatio: 1, radius: 0.4, height: 1.8 } }, ground: { has: () => true, height: () => 0, water: () => -Infinity, slope: () => 0, forEachCollider: null } };
  const col = new Colliders(engine); engine.colliders = col;
  let seed = 4242; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296, SP = Math.sqrt(density);
  // only the trees a corridor of the route needs: a 600 m wide band along z = 0 (the route is straight here: the tree field is the cost, not a detour)
  let trees = 0;
  for (let i = 0; i < per; i++) for (let j = 0; j < Math.min(per, Math.ceil(600 / SP)); j++) {
    const x = -half + (i + 0.15 + 0.7 * rnd()) * SP, z = -300 + (j + 0.15 + 0.7 * rnd()) * SP;
    col.add({ shape: 'circle', position: [x, 0, z], radius: 0.4, height: 6, occluder: false }); trees++;
  }
  const ridge = process.argv.includes('--ridge');
  if (ridge) { col.add({ shape: 'box', position: [-550, 0, 0], size: [1900, 6, 4] }); col.add({ shape: 'box', position: [970, 0, 0], size: [1060, 6, 4] }); }
  const SLICES = 3, from = ridge ? [0, -km * 500] : [-km * 500, 0], to = ridge ? [0, km * 500] : [km * 500, 0];
  const g = new PortalGraph(engine);
  // (a) one block, cold: its lattice sample (the main thread's share with threads on; threads 0 the whole build), then every portal's flood fill (done lazily inside a search)
  const samples = [], floods = [];
  for (let k = 0; k < 40; k++) {
    g.block(k % 20, Math.floor(k / 20) - 1);
    const t0 = performance.now(); g.pump(); samples.push(performance.now() - t0);
    const b = g.blocks.get([...g.blocks.keys()].at(-1));
    const v = b.cls(0);
    for (const p of v.portals) { const t1 = performance.now(); v.links.get(p.n); floods.push(performance.now() - t1); }
  }
  g.clear(); g.built = 0;
  // (b1) threads 0: per step, SLICES slices shared by the oldest block build and the search (pathAsync.js work())
  const steps0 = [], search = g.search(from[0], from[1], to[0], to[1]), t0 = performance.now();
  let n0 = 0, route = null;
  for (; n0 < 200000; n0++) {
    const t = performance.now(); let left = SLICES, r = null;
    for (let moved = true; left > 0 && moved && !r;) {
      moved = false;
      if (g.pump()) { left--; moved = true; }
      if (left > 0) { const s = search.next(); if (s.done) r = s; else if (s.value !== WAIT) { left--; moved = true; } }
    }
    steps0.push(performance.now() - t);
    if (r) { route = r.value; break; }
  }
  const total0 = performance.now() - t0;
  // (b2) threads on: per step the sampler spends SLICES samples, the worker mirror searches when every block it asked for is sampled; its reply lands next step
  const smp = new BlockSampler(engine), mirror = new PortalGraph(), stepsW = [], workerMs = [];
  let linkMs = 0, need = [[blockOf(from[0]), blockOf(from[1])], [blockOf(to[0]), blockOf(to[1])]], nW = 0, rounds = 0, routeW = null, reply = null;
  for (; nW < 200000; nW++) {
    const t = performance.now();
    if (reply) { if (reply === MISSING) { need = [...mirror.missing.values()]; smp.lack(need); } else { routeW = reply; break; } reply = null; }
    for (let k = 0; k < SLICES && smp.pump(); k++);
    const ready = need.every(([bx, bz]) => smp.ready(bx, bz));
    stepsW.push(performance.now() - t);
    if (ready) { const tp = performance.now(); mirror.put(smp.take()); linkMs += performance.now() - tp; need = []; }
    if (ready) { rounds++; mirror.stamp = smp.stamp(); const tw = performance.now(); reply = runToEnd(mirror.search(from[0], from[1], to[0], to[1])); workerMs.push(performance.now() - tw); if (reply === null) { routeW = null; break; } }
  }
  // (c) again, all cached: the whole search
  const t1 = performance.now(), again = runToEnd(g.search(from[0], from[1], to[0], to[1])), cached = performance.now() - t1;
  const mem = process.memoryUsage().heapUsed;
  console.log(JSON.stringify({
    density: `1 tree / ${density} m2`, ridge, trees, sampleMs: stat(samples), floodMs: stat(floods),
    threads0: { blocksBuilt: g.built, steps: n0 + 1, stepMs: stat(steps0), totalMs: +total0.toFixed(0) },
    threadsOn: { blocksSampled: smp.built, steps: nW + 1, rounds, stepMs: stat(stepsW), workerSearchMs: +workerMs.reduce((a, b) => a + b, 0).toFixed(0), workerLinkMs: +linkMs.toFixed(0), same: JSON.stringify(routeW) === JSON.stringify(route) },
    portals: route?.length ?? null, routeLenKm: route ? +(route.reduce((d, p, i) => i ? d + Math.hypot(p.x - route[i - 1].x, p.z - route[i - 1].z) : d, 0) / 1000).toFixed(2) : null,
    cachedRouteMs: +cached.toFixed(2), cachedOk: Array.isArray(again), heapMB: Math.round(mem / 1048576), BLOCK,
  }));
}
