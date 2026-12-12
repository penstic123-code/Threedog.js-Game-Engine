#!/usr/bin/env node
// Maintainer script (under engine/tests so it may import the engine by relative path; no index.html, so `threedog test` skips it), not part of `npm test`:
// M2 of docs/plans/2026-12-08-collision-nav-design.md: can Recast build terrain tiles with 10k-30k trees, and which way (a or b) is cheaper?
//   node packages/engine/tests/nav-bench/nav-bench.mjs [--trees=10000,30000] [--tile=64] [--paths=100] [--modes=raster,cache,astar]
//   (a) raster: trees are input geometry (8-sided prisms) rasterised into each tile, tile by tile (what a worker would do per 64 m block)
//   (b) cache:  ground-only tiled TileCache, then every tree a cylinder obstacle (maxObstacles raised to the tree count; 1024 is the shipped cap)
//   astar:      characters/astar.js over Collision.walkableAt on the same trees and the same start/goal pairs, for comparison
// Scene: one tree per 100 m2 (jittered grid, trunk r 0.4 m), rolling terrain (slopes under 10 degrees), agent r 0.4 m / h 1.8 m. Each (trees, mode) runs in its own child process
// so RSS numbers do not leak between cells. Prints one JSON line per cell (raw numbers).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const arg = (k, d) => (process.argv.find(a => a.startsWith(`--${k}=`)) ?? `--${k}=${d}`).split('=')[1];
const self = fileURLToPath(import.meta.url);

function main() {
  const pass = ['tile', 'paths', 'edits'].map(k => `--${k}=${arg(k, { tile: 64, paths: 100, edits: 30 }[k])}`);
  for (const n of arg('trees', '10000,30000').split(',')) for (const mode of arg('modes', 'raster,cache,astar').split(',')) {
    const r = spawnSync(process.execPath, ['--max-old-space-size=8192', self, '--one', `--n=${n}`, `--mode=${mode}`, ...pass], { encoding: 'utf8', maxBuffer: 1 << 26 });
    console.log(r.stdout.trim().split('\n').pop() || `FAILED n=${n} ${mode}: ${r.stderr.slice(-500)}`);
  }
}

const TR = 0.4, CR = 0.4, CH = 1.8, TREE_H = 6, SIDES = 8, SP = 10;
const hill = (x, z) => 2.0 * Math.sin(x / 41) + 1.5 * Math.cos(z / 33) + 1.0 * Math.sin((x + z) / 19);   // max slope ~ 0.05 + 0.045 + 0.07 rad: gentle
function scene(n) {
  const side = Math.sqrt(n) * SP, per = Math.ceil(Math.sqrt(n));
  let seed = 12345; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const trees = [];
  for (let i = 0; i < n; i++) trees.push({ x: ((i % per) + 0.15 + 0.7 * rnd()) * SP - side / 2, z: (Math.floor(i / per) + 0.15 + 0.7 * rnd()) * SP - side / 2 });
  return { side, trees };
}
// 16 m cells hash of tree indices, so a tile's trees are found without scanning all
function hashOf(trees) { const H = new Map(), key = (i, j) => i * 100003 + j; trees.forEach((t, k) => { const kk = key(Math.floor(t.x / 16), Math.floor(t.z / 16)); (H.get(kk) ?? H.set(kk, []).get(kk)).push(k); }); return (x0, z0, x1, z1) => { const out = []; for (let i = Math.floor(x0 / 16); i <= Math.floor(x1 / 16); i++) for (let j = Math.floor(z0 / 16); j <= Math.floor(z1 / 16); j++) for (const k of H.get(key(i, j)) ?? []) { const t = trees[k]; if (t.x >= x0 && t.x < x1 && t.z >= z0 && t.z < z1) out.push(k); } return out; }; }
// terrain triangles over a rect (1 m grid, snapped to a global grid so neighbouring tiles share heights exactly)
function terrain(x0, z0, x1, z1, P, I, step = 1) {
  const gx0 = Math.floor(x0 / step), gx1 = Math.ceil(x1 / step), gz0 = Math.floor(z0 / step), gz1 = Math.ceil(z1 / step), w = gx1 - gx0 + 1, base = P.length / 3;
  for (let j = gz0; j <= gz1; j++) for (let i = gx0; i <= gx1; i++) P.push(i * step, hill(i * step, j * step), j * step);
  for (let j = 0; j < gz1 - gz0; j++) for (let i = 0; i < gx1 - gx0; i++) { const a = base + j * w + i; I.push(a, a + w, a + 1, a + 1, a + w, a + w + 1); }
}
function prism(t, P, I) {   // open-top 8-sided prism: walls only (their steepness makes them obstacles, no tiny walkable top)
  const base = P.length / 3, y = hill(t.x, t.z) - 0.3;
  for (let s = 0; s < SIDES; s++) { const a = s / SIDES * Math.PI * 2; P.push(t.x + Math.cos(a) * TR, y, t.z + Math.sin(a) * TR, t.x + Math.cos(a) * TR, y + TREE_H + 0.3, t.z + Math.sin(a) * TR); }
  for (let s = 0; s < SIDES; s++) { const a = base + s * 2, b = base + ((s + 1) % SIDES) * 2; I.push(a, a + 1, b, b, a + 1, b + 1); }
}
const ms = t => +(performance.now() - t).toFixed(2), q = (a, p) => { const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(s.length * p))].toFixed(3); };
const stat = a => ({ median: q(a, .5), p99: q(a, .99), max: +Math.max(...a).toFixed(2), total: +a.reduce((x, y) => x + y, 0).toFixed(0) });
const mem = () => ({ rss: process.memoryUsage().rss, ab: 0 });
const mb = (a, b) => Math.round((b - a) / 1048576);

async function one() {
  const n = +arg('n'), mode = arg('mode'), tileM = +arg('tile'), paths = +arg('paths'), edits = +arg('edits');
  const { side, trees } = scene(n), near = hashOf(trees), half = side / 2;
  const out = { mode, trees: n, side: Math.round(side), tileM };
  const m0 = mem();
  // start / goal pairs shared by every mode: free spots (clear of every trunk by body + trunk radius + margin), 60-150 m apart
  let seed = 777; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const free = () => { for (;;) { const x = (rnd() * 2 - 1) * (half - 10), z = (rnd() * 2 - 1) * (half - 10); if (!near(x - 3, z - 3, x + 3, z + 3).some(k => Math.hypot(trees[k].x - x, trees[k].z - z) < TR + CR + 0.3)) return [x, z]; } };
  const pairs = [];
  while (pairs.length < paths) { const [sx, sz] = free(), [gx, gz] = free(), d = Math.hypot(gx - sx, gz - sz); if (d >= 60 && d <= 150) pairs.push([sx, sz, gx, gz]); }

  if (mode === 'astar') {
    const { Colliders: Collision } = await import('../../modules/collision/Collision.js');
    const { findPath } = await import('../../modules/characters/astar.js');
    const engine = { control: { movement: { slopeRatio: 1, radius: CR, height: CH } }, ground: { has: () => true, height: hill, water: () => -Infinity, slope: () => 0 } };
    const t0 = performance.now(), col = new Collision(engine);
    for (const t of trees) col.add({ shape: 'circle', position: [t.x, hill(t.x, t.z), t.z], radius: TR, height: TREE_H, occluder: false });
    out.buildMs = ms(t0);
    const times = []; let found = 0;
    for (const [sx, sz, gx, gz] of pairs) { const t = performance.now(); const p = findPath((x, z, y) => col.walkableAt(x, z, CR, y), sx, sz, gx, gz, { radius: CR, maxNodes: 24000 }); times.push(performance.now() - t); if (p) found++; }
    out.paths = paths; out.found = found; out.findPathMs = stat(times); out.rssAddedMB = mb(m0.rss, mem().rss);
    return console.log(JSON.stringify(out));
  }

  const core = await import('@recast-navigation/core'), gen = await import('@recast-navigation/generators');
  await core.init();
  const m1 = mem();
  const cs = 0.32, ch = 0.16, tileSize = Math.round(tileM / cs);   // tileM / cs cells: 64 m = 200 cells at 0.32 m
  const tcs = tileSize * cs, tiles = Math.ceil(side / tcs);
  const cfg = { cs, ch, tileSize, walkableSlopeAngle: 50, walkableHeight: Math.ceil(CH / ch), walkableClimb: Math.ceil(0.4 / ch), walkableRadius: Math.ceil(CR / cs) };
  const org = [-half, -50, -half], top = [half, 60, half];
  out.cfg = { cs, ch, tileSize, tiles: `${tiles}x${tiles}`, walkableRadius: cfg.walkableRadius };
  const margin = (cfg.walkableRadius + 3) * cs + 1.5;   // Recast's border plus a trunk and a cell of slack
  const stats = { sizeBytes: 0, fail: 0, empty: 0 };
  const queryPairs = (navMesh) => {
    const query = new core.NavMeshQuery(navMesh), times = []; let found = 0, partial = 0, len = 0;
    for (const [sx, sz, gx, gz] of pairs) {
      const sp = { x: sx, y: hill(sx, sz), z: sz }, gp = { x: gx, y: hill(gx, gz), z: gz };
      const t = performance.now(); const r = query.computePath(sp, gp, { halfExtents: { x: 2, y: 4, z: 2 }, maxPathPolys: 4096, maxStraightPathPoints: 1024 }); times.push(performance.now() - t);
      if (r.success && r.path.length) { found++; len += r.path.length; const e = r.path[r.path.length - 1]; if (Math.hypot(e.x - gp.x, e.z - gp.z) > 1.5) partial++; }
    }
    // sanity: a trunk centre must not be on the mesh (cut out) in either mode
    let leaks = 0; for (let i = 0; i < 400; i++) { const t = trees[Math.floor(rnd() * n)], r = query.findNearestPoly({ x: t.x, y: hill(t.x, t.z), z: t.z }, { halfExtents: { x: 0.05, y: 3, z: 0.05 } }); if (r.success && r.nearestRef && Math.hypot(r.nearestPoint.x - t.x, r.nearestPoint.z - t.z) < 0.02) leaks++; }
    out.trunkCentresOnMesh = `${leaks}/400`;
    out.paths = paths; out.found = found; out.partialPaths = partial; out.waypointsMean = +(len / Math.max(1, found)).toFixed(1); out.findPathMs = stat(times);
    query.destroy?.();
  };

  if (mode === 'raster') {
    const bc = new core.RecastBuildContext();
    const { config: rc, maxTiles, maxPolysPerTile, orig } = gen.buildTiledNavMeshRcConfig({ recastConfig: { ...gen.tiledNavMeshGeneratorConfigDefaults, ...cfg }, navMeshBounds: [org, top] });
    const navMesh = new core.NavMesh();
    navMesh.initTiled(core.NavMeshParams.create({ orig, tileWidth: tcs, tileHeight: tcs, maxTiles, maxPolys: maxPolysPerTile }));
    // the geometry of a tile = terrain + trunks of its rect plus margin; chunky mesh built per tile (included in the time, a worker would do the same per block)
    const build = (tx, tz, skip) => {
      const x0 = org[0] + tx * tcs, z0 = org[2] + tz * tcs, P = [], I = [];
      terrain(x0 - margin, z0 - margin, x0 + tcs + margin, z0 + tcs + margin, P, I);
      const ids = near(x0 - margin, z0 - margin, x0 + tcs + margin, z0 + tcs + margin);
      for (const k of ids) if (k !== skip) prism(trees[k], P, I);
      return { P, I, ids: ids.length };
    };
    const buildTile = (tx, tz, skip) => {
      const g = build(tx, tz, skip), va = new core.VerticesArray(), ta = new core.TrianglesArray(); va.copy(g.P); ta.copy(g.I);
      const cm = new core.RecastChunkyTriMesh(); cm.init(va, ta, g.I.length / 3, 256);
      const bmin = [org[0] + tx * tcs, org[1], org[2] + tz * tcs], bmax = [bmin[0] + tcs, top[1], bmin[2] + tcs];
      const r = gen.generateTileNavMeshData(va, ta, rc, cm, { x: tx, y: tz, bmin, bmax }, { buildBvTree: true }, false, bc);
      navMesh.removeTile(navMesh.getTileRefAt(tx, tz, 0));
      if (r.success && r.data) { stats.sizeBytes += r.data.size; navMesh.addTile(r.data, 1 /* DT_TILE_FREE_DATA */, 0); } else if (r.success) stats.empty++; else stats.fail++;
      cm.destroy(); va.destroy(); ta.destroy();
      return g.ids;
    };
    const times = [], tris = []; const t0 = performance.now();
    for (let tz = 0; tz < tiles; tz++) for (let tx = 0; tx < tiles; tx++) { const t = performance.now(); buildTile(tx, tz); times.push(performance.now() - t); }
    out.buildAllMs = ms(t0); out.tileMs = stat(times); out.tilesBuilt = times.length; out.tileDataMB = +(stats.sizeBytes / 1048576).toFixed(1); out.failedTiles = stats.fail; out.emptyTiles = stats.empty;
    out.rssAfterBuildMB = mb(m1.rss, mem().rss);
    queryPairs(navMesh);
    // cut one tree: rebuild the block it stands in, plus the neighbours when it lies within the margin of an edge
    const et = [], et2 = []; seed = 4242;
    for (let i = 0; i < edits; i++) {
      const k = Math.floor(rnd() * n), t = trees[k], tx = Math.floor((t.x - org[0]) / tcs), tz = Math.floor((t.z - org[2]) / tcs);
      const fx = (t.x - org[0]) - tx * tcs, fz = (t.z - org[2]) - tz * tcs, aff = [[tx, tz]];
      if (fx < margin && tx > 0) aff.push([tx - 1, tz]); if (fx > tcs - margin && tx < tiles - 1) aff.push([tx + 1, tz]);
      if (fz < margin && tz > 0) aff.push([tx, tz - 1]); if (fz > tcs - margin && tz < tiles - 1) aff.push([tx, tz + 1]);
      const t0 = performance.now(); for (const [x, z] of aff) buildTile(x, z, k); const d = performance.now() - t0; (aff.length === 1 ? et : et2).push(d);
    }
    out.editRebuildMs = { interior: et.length ? stat(et) : null, edge: et2.length ? stat(et2) : null, interiorN: et.length, edgeN: et2.length };
    return console.log(JSON.stringify(out));
  }

  if (mode === 'cache') {
    // ground-only TileCache of the whole map, then every tree a cylinder obstacle
    const P = [], I = []; const g0 = performance.now(); terrain(-half, -half, half, half, P, I, 2);
    const t0 = performance.now();
    // TileCache limits found by probing (flat 120 m quad, cs 0.32): ground build fails ('Failed to build nav mesh tiles') from 86 cells up; at 80 cells it builds but obstacles
    // whose cell offset in the tile is past ~40 are silently not cut (8 of 8 cut at 32/50, 4 of 8 at 80, 0 of 60 uncut at 64/72). So (b) uses 64 cells = 20.5 m tiles, not the 64 m of (a)
    const r = gen.generateTileCache(P, I, { ...cfg, tileSize: 64, expectedLayersPerTile: 4, maxObstacles: Math.max(1024, n + 64) }); out.cacheTileCells = 64;
    out.groundBuildMs = ms(t0); out.groundGeomMs = +(t0 - g0).toFixed(1); out.groundTris = I.length / 3;
    if (!r.success) { out.error = r.error; return console.log(JSON.stringify(out)); }
    const { tileCache, navMesh } = r; out.rssAfterGroundMB = mb(m1.rss, mem().rss);
    const settle = () => { let k = 0; while (k++ < 4096 && !tileCache.update(navMesh).upToDate); return k; };
    // add per block (64 m) in batches of <= 48 requests (dtTileCache holds 64 pending), settle after each batch; time per block
    const blocks = new Map(); trees.forEach((t, k) => { const key = Math.floor((t.x + half) / 64) * 1000 + Math.floor((t.z + half) / 64); (blocks.get(key) ?? blocks.set(key, []).get(key)).push(k); });
    const obs = new Array(n), times = []; let refused = 0; const ta = performance.now();
    for (const ks of blocks.values()) {
      const t = performance.now();
      for (let i = 0; i < ks.length; i++) {
        const tr = trees[ks[i]], res = tileCache.addCylinderObstacle({ x: tr.x, y: hill(tr.x, tr.z) - 0.4, z: tr.z }, TR + CR, TREE_H + 0.4);
        if (res.success) obs[ks[i]] = res.obstacle; else refused++;
        if ((i + 1) % 48 === 0) settle();
      }
      settle(); times.push(performance.now() - t);
    }
    out.obstaclesAddedMs = ms(ta); out.blockMs = stat(times); out.blocks = times.length; out.refused = refused;
    out.rssAfterObstaclesMB = mb(m1.rss, mem().rss);
    queryPairs(navMesh);
    const et = []; seed = 4242;
    for (let i = 0; i < edits; i++) { const k = Math.floor(rnd() * n), t = performance.now(); tileCache.removeObstacle(obs[k]); settle(); et.push(performance.now() - t); }
    out.editRebuildMs = stat(et);
    // the shipped cap: how many obstacles does the default 1024 accept, and what does it say after
    const r2 = gen.generateTileCache([-5, 0, -5, 5, 0, -5, -5, 0, 5, 5, 0, 5], [0, 2, 1, 1, 2, 3], { ...cfg, tileSize: 64, maxObstacles: 1024 }); let ok = 0;
    if (r2.success) { for (let i = 0; i < 1100; i++) { const res = r2.tileCache.addCylinderObstacle({ x: i * 0.001, y: 0, z: 0 }, 0.4, 2); if (res.success) { ok++; if (ok % 48 === 0) r2.tileCache.update(r2.navMesh); } } out.cap1024Accepted = ok; }
    return console.log(JSON.stringify(out));
  }
}

if (process.argv.includes('--one')) await one(); else main();
