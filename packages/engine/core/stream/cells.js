// Shared xz grid index.
// The plane is cut into fixed-size cells and each entry is filed under its cell. World records (32 m cells, the interact part's candidates too), NPC avoidance
// (cells the size of two NPC radii) and trigger zones all use it, so "what is near this point" has one implementation.
// Cell keys are numbers and cells hold the entries directly: there are hundreds to thousands of moves and neighbor queries per step, and string keys plus id
// lookups would only add garbage and cost.
// Two kinds of entry, one kind per index: points ({ id, position: { x, z } }, put / delete / forEach) and boxes covering every cell they touch
// (cover / uncover / at, for zones larger than a point).

import { codedError } from '../base/errorHints.js';

// The same sparse-world rule for stream entries and far versions. A large cover
// or one landmark must never turn an empty patch of map into millions of probes.
// Preserve x/z order for equal-priority build jobs in either representation.
export function occupiedCells(cells, x0, x1, z0, z1, fn) {
  if (!cells.size || x1 < x0 || z1 < z0) return;
  if (bounded(x0, x1, z0, z1, cells.size)) {
    for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
      const cell = cells.get(x + ',' + z);
      if (cell) fn(cell);
    }
    return;
  }
  const hits = [];
  for (const [key, cell] of cells) {
    const comma = key.indexOf(','), x = Number(key.slice(0, comma)), z = Number(key.slice(comma + 1));
    if (x >= x0 && x <= x1 && z >= z0 && z <= z1) hits.push({ x, z, cell });
  }
  hits.sort((a, b) => a.x - b.x || a.z - b.z);
  for (const hit of hits) fn(hit.cell);
}

function bounded(x0, x1, z0, z1, limit) {
  return Number.isSafeInteger(x0) && Number.isSafeInteger(x1) && Number.isSafeInteger(z0) && Number.isSafeInteger(z1)
    && (x1 - x0 + 1) * (z1 - z0 + 1) <= limit;
}

const OFF = 2 ** 20, SPAN = 2 ** 21;   // ±1 million cells in each direction (±30,000 km at 32 m per cell); keys stay safe integers

// Do not alias distant cells when a dense, fine-grained index extends past the packed range.
function cellId(x, z) {
  return x >= -OFF && x < OFF && z >= -OFF && z < OFF ? (x + OFF) * SPAN + z + OFF : x + ',' + z;
}

/** @internal */
export class Cells {
  /** @param {number} size cell edge length (meters) */
  constructor(size) {
    if (!(size > 0 && Number.isFinite(size))) throw codedError('stream-option', 'Spatial cell size must be finite and positive');
    this.size = size;
    this.map = new Map();   // cell key → Set<entry> (deleted when empty, so walked-through areas leave no empty cells)
    this.of = new Map();    // point: id → cell key; box: entry → [x0, x1, z0, z1] cell span
  }
  key(x, z) { return cellId(Math.floor(x / this.size), Math.floor(z / this.size)); }
  /** Put a point entry into / move it to the cell containing its position; returns true if the cell changed */
  put(rec) {
    const k = this.key(rec.position.x, rec.position.z), old = this.of.get(rec.id);
    if (old === k) return false;
    if (old !== undefined) this.out(old, rec);
    this.in(k, rec); this.of.set(rec.id, k);
    return true;
  }
  delete(rec) { const k = this.of.get(rec.id); if (k !== undefined) this.out(k, rec); this.of.delete(rec.id); }
  in(k, rec) { let set = this.map.get(k); if (!set) this.map.set(k, set = new Set()); set.add(rec); }
  out(k, rec) { const set = this.map.get(k); set.delete(rec); if (!set.size) this.map.delete(k); }
  clear() { this.map.clear(); this.of.clear(); }
  /** Call fn(entry, squared distance) for each point entry within radius of c. No allocation, no sorting.
   *  When the circle covers more cells than exist (huge radius, even Infinity) scan all cells instead, so it cannot hang */
  forEach(c, radius, fn) {
    const s = this.size, r2 = radius * radius, cx = c.x, cz = c.z;
    const x0 = Math.floor((cx - radius) / s), x1 = Math.floor((cx + radius) / s), z0 = Math.floor((cz - radius) / s), z1 = Math.floor((cz + radius) / s);
    if (!bounded(x0, x1, z0, z1, this.map.size)) { for (const set of this.map.values()) visit(set, cx, cz, r2, fn); return; }
    for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
      const set = this.map.get(cellId(x, z));
      if (set) visit(set, cx, cz, r2, fn);
    }
  }
  /** File a box entry under every cell its xz bounds touch; false (nothing filed) when that is more than maxCells cells: the caller checks it some other way */
  cover(item, minX, minZ, maxX, maxZ, maxCells = Infinity) {
    const s = this.size, x0 = Math.floor(minX / s), x1 = Math.floor(maxX / s), z0 = Math.floor(minZ / s), z1 = Math.floor(maxZ / s);
    if (!bounded(x0, x1, z0, z1, maxCells)) return false;
    this.of.set(item, [x0, x1, z0, z1]);
    for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) this.in(cellId(x, z), item);
    return true;
  }
  uncover(item) {
    const sp = this.of.get(item); if (!sp) return;
    this.of.delete(item);
    for (let x = sp[0]; x <= sp[1]; x++) for (let z = sp[2]; z <= sp[3]; z++) this.out(cellId(x, z), item);
  }
  /**
   * Call fn(set) for each cell holding entries that the segment a -> b passes through (grid walk, Amanatides-Woo), a -> b order. pad: also the cells up to pad
   * cells around each of those, each cell once (point entries whose shape reaches past their own cell). A walk visiting more cells than exist (a teleport-long
   * segment, an endless ray) calls fn for every set instead, so it cannot hang; callers test the shapes themselves, the sets are only candidates
   */
  along(ax, az, bx, bz, fn, pad = 0) {
    const s = this.size, ex = Math.floor(bx / s), ez = Math.floor(bz / s);
    let x = Math.floor(ax / s), z = Math.floor(az / s);
    const n = Math.abs(ex - x) + Math.abs(ez - z) + 1, w = 2 * pad + 1;
    if (!(n * w * w <= this.map.size && bounded(x - pad, x + pad, z - pad, z + pad, this.map.size) && bounded(ex - pad, ex + pad, ez - pad, ez + pad, this.map.size))) { for (const set of this.map.values()) fn(set); return; }   // also NaN / Infinity
    const dx = bx - ax, dz = bz - az, sx = Math.sign(dx), sz = Math.sign(dz);
    let tx = dx ? ((sx > 0 ? x + 1 : x) * s - ax) / dx : Infinity, tz = dz ? ((sz > 0 ? z + 1 : z) * s - az) / dz : Infinity;
    const ux = dx ? s / Math.abs(dx) : Infinity, uz = dz ? s / Math.abs(dz) : Infinity;
    const seen = pad ? (this._seen ??= new Set()) : null;
    if (seen) seen.clear();
    for (let i = 0; i < n; i++) {
      if (!seen) { const set = this.map.get(cellId(x, z)); if (set) fn(set); }
      else for (let px = x - pad; px <= x + pad; px++) for (let pz = z - pad; pz <= z + pad; pz++) {
        const k = cellId(px, pz);
        if (seen.has(k)) continue;
        seen.add(k);
        const set = this.map.get(k); if (set) fn(set);
      }
      if (tx < tz) { tx += ux; x += sx; } else { tz += uz; z += sz; }
    }
  }
  /** Box entries filed under the cell containing (x, z), in the order they were filed; undefined when none */
  at(x, z) { return this.map.get(this.key(x, z)); }
}

function visit(set, cx, cz, r2, fn) {
  for (const rec of set) { const dx = rec.position.x - cx, dz = rec.position.z - cz, d2 = dx * dx + dz * dz; if (d2 <= r2) fn(rec, d2); }
}
