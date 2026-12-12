// Grid A* pathfinding (fallback when no navmesh is installed or it is not ready yet). The one A* in the engine:
// engine.characters.findPath calls it with the collision module's walkability, the pathfinding worker (pathJob.js) with a snapshot of it.
// In games use engine.characters.findPath, do not import this directly. Worker-safe: its one import, floor.js, has none.
import { sameFloor } from '../../core/scene/floor.js';
import { runToEnd } from '../../core/base/util.js';

/** Cell size from the character radius when the caller gives none (pathAsync sizes its ground raster with the same number): a small character gets finer cells (never below the 1 m ground raster, never above 2 m); no radius = 2 */
export const defaultStep = r => r == null ? 2 : Math.min(2, Math.max(1, r * 4));

const sameHeight = (x, z, y) => y;
const anyLeg = () => true;

/** walkable() and legClear() calls between two yields of findPathSteps: a slice is about a millisecond of the main thread. Counted in calls, not node expansions: beside a thin fence
 * one expansion retries the line check from every standable point of the next cell, hundreds of calls instead of a handful. A legClear (one segment against the collider grid) costs
 * about what a walkable does, so each counts one */
const SLICE_WALKS = 600;

export class MinHeap {
  constructor() { this.f = []; this.n = []; this.g = []; this.size = 0; this._g = 0; }
  push(node, fv, gv) {
    const f = this.f, n = this.n, g = this.g;
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (f[p] <= fv) break;
      f[i] = f[p]; n[i] = n[p]; g[i] = g[p];
      i = p;
    }
    f[i] = fv; n[i] = node; g[i] = gv;
  }
  pop() {
    const f = this.f, n = this.n, g = this.g;
    const node = n[0];
    this._g = g[0];
    const sz = --this.size;
    if (sz > 0) {
      const lf = f[sz], ln = n[sz], lg = g[sz];
      let i = 0;
      for (;;) {
        const l = (i << 1) + 1;
        if (l >= sz) break;
        const r = l + 1;
        const m = r < sz && f[r] < f[l] ? r : l;
        if (lf <= f[m]) break;
        f[i] = f[m]; n[i] = n[m]; g[i] = g[m];
        i = m;
      }
      f[i] = lf; n[i] = ln; g[i] = lg;
    }
    return node;
  }
}

/**
 * Grid A*: cells of step meters, searches at most maxNodes cells; returns [{ x, y?, z }...] or null if no path.
 * Height rides along: a node is a cell and a floor, the one a walker coming from the cell before ends up on, so a walker downstairs is measured against downstairs and a deck
 * passed under is still reached by the ramp up to it. Floors are told apart by the exact height floor() answers: every way onto one layer gets the same number.
 * Boundary: a floor change here is walking up a slope, a step at a time; a stair steeper than a step per cell, a ladder or a jump is nav's job, or the characters.path rule.
 * @param {(x: number, z: number, y?: number) => boolean} walkable can a character stand here (radius already applied)
 * @param {{ radius?: number, step?: number, maxNodes: number, y?: number, goalY?: number, floor?: (x: number, z: number, y?: number) => number | undefined, body?: number, legClear?: (ax: number, az: number, ay: number, bx: number, bz: number, by: number) => boolean }} [o] y: the floor of the start; goalY: the height of the goal, none = any floor; floor: the height a walker at y comes to at (x, z), default stays at y; body: engine.control.movement.height, what sameFloor measures with; legClear: the exact segment test of the colliders walkable samples (default: none, walkable alone decides)
 */
export const findPath = (...a) => runToEnd(findPathSteps(...a));

/**
 * The same search as findPath, as a generator that yields every SLICE_WALKS walkable() / legClear() calls (and between the line checks of the smoothing), so a caller on the main thread can spend a
 * fixed number of slices per fixed step and stop one search from taking a step of its own. The answer is the returned value.
 */
export function* findPathSteps(walkableRaw, sx, sz, gx, gz, { radius, step = defaultStep(radius), maxNodes, y, goalY, floor = sameHeight, body = Infinity, legClear: legClearRaw = anyLeg } = {}) {
  let calls = 0, mark = 0;
  const walkable = (x, z, y) => { calls++; return walkableRaw(x, z, y); };
  const legClear = (ax, az, ay, bx, bz, by) => { calls++; return legClearRaw(ax, az, ay, bx, bz, by); };
  const sample = 0.12;   // smoothing samples the ground every 0.12 m (a smooth field); colliders between two samples are tested exactly by one legClear per line
  if (!walkable(gx, gz, goalY ?? floor(gx, gz, y))) return null;   // a target inside a wall / water is unreachable: say so instead of a path that ends in the wall
  const key = (i, j) => (i >= -0x2000000 && i < 0x2000000 && j >= -0x2000000 && j < 0x2000000)
    ? (i + 0x2000000) * 0x4000000 + (j + 0x2000000)
    : `${i},${j}`;
  const level = (a, b) => a === b || sameFloor(a, b, body);
  const si = Math.round(sx / step), sj = Math.round(sz / step), gi = Math.round(gx / step), gj = Math.round(gz / step);
  const open = new MinHeap(), cells = new Map();   // cell -> its first node; other floors of the cell hang on .next (nearly every cell has one floor)
  // A cell is passable when ANY point in it can be stood on, and the node sits on one of them: a doorway narrower than a cell is found wherever the cell grid falls on it.
  // The points tried are a 5 x 5 lattice inside the cell, nearest the centre first, tested one at a time as an edge asks for them (an open cell costs one walkable() call, as when
  // only the centre counted). Which point the node ends on is decided by the edge that reaches it: the first standable point a straight line from the cell before gets to
  const lattice = [];
  for (let a = -2; a <= 2; a++) for (let b = -2; b <= 2; b++) lattice.push([a * step / 4, b * step / 4]);
  lattice.sort((p, q) => p[0] * p[0] + p[1] * p[1] - q[0] * q[0] - q[1] * q[1]);
  // fy: the floor under the cell centre, what tells one floor of the cell from another; x, z, y: the point the node stands on now and its own floor; pts / scan: the standable points found so far, and how far the lattice is tested
  const add = (k, i, j, fy) => { const n = { i, j, fy, x: i * step, z: j * step, y: fy, g: Infinity, from: null, pts: [], scan: 0, floorFrom: fy, next: cells.get(k) ?? null }; cells.set(k, n); return n; };
  /** The node a walker at height y comes to in cell (i, j) */
  const reach = (i, j, y) => {
    const k = key(i, j), fy = floor(i * step, j * step, y);
    let n = cells.get(k);
    while (n && n.fy !== fy) n = n.next;
    if (!n) { n = add(k, i, j, fy); n.floorFrom = y; }
    return n;
  };
  /** The k-th standable point of a cell (nearest the centre first), or undefined: walkable() runs on the lattice only as far as needed */
  const stand = (n, k) => {
    while (n.pts.length <= k && n.scan < lattice.length) {
      const [ox, oz] = lattice[n.scan++], x = n.i * step + ox, z = n.j * step + oz, py = ox === 0 && oz === 0 ? n.fy : floor(x, z, n.floorFrom);
      if (walkable(x, z, py)) n.pts.push({ x, z, y: py });
    }
    return n.pts[k];
  };
  const h = (i, j) => Math.hypot(i - gi, j - gj);
  const first = add(key(si, sj), si, sj, y); first.g = 0; first.x = sx; first.z = sz; open.push(first, h(si, sj), 0);
  // start and goal in one cell: the start node must not stand for the goal cell, or a thin wall between them is never checked. It leaves the cell map so the search can come back into the cell as a separate goal node
  if (si === gi && sj === gj) cells.delete(key(si, sj));
  let n = 0;
  const dirs = [[1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1], [1, 1, 1.414], [1, -1, 1.414], [-1, 1, 1.414], [-1, -1, 1.414]];
  while (open.size && n++ < maxNodes) {
    const s = open.pop(), at = open._g;
    if (at > s.g) { n--; continue; }   // a cheaper way here was found after this entry went in: expanding it would change nothing
    // under the goal, on another floor: not there yet, the way up may be further on
    if (s.i === gi && s.j === gj && (s !== first || lineClear(walkable, legClear, floor, level, sx, y, sz, gx, goalY ?? floor(gx, gz, y), gz, sample)) && (goalY === undefined || s.y === undefined || level(floor(gx, gz, s.y), floor(gx, gz, goalY)))) {
      const path = [];
      for (let c = s; c; c = c.from) path.push({ x: c.x, y: c.y, z: c.z });
      path.reverse(); path[0] = { x: sx, y, z: sz }; path[path.length - 1] = { x: gx, y: s.y, z: gz };   // real start, not the snapped cell centre (which may even lie behind a wall)
      const out = yield* simplify(walkable, legClear, floor, level, path, sample);
      out[out.length - 1] = { x: gx, z: gz };   // the goal's height is the caller's
      return out;
    }
    const fx = s.x, fy = s.y, fz = s.z;
    for (const [di, dj, c] of dirs) {
      const ni = s.i + di, nj = s.j + dj, t = reach(ni, nj, s.y), ng = s.g + c;
      if (ng >= t.g) continue;
      // the cells being free says nothing about the way between them: a thin wall or fence lies between two free points. Checked only for a step that would improve the cell, sampled
      // every third of a cell (smoothing below samples finer). The first and last leg run from the real start / to the real goal, as the path does: a cell centre may lie behind a wall
      const goal = ni === gi && nj === gj;
      for (let k = 0, p = goal ? { x: gx, z: gz, y: t.fy } : stand(t, 0); p; p = goal ? undefined : stand(t, ++k)) {
        if (calls - mark >= SLICE_WALKS) { mark = calls; yield; }
        if (lineClear(walkable, legClear, floor, level, fx, fy, fz, p.x, p.y, p.z, step / 3)) { t.x = p.x; t.z = p.z; t.y = p.y; t.g = ng; t.from = s; open.push(t, ng + h(ni, nj), ng); break; }
      }
    }
  }
  return null;
}
// drop redundant corners: go straight when two points are directly walkable
function* simplify(walkable, legClear, floor, level, path, sample) {
  if (path.length < 3) return path;
  const out = [path[0]];
  let a = 0;
  while (a < path.length - 1) {
    let b = path.length - 1;
    const pa = path[a];
    while (b > a + 1) { yield; if (lineClear(walkable, legClear, floor, level, pa.x, pa.y, pa.z, path[b].x, path[b].y, path[b].z, sample)) break; b--; }
    out.push(path[b]); a = b;
  }
  return out;
}
/**
 * Can a walker go straight from (px, py, pz) to (qx, qy, qz), and does it come out on q's floor: under a deck the line is clear, and ends below the point it was for.
 * The ground (height, water, slope) is a smooth field and is sampled; the colliders are shapes with corners, which a sampled line can cut between two samples, so the whole
 * segment is also asked once of legClear(ax, az, ay, bx, bz, by), the exact segment test (true = nothing in the way; a box's height is only compared at the two ends)
 */
function lineClear(walkable, legClear, floor, level, px, py, pz, qx, qy, qz, sample) {
  const dx = qx - px, dz = qz - pz, d = Math.hypot(dx, dz), n = Math.ceil(d / sample);
  let y = py;
  for (let i = 1; i < n; i++) {
    const t = i / n, x = px + dx * t, z = pz + dz * t; y = floor(x, z, y);
    if (!walkable(x, z, y)) return false;
  }
  const qy2 = floor(qx, qz, y);
  return legClear(px, pz, py, qx, qz, qy2) && level(qy2, qy);
}
