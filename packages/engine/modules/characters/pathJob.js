// Async pathfinding batch solver: the same code answers in the path worker (pathWorker.js), in the lane's main-thread fallback,
// and in engine._commits' fallback when a worker reply is late (pathAsync.js). Worker-safe: no three.js, no engine objects.
// A batch carries everything that is not mirrored in the worker: start / goal (with ground heights), and for A* a raster of the ground half of walkability, every floor of it.
// The worker mirrors the rest: the navmesh of every body size a batch asked for (imported from the bytes the nav module exports) and the collision module's colliders (rebuilt into the same grid).
// With threads on it also holds the coarse layer's portal graph (pathCoarse.js): the main thread sends sampled block lattices, the worker links them and searches routes.
import { findPathSteps, defaultStep } from './astar.js';
import { runToEnd } from '../../core/base/util.js';
export { defaultStep };
import { CollisionGrid, gridBlocks, gridSegBlocks } from '../collision/grid.js';
import { navSearch } from '../nav/navPath.js';
import { floorOf } from '../../core/scene/floor.js';
import { PortalGraph, MISSING } from './pathCoarse.js';
import { buildTile, putTile } from '../nav/tileBuild.js';

/** Ground raster (height, water, slope): RES-meter cells, TILE x TILE cells per tile, keyed `${tx}:${tz}`; a cell's top floor is in flat arrays, the floors under it, few cells have any, in a sparse list */
export const RES = 1, TILE = 32;
export const tileOf = v => Math.floor(Math.round(v / RES) / TILE);

const TOP = { y: 0, ok: 0 };   // the answer for a cell's top floor: the search asks for every node, so it must not allocate

/**
 * The floor of a batch's ground a walker at height y comes to at (x, z), { y, ok } (nearest cell), the snapshot of what engine.ground.height(x, z, y) and the ground half of walkableAt
 * say on the main thread: no y is the top floor. Null outside the sent tiles, which counts as blocked: both sides see the same tiles.
 */
function floorAt({ tiles, heights, lower }, x, z, y, climb) {
  const ix = Math.round(x / RES), iz = Math.round(z / RES), tx = Math.floor(ix / TILE), tz = Math.floor(iz / TILE), k = tx + ':' + tz, ok = tiles[k];
  if (!ok) return null;
  const i = (iz - tz * TILE) * TILE + (ix - tx * TILE), top = heights[k][i], under = floorOf(top, lower[k]?.[i], y, climb);
  if (under) return under;
  TOP.y = top; TOP.ok = ok[i];
  return TOP;
}

/** Walkability from a batch: ground shape from the floor the walker is on, colliders tested exactly: the ground's own (terrain trees, sent with the batch) and the collision module's (mirrored grid) */
function snapshotWalkable(batch, q, grid, trees) {
  return (x, z, y) => !!floorAt(batch, x, z, y, q.climb)?.ok && !gridBlocks(trees, x, z, q.radius) && !(grid && gridBlocks(grid, x, z, q.radius, y, q.body, q.passes));
}

/** The exact half of walkability for a straight leg: the same colliders snapshotWalkable tests at a point, tested along the whole segment (astar.js lineClear) */
function snapshotLegClear(q, grid, trees) {
  return (ax, az, ay, bx, bz, by) => !gridSegBlocks(trees, ax, az, bx, bz, q.radius) && !(grid && gridSegBlocks(grid, ax, az, bx, bz, q.radius, ay, by, q.body, q.passes));
}

/** The worker's engine.ground.height(x, z, y); no ground there (the void of terrain({ shape }), or outside the sent tiles) leaves the walker at its height, as surfaceOr does */
function snapshotFloor(batch, q) {
  return (x, z, y) => { const f = floorAt(batch, x, z, y, q.climb); return !f || f.y === -Infinity ? y : f.y; };
}

/**
 * Answer every request of a batch: [{ status, path }...] in request order.
 * @param {{ reqs: any[], tiles: Record<string, Uint8Array>, heights: Record<string, Float32Array>, lower: Record<string, Record<number, { y: number, ok: number }[]>> }} batch
 * @param {{ meshes: Map<any, any>, grid: any }} ctx navmeshes (query, navMesh, links) by size and collider grid (live ones on the main thread, mirrored ones in the worker)
 */
const solveBatch = (batch, ctx) => runToEnd(solveBatchSteps(batch, ctx));

/** solveBatch as a generator that yields between the slices of its searches (astar.js findPathSteps), for the main thread's late fallback; the answer is the returned value */
export function* solveBatchSteps(batch, ctx) {
  let trees = null;
  const out = [];
  for (const q of batch.reqs) out.push(yield* solveOne(batch, ctx, q, () => trees ??= treesOf(batch)));
  return out;
}

/** The collision grid of the ground's own colliders (terrain trees) a batch carries */
function treesOf(batch) {
  const trees = new CollisionGrid();
  for (let i = 0; i < batch.trees.length; i += 3) trees.add({ x: batch.trees[i], z: batch.trees[i + 1], r: batch.trees[i + 2] }, false);
  return trees;
}

function* solveOne(batch, ctx, q, getTrees) {
  if (q.mode === 'nav') return navSearch(ctx.meshes.get(q.size), q.s, q.g, q.reach, q.body);
  if (q.mode !== 'grid') return { status: 'notReady', path: null };
  const floor = q.s.y === undefined ? undefined : snapshotFloor(batch, q);   // undefined: no height to follow, A* keeps its default
  const trees = getTrees();
  const path = yield* findPathSteps(snapshotWalkable(batch, q, ctx.grid, trees), q.s.x, q.s.z, q.g.x, q.g.z, { ...q, y: q.s.y, goalY: q.g.y, floor, legClear: snapshotLegClear(q, ctx.grid, trees) });
  return { status: q.navPending ? 'notReady' : path ? 'ok' : 'noPath', path };
}

/**
 * Lane handler: { type: 'mesh', size, version, data, links } (the navmesh of a body size as bytes, the links its connections index; a new version drops the sizes of the old mesh), { type: 'colliders', items }, { type: 'batch', reqs, tiles } → results.
 * Terrain navmesh: { type: 'mesh', size, version, params } (an empty tiled mesh), { type: 'navtile', size, tx, tz, data } (a tile in or, data null, out of the mirror), { type: 'tile', cfg, tx, tz, bmin, bmax, positions, indices } → { data } (cut one tile, tileBuild.js).
 * Coarse layer: { type: 'blocks', put, drop } (sampled lattices [{ bx, bz, stamp, clear, top, low }]: radius classes per point and floor, ground:change boxes), { type: 'route', s, g, c, links, climb, stamp } (s, g: { x, y?, z }, c: the body's radius class, links: the explicit connections the route may cross, climb: the step height) → { route } ({ pts, y } or null) or { need: [[bx, bz]...] } (sample these, ask again).
 * @param {() => Promise<any> | any} load gives the Recast module: the worker passes its static import (a worker bundle cannot split chunks);
 * the main-thread fallback imports it on demand so games without nav never download it
 */
export function pathHandler(load = () => import('@recast-navigation/core'), loadGen = () => import('@recast-navigation/generators')) {
  const ctx = { meshes: new Map(), grid: null }, coarse = new PortalGraph();
  let lib = null, gen = null, chain = Promise.resolve(), version = -1;
  const recast = async () => { if (!lib) { const m = await load(); await m.init(); lib = m; } };
  // Recast loads asynchronously; every message waits for the ones before it, so a batch always sees the mesh / colliders sent before it
  const then = fn => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };   // one failed message must not block the rest
  return msg => {
    if (msg.type === 'mesh') return void then(async () => {
      await recast();
      const drop = size => { const m = ctx.meshes.get(size); m?.query.destroy(); m?.navMesh.destroy(); ctx.meshes.delete(size); };
      if (msg.version !== version) { [...ctx.meshes.keys()].forEach(drop); version = msg.version; }
      drop(msg.size);
      let navMesh;
      if (msg.params) { navMesh = new lib.NavMesh(); navMesh.initTiled(lib.NavMeshParams.create(msg.params)); }   // terrain: empty, its tiles come one by one ('navtile')
      else navMesh = lib.importNavMesh(msg.data).navMesh;
      ctx.meshes.set(msg.size, { navMesh, query: new lib.NavMeshQuery(navMesh), links: msg.links });
    });
    if (msg.type === 'navtile') return void then(() => { const m = ctx.meshes.get(msg.size); if (m) putTile(lib, m.navMesh, msg.tx, msg.tz, msg.data); });
    if (msg.type === 'tile') return then(async () => { await recast(); gen ??= await loadGen(); return buildTile(lib, gen, msg); });
    if (msg.type === 'blocks') return void then(() => { for (const b of msg.drop) coarse.drop(b); coarse.put(msg.put); });
    if (msg.type === 'route') return then(() => {
      coarse.stamp = msg.stamp;
      const r = runToEnd(coarse.search(msg.s, msg.g, msg.c, msg.links, msg.climb));
      return r === MISSING ? { need: [...coarse.missing.values()] } : { route: r };
    });
    if (msg.type === 'colliders') return void then(() => { const g = new CollisionGrid(); for (const it of msg.items) g.add(it, it.box); ctx.grid = g; });
    return then(() => solveBatch(msg, ctx));
  };
}

