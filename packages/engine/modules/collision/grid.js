// Grid index of colliders (cells: core/stream/cells.js): register each by bounding circle in the cells it covers; queries look at a few nearby cells instead of scanning all colliders.
// Results are ordered circles first, then boxes, each in insertion order, exactly the callback order of a linear scan (resolve edits the position in turn, so a different order changes the result).
// Worker-safe (no three.js, no engine objects): the path worker (characters/pathJob.js) rebuilds the same grid from the colliders it mirrors.
// Collider layers live here too (passesOf, passesThrough): every reader of colliders, the worker and nav included, asks the same two functions.
import { codedError } from '../../core/base/errorHints.js';
import { Cells } from '../../core/stream/cells.js';
import { circleSpan, boxSpan } from '../../core/base/sweep.js';
const CELL = 8, MAX_CELLS = 64;   // colliders too large (covering > 64 cells) skip the grid and are scanned linearly, so registration cost does not blow up
/** Does a body with its feet at y reach this box? A box without a y of its own is a footprint, and a body without y is anywhere: both hit. Written so an undefined on either side falls through to true */
export const bodyHits = (it, y, body) => !(y >= it.y + it.h || y + body <= it.y);
/**
 * A mover's passes option (character option; findPath and walkable option): the collider layers it goes through. Read here for every entry,
 * sorted and without repeats so one set is one navmesh, never two. Left out or empty: undefined, which every reader takes as "stopped by everything"
 */
export function passesOf(where, v) {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || !v.every(n => typeof n === 'string' && n)) throw codedError('collision-misuse', `${where}: passes is a list of collider layer names, e.g. passes: ['gate']; got ${JSON.stringify(v)}`, TypeError);
  return v.length ? Object.freeze([...new Set(v)].sort()) : undefined;
}
/**
 * Does a mover go through this collider: it has a layer (colliders.add { layer }) and the mover's passes list names it. The one test every reader
 * of colliders makes (resolve, walkableAt, A* here and in the worker, the navmesh cut per passes list, the rapier mover), so they cannot disagree.
 * A collider without a layer, or a mover without passes, answers false on the first comparison: what existed before costs one undefined check.
 */
export const passesThrough = (it, passes) => it.ly !== undefined && passes !== undefined && passes.includes(it.ly);

const byOrder = (a, b) => a._b - b._b || a._o - b._o;

/** Add it to out once per query (stamp st) when its circle overlaps the query circle; module-level so query() builds no closure */
function take(out, it, x, z, range, st) {
  if (it._q === st) return;
  it._q = st;
  const dx = it.x - x, dz = it.z - z, rr = range + it.r;
  if (dx * dx + dz * dz < rr * rr) out.push(it);
}

export class CollisionGrid {
  constructor() { this.cells = new Cells(CELL); this.big = new Set(); this.seq = 0; this.stamp = 0; this.out = []; }
  /** Register; item needs x, z, r. isBox puts it after circles in the callback order */
  add(item, isBox) {
    item._o = this.seq++; item._b = isBox ? 1 : 0;
    if (!this.cells.cover(item, item.x - item.r, item.z - item.r, item.x + item.r, item.z + item.r, MAX_CELLS)) this.big.add(item);
  }
  remove(item) { if (!this.big.delete(item)) this.cells.uncover(item); }
  /** Colliders intersecting the circle at (x, z) with radius range (exactly filtered, sorted). The returned array is reused by the next query, do not keep it */
  query(x, z, range) {
    const out = this.out; out.length = 0;
    const st = ++this.stamp;
    for (const it of this.big) take(out, it, x, z, range, st);
    const nCells = this.cells.map.size;
    if (nCells > 0) {
      const x0 = Math.floor((x - range) / CELL), x1 = Math.floor((x + range) / CELL), z0 = Math.floor((z - range) / CELL), z1 = Math.floor((z + range) / CELL);
      if (Number.isSafeInteger(x0) && Number.isSafeInteger(x1) && Number.isSafeInteger(z0) && Number.isSafeInteger(z1)
        && (x1 - x0 + 1) * (z1 - z0 + 1) <= nCells) {
        for (let i = x0; i <= x1; i++) for (let j = z0; j <= z1; j++) {
          const c = this.cells.at(i * CELL, j * CELL);   // i * CELL is exactly the cell's west edge, so at() picks cell (i, j)
          if (c) for (const it of c) take(out, it, x, z, range, st);
        }
      } else {
        for (const c of this.cells.map.values()) for (const it of c) take(out, it, x, z, range, st);
      }
    }
    if (out.length > 1) out.sort(byOrder);
    return out;
  }
  /** Candidate colliders along segment (ax, az) -> (bx, bz) padded by `pad` meters, reusing Cells.along() (0 loops on empty grid). Reused array, do not keep. */
  querySegment(ax, az, bx, bz, pad) {
    const out = this.out; out.length = 0;
    const st = ++this.stamp;
    const push = it => { if (it._q !== st) { it._q = st; out.push(it); } };
    for (const it of this.big) push(it);
    if (this.cells.map.size > 0) {
      const padCells = Number.isFinite(pad) && pad > 0 ? Math.ceil(pad / CELL) : 0;
      this.cells.along(ax, az, bx, bz, c => { for (const it of c) push(it); }, padCells);
    }
    if (out.length > 1) out.sort(byOrder);
    return out;
  }
}

/**
 * Does a collider in the grid block a character of `radius` standing at (x, z)? The obstacle half of Collision.walkableAt,
 * shared with the pathfinding worker (it rebuilds a grid from the same colliders), so both answer identically. Worker-safe.
 * y, body: the feet and height of the character; a box on another floor does not block it. Left out, every box blocks. passes: the mover's layer list (passesThrough).
 */
export function gridBlocks(grid, x, z, radius, y, body, passes) {
  for (const it of grid.query(x, z, radius + 1)) {
    if (passesThrough(it, passes)) continue;
    if (!it._b) { if (Math.hypot(x - it.x, z - it.z) < radius + it.r) return true; continue; }
    if (!bodyHits(it, y, body)) continue;
    const dx = x - it.x, dz = z - it.z, lx = dx * it.c - dz * it.s, lz = dx * it.s + dz * it.c;
    if (Math.abs(lx) < it.hw + radius && Math.abs(lz) < it.hd + radius) return true;
  }
  return false;
}

/**
 * Does a collider in the grid block a character of `radius` anywhere on the straight walk (ax, az) -> (bx, bz)? The segment form of gridBlocks: the same shapes fattened the same way
 * (circle r + radius, box hw / hd + radius with square corners), tested exactly (sweep.js), so a leg that gridBlocks would refuse at some point between two samples is refused too.
 * ya, yb: the feet at both ends (a box blocks when the body reaches it at either end); left out, every box blocks. Worker-safe, like gridBlocks.
 */
export function gridSegBlocks(grid, ax, az, bx, bz, radius, ya, yb, body, passes) {
  const dx = bx - ax, dz = bz - az;
  radius -= 1e-6;   // touching is not blocking, as gridBlocks' strict < says: a leg along the edge of a fattened box stays open
  for (const it of grid.querySegment(ax, az, bx, bz, radius + 1)) {
    if (passesThrough(it, passes)) continue;
    if (!it._b) { if (circleSpan(ax, az, dx, dz, it.x, it.z, it.r + radius)) return true; continue; }
    if (!bodyHits(it, ya, body) && !bodyHits(it, yb, body)) continue;
    if (boxSpan(ax, az, dx, dz, it.x, it.z, it.c, it.s, it.hw + radius, it.hd + radius)) return true;
  }
  return false;
}
