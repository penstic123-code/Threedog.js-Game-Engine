// Coarse layer of long paths (the portal graph of the 64 m blocks): which blocks a route crosses, and where it leaves each one.
// Two halves. Sampling a block's walkable lattice reads engine.ground and the live colliders (walkableAt), which only the main thread has: sampleBlock, about 0.03-0.4 ms.
// Linking it (one flood fill per portal) and the route search are plain data work: with engine.threads on they run in the path worker (pathJob.js 'route', a
// PortalGraph mirror fed the sampled lattices by BlockSampler here, linked as they arrive); with threads 0 they run here, sliced. Same code both ways, same blocks, so the same answer;
// only the step it lands on differs (pathfinding is async: no step is promised, design section 5).
// Main thread, threads 0: every piece of work is a generator that yields a slice (a lattice sample, one portal's flood fill, SLICE_POPS route-search pops), and the owner
// (pathAsync.js) spends a fixed number of slices per fixed step, so no step costs more than those few slices. A search that needs an unbuilt block parks (yields WAIT).
// Worker: the graph mirror has no way to sample, so a search that meets a missing block takes it as open ground (a stub: every edge one free run) and goes on, recording it,
// until ROUND_BLOCKS are missing or it reaches the goal; then it answers MISSING with them, the main thread samples them and asks again. The optimism is what keeps the
// round trips few: the search runs on past what it knows, so one round asks for the whole band a route will cross instead of one block's worth. Only a search that met
// no missing block answers, and that search read the same blocks in the same order as the one on the main thread, so the answer is the same.
// Block data: the walkable lattice (LATT m apart, 33 x 33 points, borders included), the portals (a run of walkable lattice points on one block edge, one portal per
// PORTAL_RUN m of it) and, per portal, the cost to every other portal of the block from a flood fill of the lattice. Two blocks that share an edge find the same
// portals on it (same samples), so a portal is one graph node whatever block built it.
// Body size: one sample serves every size. A lattice point holds how many radius classes (nav/bodyClass.js) stand there, and each class derives its own walkable grid, portals and
// links from it (lazily, kept apart), so a wide body is not routed through a gap only a narrow one fits (design section 16). A request rounds its radius up to a class.
// Floors: a lattice point whose spot has floors under its top one (floorsDown: a deck over a road, a storey over a hall) holds a segment per floor, each with its own classes,
// asked at its own height. A point with one floor is asked with no height: every box blocks at any height, so a roof laid over a solid building box stays
// shut (asked at the roof's height the box would not block, and nothing between two 2 m points would). A block with no such point keeps no segment
// data and runs the plain symmetric flood (the reverse of a flood is the flood itself). An edge between segments is the body's rule (floorOf: the top floor if it is within a step, else the floor layerUnder picks), so edges are
// directed (a deck's edge drops to the road, the road does not climb to the deck) and every cost toward a point (to the goal, to a link end) comes from a reverse flood.
// A portal is a run of segments along an edge that reach each other, so a deck and the road under it are two portals at one place (node id: the floor's order in its column, top 0).
// Limit: one lattice step climbs at most stepHeight (0.45 m by default, 2 m apart: a 12.7-degree slope) where the column has a floor under it; a steeper stair there picks the
// floor below, the way down. Such stairs are nav links' or characters.path's job; the fine A* has the same limit, per its smaller cell.
// It is a guide, not a promise: the fine legs ask with the walker's own body, floor and layers.
import { MinHeap } from './astar.js';
import { ladder } from '../nav/bodyClass.js';
import { floorsDown, floorOf, MAX_FLOORS } from '../../core/scene/floor.js';

export const BLOCK = 64;
const LATT = 2, N = BLOCK / LATT, W = N + 1, WW = W * W;
const PORTAL_RUN = 8;   // lattice points of an edge one portal covers (16 m)
/**
 * Work per main-thread slice, each about half a millisecond (section 14 of the design), counted, never clocked (rule R4: a fixed step's work may not depend on machine speed):
 * route-search pops, flood fills (a portal's links, done inside the search), and SAMPLE_CALLS ground calls of lattice sampling (walkableAt and ground.height, floorsDown's
 * included; a block may take several slices, or a slice several blocks). A call made for a column with floors under its top one counts FLOOR_CALL: there the ground answers a height
 * under a floor and the body is asked against the boxes it stands among, several times dearer than on open ground. Measured on the threads test page (a level mesh ground, far-route-floors'
 * dense town and its open field): counted alike, a 1400-call slice took 1.6-4 ms in the town against 0.3-0.4 ms in the open; with FLOOR_CALL 6, 0.2-0.4 ms in the town
 */
const FLOODS_PER_SLICE = 2, SLICE_POPS = 150, SAMPLE_CALLS = 1400, FLOOR_CALL = 6;
/** What a parked search yields: it needs a block that is still being built, so it has no slice of its own to spend */
export const WAIT = Symbol('wait');
/** What a worker search returns when it met blocks nobody has sampled yet (they are in graph.missing, in the order it met them) */
export const MISSING = 'missing';
/**
 * Missing blocks a worker search collects before it ends the round. Bigger is fewer round trips but a longer wait before the next search can learn from what was sampled
 * (a wall it did not know): 96 is ~30 steps of sampling. Measured in section 14 of the design.
 */
const ROUND_BLOCKS = 96;
/**
 * Blocks one search may touch, after which the goal counts as out of reach: the disc of 1.5x the straight distance (the way round an obstacle half as long again as the line), at least
 * MIN_BLOCKS (the way round a 3 km wall to its gap touches ~1200 blocks whatever the distance, spec 'long path 5 km crosses ridge'), at most MAX_KEPT (the memory budget below; a closed region ends a search earlier by itself when its open set runs dry). What the cap costs is bounded: the blocks are built a few slices a
 * step (or in the worker), so a hopeless search is a long wait for its own answer, never a long step for anyone's.
 */
const MIN_BLOCKS = 1500;
/** At most this many blocks in one search, whatever the distance: about what MIRROR_BYTES holds of open-ground blocks. A 20 x 20 km world (97k blocks) is therefore not searched whole */
const MAX_BLOCKS = 32768;
const blockCap = dist => Math.min(MAX_BLOCKS, Math.max(MIN_BLOCKS, Math.ceil(Math.PI * (1.5 * dist / BLOCK) ** 2)));
/**
 * Memory budgets, in bytes, kept by evicting the least recently read block: the main-thread sampler cache holds lattices only (~1.5 KB an open block, ~17.5 KB a two-floor one),
 * the worker mirror and the threads-0 graph hold them with views and flood memos (~3.5 KB / ~40 KB). A block with floors is about ten blocks of open ground, so a count would not do.
 */
const MAIN_BYTES = 50 * 2 ** 20, MIRROR_BYTES = 110 * 2 ** 20;
/**
 * The real blocks one search may read, by weight(): past it the goal counts as out of reach, as past blockCap. A block read is the newest, and what a worker round adds before the
 * next round reads it again is at most ROUND_BLOCKS lattices, so the mirror's budget less that many of the largest lattice (MAX_LAT) keeps what one search reads from being evicted
 * under it: a worker taking new blocks cannot push out the ones this route needs and ask for them again forever. Not half the budget: that held ~15k open blocks, under the ~30k
 * MAX_BLOCKS lets a search touch, and the 20 km volcano route needs more. Stubs do not count: a round that met one answers nothing, so the round that answers read only real blocks,
 * the same ones in the same order on both sides, and both stop at the same block.
 */
const SEARCH_BYTES = MIRROR_BYTES - ROUND_BLOCKS * (400 + 5 * WW + 2 * (WW + 1) + 7 * MAX_FLOORS * WW);
/**
 * A block's weight for SEARCH_BYTES: what the mirror counts for it once a search has read it through one radius class (latBytes, then the view blockData charges), from the
 * lattice's shape alone so both sides agree: ~3.7 KB open, ~40 KB with a floor under every point
 */
const weight = lat => latBytes(lat) + 2 * (WW + (lat.low ? lat.low.y.length : 0));
/**
 * What a block's lattice is sampled for: the colliders' version, the default radius (class 0: another one samples other classes), the body height (which floors a spot has),
 * the step height (which floor a walker comes to) and the ground provider (engine.ground.revision(): a level switched behind the same colliders is other ground)
 */
const sampleStamp = e => { const m = e.control.movement; return e.colliders.version + '/' + m.radius + '/' + m.height + '/' + m.stepHeight + '/' + e.ground.revision(); };
/** Node ids of a search's link ends sit above every portal id (id() stays below 17 * 2 ** 42) */
const LINK_BASE = 2 ** 50;
const OFF = 1 << 20, M = 1 << 21, LAYER = 2 ** 42;
/** A portal node: its lattice point (below 2 ** 42) and the floor's order in that point's column, f (top 0, at most MAX_FLOORS under it) */
const id = (ix, iz, f = 0) => (ix + OFF) * M + (iz + OFF) + f * LAYER;
const ixOf = n => Math.floor((n % LAYER) / M) - OFF, izOf = n => n % LAYER % M - OFF;
const DIRS = [[1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1], [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2]];
export const blockOf = v => Math.floor(v / BLOCK);
const blockKey = (bx, bz) => (bx + 32768) * 65536 + (bz + 32768);   // a number: this key is made for every neighbour of every node a search looks at
// Ordinary walkers retain numeric keys. Pass sets are sorted by passesOf at the request boundary.
// Variants share one byte budget and the same spatial invalidation as the base lattice.
const layerKey = (key, passes) => passes?.length ? key + ':' + JSON.stringify(passes) : key;
// Only inspect resident and pending entries. A large ground edit must not allocate its entire area.
function* changedKeys({ x0, z0, x1, z1 }, maps, sampling) {
  const left = blockOf(x0 - LATT), right = blockOf(x1 + LATT), low = blockOf(z0 - LATT), high = blockOf(z1 + LATT);
  const touches = (bx, bz) => bx >= left && bx <= right && bz >= low && bz <= high;
  for (const map of maps) for (const [key, value] of map) {
    if (Array.isArray(value) ? touches(value[0], value[1]) : touches(value.bx, value.bz)) yield key;
  }
  if (sampling && touches(sampling.bx, sampling.bz)) yield sampling.k;
}
/**
 * A block map kept under a byte budget: the least recently read goes first (a Map keeps insertion order, and set() after delete() moves a key to the end, so read() refreshes).
 * Each value carries its bytes; charge() adds what a block grows by later (a radius class's view, made the first time a search reads it through that class).
 */
class Kept {
  constructor(budget) { this.map = new Map(); this.bytes = 0; this.budget = budget; }
  get size() { return this.map.size; }
  peek(k) { return this.map.get(k); }
  read(k) { const v = this.map.get(k); if (v) { this.map.delete(k); this.map.set(k, v); } return v; }
  set(k, v) { this.delete(k); this.map.set(k, v); this.bytes += v.bytes; this.trim(k); }
  delete(k) { const v = this.map.get(k); if (v) { this.bytes -= v.bytes; this.map.delete(k); } }
  clear() { this.map.clear(); this.bytes = 0; }
  /** v (stored under k) grew by n bytes */
  charge(k, v, n) { v.bytes += n; if (this.map.get(k) === v) { this.bytes += n; this.trim(k); } }
  values() { return this.map.values(); }
  /** Evict the oldest until under budget, sparing the block just stored or grown */
  trim(spare) { for (const [k, v] of this.map) { if (this.bytes <= this.budget) break; if (k !== spare) { this.map.delete(k); this.bytes -= v.bytes; } } }
}
/** Bytes of a lattice's arrays, plus a fixed part for the objects around them */
const latBytes = lat => 400 + lat.clear.byteLength + (lat.top?.byteLength ?? 0) + (lat.low ? lat.low.at.byteLength + lat.low.y.byteLength + lat.low.clear.byteLength + lat.low.column.byteLength : 0);

// The eight lattice neighbours as index offsets with their cost, and for a diagonal the two straight cells beside it (both must be free: no squeezing past a corner)
const NB = DIRS.map(([di, dj, w]) => ({ di, dj, off: dj * W + di, w: w * LATT, sa: di && dj ? di : 0, sb: di && dj ? dj * W : 0 }));
/**
 * Cost (meters) from lattice cell `from` to every cell of an ok-grid; Infinity where unreachable. A diagonal needs both cells beside it free.
 * With `stop` (cells whose cost is wanted, the block's portals) it ends once all of them are settled: the rest of the block does not change their cost.
 * Written flat (no destructuring in the loop): a block links one flood per portal, ~20 in a wooded block, and this is most of a block's cost.
 */
function flood(ok, from, heap = new MinHeap(), stop = null) {
  // dup-ok: two floods written flat on purpose (a block links one per portal, this loop is most of a block's cost); a shared driver with callbacks would slow both
  const dist = new Float64Array(W * W).fill(Infinity);
  let left = stop ? stop.length : -1;
  dist[from] = 0; heap.size = 0; heap.push(from, 0, 0);
  while (heap.size) {
    const c = heap.pop(), d = heap._g;
    if (d > dist[c]) continue;
    if (left > 0 && stop.includes(c) && --left === 0) break;
    const i = c % W, j = (c - i) / W;
    for (let k = 0; k < 8; k++) {
      const nb = NB[k], ni = i + nb.di, nj = j + nb.dj;
      if (ni < 0 || nj < 0 || ni >= W || nj >= W) continue;
      const n = c + nb.off, nd = d + nb.w;
      if (!ok[n] || nd >= dist[n] || (nb.sa && !(ok[c + nb.sa] && ok[c + nb.sb]))) continue;
      dist[n] = nd; heap.push(n, nd, nd);
    }
  }
  return dist;
}

/**
 * Cost from segment `from` to every segment of a block with floors (forward), or from every segment to `from` (rev): v.go is the one edge rule, and a reverse step from m in
 * direction k is every segment of the column behind for which go(s', k) === m, so the two directions are exact inverses. Same shape as flood(), which a block without floors uses.
 */
function floodLayers(v, from, heap, stop, rev) {
  const ok = v.ok, dist = new Float64Array(ok.length).fill(Infinity);
  let left = stop ? stop.length : -1;
  dist[from] = 0; heap.size = 0; heap.push(from, 0, 0);
  while (heap.size) {
    const s = heap.pop(), d = heap._g;
    if (d > dist[s]) continue;
    if (left > 0 && stop.includes(s) && --left === 0) break;
    const cs = v.colOf(s), i = cs % W, j = (cs - i) / W;
    for (let k = 0; k < 8; k++) {
      const nb = NB[k], nd = d + nb.w;
      if (!rev) { const m = v.go(s, k); if (m >= 0 && nd < dist[m]) { dist[m] = nd; heap.push(m, nd, nd); } continue; }
      const pi = i - nb.di, pj = j - nb.dj;
      if (pi < 0 || pj < 0 || pi >= W || pj >= W) continue;
      const cp = cs - nb.off;
      for (let q = -1, n = v.lows[cp]?.length ?? 0; q < n; q++) {
        const p = q < 0 ? cp : v.lows[cp][q].s;
        if (ok[p] && nd < dist[p] && v.go(p, k) === s) { dist[p] = nd; heap.push(p, nd, nd); }
      }
    }
  }
  return dist;
}
/** The flood a block's view asks for: the plain one without floors (symmetric, so the reverse is the same), floodLayers with them */
const fill = (v, from, heap, stop = null, rev = false) => v.go ? floodLayers(v, from, heap, stop, rev) : flood(v.ok, from, heap, stop);

/**
 * A block's lattice, sampled on the main thread (engine.ground and the live colliders through walkableAt): the one part of a block a worker cannot do.
 * Each segment holds the number of radius classes that stand there (0: not even the default body). A bigger body standing means every smaller one does, so the count is found
 * by asking the default radius, then the top class (open ground: two asks), then halving the range between.
 * A generator over the points: run.calls counts the ground calls (a column with floors at FLOOR_CALL each) and it yields once SAMPLE_CALLS are spent; the lattice is the returned value, { clear, top, low } (top and low null when no point has a floor under its top one; see Lattice in the design, section 3.1).
 */
function* sampleBlock(e, bx, bz, run, passes) {
  const ox = bx * BLOCK, oz = bz * BLOCK, L = ladder(e), K = L.length, col = e.colliders, G = e.ground, body = e.control.movement.height;
  const clear = new Uint8Array(WW), top = new Float32Array(WW), at = new Uint16Array(WW + 1), ys = [], cl = [], cols = [];
  const height = (x, z, y) => { run.calls++; return G.height(x, z, y); };
  const walk = (x, z, r, y) => { run.calls++; return col.walkableAt(x, z, r, y, passes); };
  // y undefined: the top floor with every box blocking at any height (a point with one floor)
  const classes = (x, z, y) => {
    if (!walk(x, z, L[0], y)) return 0;
    let lo = 1, hi = K;   // lo classes stand for sure, hi at most
    if (K > 1 && walk(x, z, L[K - 1], y)) lo = K;
    else hi = K - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (walk(x, z, L[mid - 1], y)) lo = mid; else hi = mid - 1; }
    return lo;
  };
  for (let j = 0; j < W; j++) for (let i = 0; i < W; i++) {
    const c0 = run.calls, x = ox + i * LATT, z = oz + j * LATT, c = j * W + i, t = top[c] = height(x, z), under = floorsDown(height, x, z, t, body);
    if (!under.length) clear[c] = classes(x, z);
    else {
      clear[c] = classes(x, z, t);
      for (const b of under) { ys.push(b); cl.push(classes(x, z, b)); cols.push(c); }
      run.calls += (run.calls - c0) * (FLOOR_CALL - 1);
    }
    at[c + 1] = ys.length;
    if (run.calls >= SAMPLE_CALLS) yield;
  }
  if (!ys.length) return { clear, top: null, low: null };
  return { clear, top, low: { at, y: Float32Array.from(ys), clear: Uint8Array.from(cl), column: Uint16Array.from(cols) } };
}

/**
 * One slice of sampling, for a holder { e, run, sampling } (the threads-0 graph, the sampler): next() hands the next queued block { k, bx, bz, stamp }, or null when none, or one with
 * skip set (already sampled meanwhile, free); kept(q, lattice) takes a finished one. A block may span slices (o.sampling carries it over), a slice may finish several. False when nothing was sampled
 */
function sampleSlice(o, next, kept) {
  const run = o.run;
  let did = false;
  for (run.calls = 0; run.calls < SAMPLE_CALLS;) {
    if (!o.sampling) {
      const q = next();
      if (!q) break;
      if (q.skip) continue;
      o.sampling = { ...q, gen: sampleBlock(o.e, q.bx, q.bz, run, q.passes) };
    }
    did = true;
    const s = o.sampling.gen.next();
    if (!s.done) break;
    const q = o.sampling;
    o.sampling = null;
    kept(q, s.value);
  }
  return did;
}

/** The lattice cells of a block's portals: the four edges without their corners (a corner belongs to four blocks), a run of free points split into portals of at most PORTAL_RUN points */
function portalCells(ok) {
  const cells = [];
  const edge = at => {
    for (let i = 1, start = -1; i <= N; i++) {
      const free = i < N && ok[at(i)];
      if (free && start < 0) start = i;
      if (!free && start >= 0) {
        for (let a = start; a < i; a += PORTAL_RUN) cells.push(at(a + (Math.min(i, a + PORTAL_RUN) - a >> 1)));
        start = -1;
      }
    }
  };
  edge(i => i); edge(i => N * W + i); edge(i => i * W); edge(i => i * W + N);
  return cells;
}
/** The same for a block with floors: a run is segments of neighbouring edge points that step to each other both ways (a deck and the road under it are two runs), in the order they start */
function portalSegs(v) {
  const cells = [], { ok, lows, go } = v;
  // kf / kb: the steps along the edge, forward and back (NB order: +x, -x, +z, -z)
  const edge = (at, kf, kb) => {
    const runs = [];
    let open = [];
    for (let i = 1; i < N; i++) {
      const c = at(i), next = [];
      for (let q = -1, n = lows[c]?.length ?? 0; q < n; q++) {
        const s = q < 0 ? c : lows[c][q].s;
        if (!ok[s]) continue;
        let r = open.find(o => go(o.at(-1), kf) === s && go(s, kb) === o.at(-1));
        if (r) r.push(s); else runs.push(r = [s]);
        next.push(r);
      }
      open = next;
    }
    for (const r of runs) for (let a = 0; a < r.length; a += PORTAL_RUN) cells.push(r[a + (Math.min(r.length, a + PORTAL_RUN) - a >> 1)]);
  };
  edge(i => i, 0, 1); edge(i => N * W + i, 0, 1); edge(i => i * W, 2, 3); edge(i => i * W + N, 2, 3);
  return cells;
}
/** A portal node from its block and lattice cell (a block without floors: the cell is the point) */
const nodeOf = (bx, bz, c, f = 0) => id(bx * N + c % W, bz * N + (c - c % W) / W, f);
/** The portal cells of a block not sampled yet, taken as open ground (worker stubs) */
const FREE_CELLS = portalCells(new Uint8Array(WW).fill(1));
/** Lattice cost between two nodes over open ground (what a flood of a free lattice gives) */
const openCost = (a, b) => { const dx = Math.abs(ixOf(a) - ixOf(b)), dz = Math.abs(izOf(a) - izOf(b)); return (Math.max(dx, dz) + (Math.SQRT2 - 1) * Math.min(dx, dz)) * LATT; };

/** Per column of a lattice with floors, its floors under the top one as [{ y, s }] (s: the segment), what floorOf picks from; undefined for a column with one floor */
function lowsOf(lat) {
  const { at, y } = lat.low, lows = [];
  for (let c = 0; c < WW; c++) if (at[c + 1] > at[c]) { const l = lows[c] = []; for (let q = at[c]; q < at[c + 1]; q++) l.push({ y: y[q], s: WW + q }); }
  return lows;
}
/**
 * A sampled block: its lattice and, per radius class, a view made the first time a search of that class meets the block (cls(c)).
 * A wide body's walkable runs on an edge are shorter and its ways through the block differ (a narrow pass in the middle), so each class has its own portals and links,
 * all from the one sample. owner: the graph holding it, which knows the step height (climb) of the current search and is charged the view's bytes.
 */
function blockData(lat, bx, bz, stamp, heap, owner, k) {
  const views = [], lows = lat.low ? lowsOf(lat) : null;
  const b = { bx, bz, stamp, lat, ox: bx * BLOCK, oz: bz * BLOCK, bytes: latBytes(lat), weight: weight(lat),
    cls: c => {
      if (views[c]) return views[c];
      const v = views[c] = classView(lat, lows, bx, bz, heap, owner.climb, c);
      owner.blocks.charge(k, b, 2 * v.ok.length);   // the view's grid, portals and memo: about as much again as the lattice
      return v;
    } };
  return b;
}
/**
 * One radius class of a block: its walkable grid, portals, and each portal's cost to the others, found by a flood fill from that portal the first time a search expands it (links.get(n)).
 * Lazy because a search goes through a block by a few of its ~17 portals, and a flood is ~0.5 ms: linking every portal up front was most of a long route's cost.
 * The answer is the same either way (same flood, same order). links.floods counts the fills, so the search can charge them to its slice.
 * With floors: segOf / colOf / yOf read a segment, reach(y, c) is the segment of column c a walker at height y comes to (floorOf), go(s, k) the one edge rule.
 */
function classView(lat, lows, bx, bz, heap, climb, cl) {
  const low = lat.low, n = low ? low.y.length : 0, ok = new Uint8Array(WW + n);
  for (let s = 0; s < WW; s++) ok[s] = lat.clear[s] > cl ? 1 : 0;
  for (let q = 0; q < n; q++) ok[WW + q] = low.clear[q] > cl ? 1 : 0;
  const v = { ok, lows, go: null, colOf: s => s < WW ? s : low.column[s - WW], yOf: s => s < WW ? lat.top[s] : low.y[s - WW] };
  if (low) {
    const top = lat.top;
    v.reach = (y, c) => { const l = floorOf(top[c], lows[c], y, climb); return l ? l.s : c; };
    // the segment a walker on s comes to one lattice step in direction k; -1 off the block, where it cannot stand, or past a corner (both cells beside a diagonal must stand)
    v.go = (s, k) => {
      const cs = v.colOf(s), i = cs % W, j = (cs - i) / W, nb = NB[k], ni = i + nb.di, nj = j + nb.dj;
      if (ni < 0 || nj < 0 || ni >= W || nj >= W) return -1;
      const y = v.yOf(s), m = v.reach(y, cs + nb.off);
      if (!ok[m] || (nb.sa && !(ok[v.reach(y, cs + nb.sa)] && ok[v.reach(y, cs + nb.sb)]))) return -1;
      return m;
    };
  }
  // a portal's point: the floor's order f in its column, and its height when the column has floors (one floor: no height, the top one, which is what every reader takes for none)
  const portals = (low ? portalSegs(v) : portalCells(ok)).map(s => {
    const c = v.colOf(s), f = s < WW ? 0 : s - WW - low.at[c] + 1;
    return lows?.[c] ? { c: s, n: nodeOf(bx, bz, c, f), y: v.yOf(s) } : { c: s, n: nodeOf(bx, bz, c) };
  });
  const cells = portals.map(p => p.c), byNode = new Map(portals.map(p => [p.n, p])), memo = new Map();
  v.portals = portals;
  v.links = {
    floods: 0,
    get(nd) {
      let to = memo.get(nd);
      if (to) return to;
      const p = byNode.get(nd);
      if (!p) return undefined;
      const d = fill(v, p.c, heap, cells);
      to = [];
      for (const q of portals) if (q !== p && d[q.c] < Infinity) to.push({ to: q.n, cost: d[q.c], y: q.y });
      memo.set(nd, to); v.links.floods++;
      return to;
    },
  };
  return v;
}

/**
 * The portal graph and its route search. Two kinds, one search: new PortalGraph(engine) samples its own blocks on the main thread, a slice of ground calls at a time (threads 0);
 * new PortalGraph() is the worker's mirror, fed lattices by put() and stamped per search.
 * @internal
 */
export class PortalGraph {
  constructor(e = null) {
    this.e = e; this.blocks = new Kept(MIRROR_BYTES); this.building = new Map(); this.built = 0; this.owner = null; this.heap = new MinHeap(); this.stamp = null; this.missing = new Map(); this.stubs = new Map(); this.cls = 0;
    this.climb = 0;   // the step height of the search under way: the views it makes link segments by it (it is in the stamp too, so a block is never read under another one)
    this.sampling = null;   // main: the block being sampled now { k, bx, bz, stamp, gen }, a generator spread over slices
    this.run = { calls: 0 };
  }
  clear() { this.blocks.clear(); this.building.clear(); this.sampling = null; }
  /** ground:change { x0, z0, x1, z1 }: forget the blocks the box touches; one queued or being sampled is dropped too, it read the old ground (a search still waiting asks for it again) */
  drop(box) { for (const k of changedKeys(box, [this.blocks.map, this.building], this.sampling)) { this.blocks.delete(k); this.building.delete(k); if (this.sampling?.k === k) this.sampling = null; } }
  /** Mirror: sampled lattices from the main thread, [{ bx, bz, stamp, clear, top, low }] */
  put(items) { for (const { bx, bz, stamp, clear, top, low, passes } of items) { const k = layerKey(blockKey(bx, bz), passes); this.blocks.set(k, blockData({ clear, top, low }, bx, bz, stamp, this.heap, this, k)); } }
  /**
   * The built block, or null while it is not. Main: the first ask queues its build, a block built before the colliders or the ground last changed is built again.
   * Mirror: a block missing or sampled for another stamp is noted in this.missing (the main thread samples those) and answered by a stub (open ground).
   * Both compare with this.stamp, which the search sets (restamp()); a search makes the block it reads first the newest in Kept (weigh), not every read: this is called twice a pop.
   */
  block(bx, bz, passes) {
    const k = layerKey(blockKey(bx, bz), passes);
    if (!this.e) {
      const b = this.real(k);
      if (!b) { this.missing.set(k, [bx, bz]); return this.stub(k, bx, bz, passes); }
      return b;
    }
    const col = this.e.colliders;
    if (col !== this.owner) { this.clear(); this.owner = col; }   // another collision module counts from zero: an equal version says nothing
    const stamp = this.stamp, b = this.blocks.peek(k);
    if (b && b.stamp === stamp) return b;
    if (!this.building.has(k) && !(this.sampling?.k === k && this.sampling.stamp === stamp)) this.building.set(k, [bx, bz, stamp, passes]);
    return null;
  }
  /** Mirror: the sampled block for this search's stamp, or undefined */
  real(k) { const b = this.blocks.peek(k); return b && b.stamp === this.stamp ? b : undefined; }
  /**
   * Main: this.stamp is what the blocks are sampled for now, taken once a slice. Nothing else runs inside a slice, so the stamp cannot change in one; building the string for each of the
   * two block reads of every pop (a float radius printed, the ground revision) was ~40% of a search slice. The worker's mirror is stamped per search instead ('route' message)
   */
  restamp() { if (this.e) this.stamp = sampleStamp(this.e); }
  /**
   * Mirror: a not-yet-sampled block taken as open ground. Its links join any node on its edges to every portal on its edges at open-ground cost: on an edge shared with
   * a sampled block those are that block's portals (so the two meet, at whatever floor), elsewhere the portals a free edge would have. One per block per search.
   */
  stub(k, bx, bz, passes) {
    let s = this.stubs.get(k);
    if (s) return s;
    const ends = [];
    for (const [nx, nz, on] of [[bx - 1, bz, n => ixOf(n) === bx * N], [bx + 1, bz, n => ixOf(n) === (bx + 1) * N], [bx, bz - 1, n => izOf(n) === bz * N], [bx, bz + 1, n => izOf(n) === (bz + 1) * N]]) {
      const nb = this.real(layerKey(blockKey(nx, nz), passes));
      if (nb) { for (const p of nb.cls(this.cls).portals) if (on(p.n)) ends.push(p); }
      else for (const c of FREE_CELLS) { const n = nodeOf(bx, bz, c); if (on(n)) ends.push({ n }); }
    }
    const view = { links: { floods: 0, get: n => ends.filter(t => t.n !== n).map(t => ({ to: t.n, cost: openCost(n, t.n), y: t.y })) } };
    s = { stub: true, cls: () => view };
    this.stubs.set(k, s);
    return s;
  }
  /**
   * One slice: SAMPLE_CALLS ground calls of sampling, the oldest queued block first (its links come later, as the search expands its portals); false when none is queued.
   * A block whose stamp went stale while it was sampled (the colliders or the ground changed between its slices) is not kept: block() queues it again.
   */
  pump() {
    return sampleSlice(this, () => {
      const it = this.building.entries().next().value;
      if (!it) return null;
      const [k, [bx, bz, stamp, passes]] = it;
      this.building.delete(k);
      return { k, bx, bz, stamp, passes };
    }, ({ k, bx, bz, stamp }, lat) => {
      if (stamp !== sampleStamp(this.e)) return;
      this.built++;
      this.blocks.set(k, blockData(lat, bx, bz, stamp, this.heap, this, k));
    });
  }
  /**
   * The nearest standing lattice segment of a block's class view v to a point, its index, and the cost from it to every segment (rev: from every segment to it); null when none is
   * within two cells. With floors, y picks the floor in the nearest column (none: the top one) and that floor's height picks it in the columns around; y in the answer is the
   * segment's height where its column has floors.
   */
  cellFrom(b, v, x, y, z, rev = false) {
    const ci = Math.round((x - b.ox) / LATT), cj = Math.round((z - b.oz) / LATT);
    const ref = v.go ? v.yOf(v.reach(y, Math.min(N, Math.max(0, cj)) * W + Math.min(N, Math.max(0, ci)))) : undefined;
    for (let r = 0; r <= 2; r++) for (let dj = -r; dj <= r; dj++) for (let di = -r; di <= r; di++) {
      if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;
      const i = ci + di, j = cj + dj;
      if (i < 0 || j < 0 || i >= W || j >= W) continue;
      const s = v.go ? v.reach(ref, j * W + i) : j * W + i;
      if (!v.ok[s]) continue;
      return { cell: s, dist: fill(v, s, this.heap, null, rev), extra: Math.hypot(b.ox + i * LATT - x, b.oz + j * LATT - z), y: v.lows?.[j * W + i] ? v.yOf(s) : undefined };
    }
    return null;
  }
  /** The blocks a portal node lies between */
  around(n) {
    const ix = ixOf(n), iz = izOf(n), bx = Math.floor(ix / N), bz = Math.floor(iz / N);
    return ix % N === 0 ? [[bx - 1, bz], [bx, bz]] : [[bx, bz - 1], [bx, bz]];
  }
  /** The block. Main: parks the search (yield WAIT) until its build has finished. Mirror: a stub at once when nobody sampled it */
  *need(bx, bz, passes) {
    let b;
    while (!(b = this.block(bx, bz, passes))) { yield WAIT; this.restamp(); }
    return b;
  }
  /**
   * The portals a walker goes through from s to g ({ x, y?, z }: y picks the floor, none the top one), in order: { pts: [{ x, z, y?, g }...], y? } (y: the goal's floor, where its
   * column has floors), or null when no route. A generator: yields a slice every SLICE_POPS pops and, on the main thread, WAIT while a block it needs is still being built (then it
   * costs nothing, the build is the work); the answer is the returned value. Null also when it has seen every block it can reach (a closed region), touched blockCap(distance)
   * blocks or read SEARCH_BYTES of real ones. Mirror: MISSING when it met blocks it does not have (this.missing): it crosses them as open ground to collect up to ROUND_BLOCKS,
   * and never answers from a search that met one, so an answer is always the one the main thread's search gives.
   * c: the body's radius class (bodyClass): every block is read through that class's view. climb: engine.control.movement.stepHeight, which floor a lattice step comes to.
   * links: explicit connections [{ from: { x, y?, z }, to, oneWay }] (the nav links: a bridge, a stair, a ladder), each end a graph node joined to the portals of the block it stands
   * in (on the floor its y picks) and the two ends to each other, so a route crosses what no lattice walk joins. The answer lists link ends as points like portals; two ends in a row are a crossing.
   * pts[i].y is there for a portal whose column has floors and a link end with a y: none is the top floor, what ground.height(x, z) means.
   */
  *search(s, g, c = 0, links = [], climb = 0, passes = undefined) {
    this.missing.clear(); this.stubs.clear(); this.cls = c; this.climb = climb; this.restamp();
    const { x: sx, z: sz } = s, { x: gx, z: gz } = g;
    const S = yield* this.need(blockOf(sx), blockOf(sz), passes), G = yield* this.need(blockOf(gx), blockOf(gz), passes);
    if (S.stub || G.stub) return MISSING;
    const miss = () => this.missing.size ? MISSING : null, cap = blockCap(Math.hypot(gx - sx, gz - sz));
    const Sv = S.cls(c), Gv = G.cls(c), from = this.cellFrom(S, Sv, sx, s.y, sz), to = this.cellFrom(G, Gv, gx, g.y, gz, true);
    if (!from || !to) return null;
    const goalCost = new Map(), best = new Map(), came = new Map(), touched = new Set(), weighed = new Set(), open = new MinHeap(), ys = new Map();
    let spent = 0;
    // a real block read for the first time adds its weight, and is made the newest in Kept: what this search has read is evicted after everything it has not; past SEARCH_BYTES the search ends as past blockCap
    const weigh = (b, k) => { if (b.stub || weighed.has(k)) return false; weighed.add(k); this.blocks.read(layerKey(k, passes)); return (spent += b.weight) > SEARCH_BYTES; };
    if (weigh(S, blockKey(blockOf(sx), blockOf(sz))) || weigh(G, blockKey(blockOf(gx), blockOf(gz)))) return miss();
    // link ends: node -> { x, y?, z, bx, bz }; per block the ends in it; extra: node -> edges added to the portal graph (end <-> portals of its block, end <-> end across a link)
    const ends = new Map(), endsIn = new Map(), extra = new Map(), joined = new Set();
    const edge = (a, b, cost, y) => { let l = extra.get(a); if (!l) extra.set(a, l = []); l.push({ to: b, cost, y }); };
    links.forEach((l, i) => {
      const a = { n: LINK_BASE + 2 * i, ...l.from }, b = { n: a.n + 1, ...l.to };
      for (const p of [a, b]) {
        p.bx = blockOf(p.x); p.bz = blockOf(p.z); ends.set(p.n, p);
        const k = blockKey(p.bx, p.bz); (endsIn.get(k) ?? endsIn.set(k, []).get(k)).push(p);
      }
      const cost = Math.hypot(b.x - a.x, b.z - a.z); edge(a.n, b.n, cost, b.y); if (!l.oneWay) edge(b.n, a.n, cost, a.y);
    });
    /** Join the ends standing in block b to its portals (once per search): the flood from the end's cell gives the cost to each portal, the reverse one the cost from each */
    const join = (b, bx, bz) => {
      const k = blockKey(bx, bz);
      if (b.stub || joined.has(k)) return;
      joined.add(k);
      const v = b.cls(c);
      for (const p of endsIn.get(k) ?? []) {
        const r = p.r = this.cellFrom(b, v, p.x, p.y, p.z);
        if (!r) continue;
        const rr = v.go ? this.cellFrom(b, v, p.x, p.y, p.z, true) : r;
        for (const q of v.portals) {
          if (r.dist[q.c] < Infinity) edge(p.n, q.n, r.dist[q.c] + r.extra, q.y);
          if (rr.dist[q.c] < Infinity) edge(q.n, p.n, rr.dist[q.c] + rr.extra, p.y);
        }
      }
    };
    join(S, blockOf(sx), blockOf(sz)); join(G, blockOf(gx), blockOf(gz));
    for (const p of Gv.portals) if (to.dist[p.c] < Infinity) goalCost.set(p.n, to.dist[p.c] + to.extra);
    for (const p of endsIn.get(blockKey(blockOf(gx), blockOf(gz))) ?? []) if (p.r && to.dist[p.r.cell] < Infinity) goalCost.set(p.n, to.dist[p.r.cell] + p.r.extra + to.extra);
    if (!goalCost.size) return null;   // the goal's own block never opens to the rest (a walled pocket): no search over thousands of blocks to learn it
    const px = n => ends.has(n) ? ends.get(n).x : ixOf(n) * LATT, pz = n => ends.has(n) ? ends.get(n).z : izOf(n) * LATT;
    const h = n => Math.hypot(px(n) - gx, pz(n) - gz);
    const seed = (n, c0, y) => { best.set(n, c0); came.set(n, -2); if (y !== undefined) ys.set(n, y); open.push(n, c0 + h(n), c0); };
    for (const p of Sv.portals) if (from.dist[p.c] < Infinity) seed(p.n, from.dist[p.c] + from.extra, p.y);
    for (const p of endsIn.get(blockKey(blockOf(sx), blockOf(sz))) ?? []) if (p.r && from.dist[p.r.cell] < Infinity) seed(p.n, from.dist[p.r.cell] + p.r.extra + from.extra, p.y);
    if (!open.size) return null;
    // a slice is SLICE_POPS pops, a flood fill (a block's links, done the first time a portal is expanded) counting as SLICE_POPS / FLOODS_PER_SLICE of them
    for (let work = 0; open.size; work++) {
      if (work >= SLICE_POPS) { work = 0; yield; this.restamp(); }
      const n = open.pop(), gc = open._g;
      if (gc > best.get(n)) continue;
      if (n === -1) {
        if (this.missing.size) return MISSING;
        const out = [];
        // g: lattice cost from the start to here, so a caller can tell the way the route really takes (round a wall inside a block) from the straight line between portals
        for (let k = came.get(-1); k !== -2; k = came.get(k)) { const y = ends.has(k) ? ends.get(k).y : ys.get(k); out.push(y === undefined ? { x: px(k), z: pz(k), g: best.get(k) } : { x: px(k), z: pz(k), y, g: best.get(k) }); }
        return { pts: out.reverse(), y: to.y };
      }
      const relax = (m, cost, f, y) => { if (cost < (best.get(m) ?? Infinity)) { best.set(m, cost); came.set(m, n); if (y !== undefined) ys.set(m, y); open.push(m, cost + f, cost); } };
      if (goalCost.has(n)) relax(-1, gc + goalCost.get(n), 0);
      // a link end is expanded through its own block (its portal edges exist once the block is joined); a portal through the two blocks it lies between
      for (const [bx, bz] of ends.has(n) ? [[ends.get(n).bx, ends.get(n).bz]] : this.around(n)) {
        const k = blockKey(bx, bz);
        touched.add(k);
        if (touched.size > cap) return miss();
        const b = yield* this.need(bx, bz, passes), L = b.cls(c).links, f = L.floods;
        if (b.stub && this.missing.size >= ROUND_BLOCKS) return MISSING;
        if (weigh(b, k)) return miss();
        join(b, bx, bz);
        if (!ends.has(n)) for (const l of L.get(n) ?? []) relax(l.to, gc + l.cost, h(l.to), l.y);
        if (L.floods !== f) work += SLICE_POPS / FLOODS_PER_SLICE;
      }
      for (const x of extra.get(n) ?? []) relax(x.to, gc + x.cost, h(x.to), x.y);
    }
    return miss();
  }
}

/**
 * Main thread, threads on: the sampled lattices the worker's graph mirror is fed. ready() says whether a block is sampled for the current stamp (and queues it if not),
 * pump() spends a slice of ground calls on the oldest queued ones, take() hands over what the workers have not got yet. A colliders or ground change restamps every block
 * (sampled again when next needed), a ground:change forgets the blocks its box touches; the worker drops them on the same message, and a block it lacks for any other reason it asks for again.
 * @internal
 */
export class BlockSampler {
  constructor(e) { this.e = e; this.cache = new Kept(MAIN_BYTES); this.want = new Map(); this.out = new Map(); this.owner = null; this.turn = 0; this.built = 0; this.sampling = null; this.run = { calls: 0 }; }
  /** What the current blocks are sampled for: the collision module (another one counts its version from zero) and sampleStamp */
  stamp() {
    const col = this.e.colliders;
    if (col !== this.owner) { this.owner = col; this.turn++; this.cache.clear(); }
    return this.turn + '.' + sampleStamp(this.e);
  }
  /** Is the block sampled for the current stamp (a sampled one is now the newest); if not, it is queued */
  ready(bx, bz, passes) {
    const k = layerKey(blockKey(bx, bz), passes), b = this.cache.peek(k);
    if (b && b.stamp === this.stamp()) { this.cache.read(k); return true; }
    if (!this.want.has(k)) this.want.set(k, [bx, bz, passes]);
    return false;
  }
  /** A worker said it lacks these: queue the unsampled ones, send the sampled ones again */
  lack(list, passes) {
    for (const [bx, bz] of list) if (this.ready(bx, bz, passes)) {
      const k = layerKey(blockKey(bx, bz), passes);
      this.out.set(k, this.cache.peek(k));
    }
  }
  /** One slice: SAMPLE_CALLS ground calls on the oldest queued blocks (one already sampled meanwhile is skipped for free, one gone stale while sampled is not kept); false when none was sampled */
  pump() {
    return sampleSlice(this, () => {
      const it = this.want.entries().next().value;
      if (!it) return null;
      const [k, [bx, bz, passes]] = it, stamp = this.stamp();
      this.want.delete(k);
      return { k, bx, bz, stamp, passes, skip: this.cache.peek(k)?.stamp === stamp };
    }, ({ k, bx, bz, stamp, passes }, lat) => {
      if (stamp !== this.stamp()) { this.want.set(k, [bx, bz, passes]); return; }
      const b = { bx, bz, stamp, passes, ...lat, bytes: latBytes(lat) };
      this.cache.set(k, b); this.out.set(k, b); this.built++;
    });
  }
  drop(box) { for (const k of changedKeys(box, [this.cache.map, this.out], this.sampling)) { this.cache.delete(k); this.out.delete(k); if (this.sampling?.k === k) { this.want.set(k, [this.sampling.bx, this.sampling.bz, this.sampling.passes]); this.sampling = null; } } }
  /** The blocks to broadcast this step, emptied */
  take() { const o = [...this.out.values()]; this.out.clear(); return o; }
}
