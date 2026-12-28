// Collision cells of a tile map: is a cell solid, the box sweep through cells, and the hooks that make solid cells block characters, sight, the camera
// (an xz grid: one colliders.add per solid cell, one cell tall) and rays (rays.addProvider, the same cell box). One function answers "is this cell solid": flagged();
// the boxes, the ray provider and sweep all read it, so a solid cell is one thing, a wall: it can never stop one reader and let another through.
// A cell is solid when any layer with `solid: true` holds it, or the tile on it has the property `solid` (Tiled custom property). oneWay is the same
// with the layer option / tile property `oneWay`: a platform that blocks only a box falling onto it from above.
// An upright layer (tiles.upright, an oblique map's walls and trees) is drawn as stacks standing on their bottom cell, the foot (stack()); only the foot blocks,
// with the flags of every tile in its stack folded onto it: a house front three cells tall blocks the one row it stands on, and the player walks behind its upper rows.
// Whole cells only. Box sweeps use grid axes. XZ cell walls and picking also support rigid mappings.
import * as THREE from 'three/webgpu';
import { locateGid } from './tileset.js';
import { follows } from '../../core/base/follows.js';

const EPS = 1e-9;
// A solid cell is a wall one cell tall (xz) or one cell thick around the plane (xy): the box a ray is tested against and, on xz, the collision box
const MAX_STEPS = 4096;   // shortcut: a ray on an unbounded grid stops after this many cells, raise if a map is ever longer

/** Is this an upright layer (its cells stand in stacks, see the file header)? @internal */
export const isUpright = l => !!l.opts.tiles?.upright;

/**
 * The stack an upright layer's cell belongs to: the column's run of filled cells through it, read the way the art is laid out in Tiled. Up the screen is -j on
 * an xz grid (tiled.js), so the foot is the run's largest j. Returns { foot: j of the foot, top: j of the top cell, height: cells in the stack } @internal
 * @param {import('./Layer.js').Layer} l @param {number} i @param {number} j  a filled cell
 */
export function stack(l, i, j) {
  let foot = j, top = j;
  while (l._cells.has(i + ',' + (foot + 1))) foot++;
  while (l._cells.has(i + ',' + (top - 1))) top--;
  return { foot, top, height: foot - top + 1 };
}

/** Does a tile carry the property? Returns { tile, set } or null @internal */
function tileFlag(g, d, flag) {
  if (typeof d?.tile !== 'number') return null;
  const at = locateGid(g.tilesets, d.tile);
  return at?.set.props(at.local)?.[flag] === true ? { tile: at.local, set: at.set.name } : null;
}

/** Does a layer or tile flag this cell? Returns what flags it ({ layer, tile? }) or null; allocates only on a hit @internal */
export function flagged(g, cell, flag) {
  const [i, j] = cell;
  for (const l of g._layers.values()) {
    const d = l.get(cell);
    if (!d) continue;
    if (isUpright(l)) {
      if (l._cells.has(i + ',' + (j + 1))) continue;   // not a foot: an upper cell of a stack blocks nothing
      if (l.opts[flag]) return { layer: l.name, foot: true };
      for (let k = j; l._cells.has(i + ',' + k); k--) { const t = tileFlag(g, l.get([i, k]), flag); if (t) return { layer: l.name, ...t, foot: true, from: [i, k] }; }
      continue;
    }
    if (l.opts[flag]) return { layer: l.name };
    const t = tileFlag(g, d, flag);
    if (t) return { layer: l.name, ...t };
  }
  return null;
}

/** The reason a cell is solid / one-way, for engine.explain @internal */
export function flagText(g, cell, flag) {
  const f = flagged(g, cell, flag);
  if (!f) return null;
  const why = f.tile == null ? `layer '${f.layer}' is marked ${flag}` : `tile #${f.tile} of '${f.set}' has the property ${flag} (layer '${f.layer}'${f.from && f.from[1] !== cell[1] ? `, at [${f.from}] up its stack` : ''})`;
  return f.foot ? `${why}; the foot of an upright stack` : why;
}

/**
 * Move a box through the solid cells of a grid: first along the first axis of the plane, then the second, each stopped at the first solid cell it
 * would enter (all cells it crosses are checked, so a fast box never tunnels through a wall one cell thick). A box already inside a wall is not
 * pushed out; it only cannot go deeper. oneWay cells stop the second axis only when moving down (-j) and only if the box bottom started at or above
 * the cell top.
 * @param {import('./Grid.js').Grid} g
 * @param {{ x: number, y: number, w: number, h: number }} box  centre and full size, in the plane's axes (y is z on an xz grid)
 * @param {number} dx
 * @param {number} dy
 * @returns {{ x: number, y: number, hitX: -1 | 0 | 1, hitY: -1 | 0 | 1 }} the new centre and the direction of each axis that was stopped
 */
export function sweep(g, box, dx, dy) {
  const c = g.cell, cd = g.cellDepth, ox = g.origin.x, oy = g.origin[g._v], hw = box.w / 2, hh = box.h / 2;
  let x = box.x, y = box.y, hitX = 0, hitY = 0;
  // cell index range a span [lo, hi] overlaps, an edge exactly on a cell border belonging to the cell it leaves; s: the cell size along that axis
  const lo = (v, o, s = c) => Math.floor((v - o) / s + EPS), hi = (v, o, s = c) => Math.ceil((v - o) / s - EPS) - 1;
  const colBlocked = (i, j0, j1) => { for (let j = j0; j <= j1; j++) if (flagged(g, [i, j], 'solid')) return true; return false; };
  if (dx) {
    const j0 = lo(y - hh, oy, cd), j1 = hi(y + hh, oy, cd);
    if (dx > 0) {
      for (let i = hi(x + hw, ox) + 1, last = hi(x + dx + hw, ox); i <= last; i++) if (colBlocked(i, j0, j1)) { x = ox + i * c - hw; hitX = 1; break; }
      if (!hitX) x += dx;
    } else {
      for (let i = lo(x - hw, ox) - 1, last = lo(x + dx - hw, ox); i >= last; i--) if (colBlocked(i, j0, j1)) { x = ox + (i + 1) * c + hw; hitX = -1; break; }
      if (!hitX) x += dx;
    }
  }
  if (dy) {
    const i0 = lo(x - hw, ox), i1 = hi(x + hw, ox), bottom = y - hh;
    const rowBlocked = (j, down) => {
      for (let i = i0; i <= i1; i++) {
        if (flagged(g, [i, j], 'solid')) return true;
        if (down && bottom >= oy + (j + 1) * cd - EPS * cd && flagged(g, [i, j], 'oneWay')) return true;
      }
      return false;
    };
    if (dy > 0) {
      for (let j = hi(y + hh, oy, cd) + 1, last = hi(y + dy + hh, oy, cd); j <= last; j++) if (rowBlocked(j, false)) { y = oy + j * cd - hh; hitY = 1; break; }
      if (!hitY) y += dy;
    } else {
      for (let j = lo(y - hh, oy, cd) - 1, last = lo(y + dy - hh, oy, cd); j >= last; j--) if (rowBlocked(j, true)) { y = oy + (j + 1) * cd + hh; hitY = -1; break; }
      if (!hitY) y += dy;
    }
  }
  return { x, y, hitX, hitY };
}

// Ray against one solid cell as a box: one cell tall above the ground on xz (g.y, else the ground under the cell), one cell thick centred on the plane on xy.
// Returns t of entry (clamped to 0 when the origin is inside) and the face normal axis / sign, or null.
function boxHit(o, d, min, max, far) {
  let t0 = 0, t1 = far, axis = -1, sign = 0;
  for (let k = 0; k < 3; k++) {
    const dk = d[k];
    if (Math.abs(dk) < 1e-12) { if (o[k] < min[k] || o[k] > max[k]) return null; continue; }
    let a = (min[k] - o[k]) / dk, b = (max[k] - o[k]) / dk, s = -1;
    if (a > b) { const t = a; a = b; b = t; s = 1; }
    if (a > t0) { t0 = a; axis = k; sign = s; }
    if (b < t1) t1 = b;
    if (t0 > t1) return null;
  }
  return { t: t0, axis, sign };
}

// A fixed rectangular mapping determines one rigid frame. Other lattices
// have no rectangular cell shape in the mapping contract.
function wallFrame(g) {
  if (!g._customMapping || g.plane !== 'xz') return null;
  const [cols, rows] = g.size ?? [Infinity, Infinity];
  if (cols < 2 && rows < 2) return null;
  const [x, z] = g._map.center([0, 0]);
  // A single strip still determines the yaw. Express either step as the unit +i axis.
  const step = cols >= 2 ? g._map.center([1, 0]) : g._map.center([0, 1]);
  const dx = step[0] - x, dz = step[1] - z;
  const length = cols >= 2 ? g.cell : g.cellDepth;
  if (!(Math.abs(Math.hypot(dx, dz) / length - 1) < EPS)) return null;
  const yaw = cols >= 2 ? Math.atan2(-dz, dx) : Math.atan2(dx, dz);
  const cos = Math.cos(yaw), sin = Math.sin(yaw);
  if (cols >= 2 && rows >= 2) {
    const [jx, jz] = g._map.center([0, 1]);
    if (!(Math.hypot((jx - x) / g.cellDepth - sin, (jz - z) / g.cellDepth - cos) < EPS)) return null;
  }
  return { x, z, yaw, cos, sin };
}

/** Ray provider of one grid: DDA through the cells the ray crosses in the plane, the first solid cell the ray really touches is the hit @internal */
function castCells(e, g, origin, dir, far, frame) {
  const xy = g.plane === 'xy', c = g.cell, cd = g.cellDepth, ox = g.origin.x, oy = g.origin[g._v];
  // plane axes (a, b) and normal axis n, as indices into [x, y, z]
  const A = 0, B = xy ? 1 : 2, N = xy ? 2 : 1;
  const o = [origin.x, origin.y, origin.z], d = [dir.x, dir.y, dir.z];
  // The DDA and slab test stay in grid axes. A rotation preserves ray distances.
  if (frame) {
    const { x, z, cos, sin } = frame;
    o[0] = ox + c / 2 + (origin.x - x) * cos - (origin.z - z) * sin;
    o[2] = oy + cd / 2 + (origin.x - x) * sin + (origin.z - z) * cos;
    d[0] = dir.x * cos - dir.z * sin;
    d[2] = dir.x * sin + dir.z * cos;
  }
  const max = Number.isFinite(far) ? far : Infinity;
  let i = Math.floor((o[A] - ox) / c), j = Math.floor((o[B] - oy) / cd);
  const stepI = Math.sign(d[A]), stepJ = Math.sign(d[B]);
  // distance along the ray to the border of cell k it leaves through
  const border = (o0, s, k, size) => (s > 0 ? o0 + (k + 1) * size : o0 + k * size);
  let tI = stepI ? (border(ox, stepI, i, c) - o[A]) / d[A] : Infinity, tJ = stepJ ? (border(oy, stepJ, j, cd) - o[B]) / d[B] : Infinity;
  const dI = stepI ? c / Math.abs(d[A]) : Infinity, dJ = stepJ ? cd / Math.abs(d[B]) : Infinity;
  const min3 = [0, 0, 0], max3 = [0, 0, 0];
  for (let n = 0; n < MAX_STEPS; n++) {
    if (flagged(g, [i, j], 'solid')) {
      min3[A] = ox + i * c; max3[A] = min3[A] + c; min3[B] = oy + j * cd; max3[B] = min3[B] + cd;
      if (xy) { min3[N] = -c / 2; max3[N] = c / 2; } else { const [cx, cz] = g._map.center([i, j]); min3[N] = g.y ?? e.ground.height(cx, cz); max3[N] = min3[N] + c; }
      const h = boxHit(o, d, min3, max3, max);
      if (h) {
        const normal = new THREE.Vector3();
        if (h.axis < 0) normal.copy(dir).negate();
        else {
          normal.setComponent(h.axis, h.sign);
          if (frame) normal.set(normal.x * frame.cos + normal.z * frame.sin, normal.y, normal.z * frame.cos - normal.x * frame.sin);
        }
        return { point: new THREE.Vector3().copy(origin).addScaledVector(dir, h.t), distance: h.t, normal, object: null, face: null, kind: 'cell', cell: [i, j], grid: g.name };
      }
    }
    const t = Math.min(tI, tJ);
    if (t > max || t === Infinity) return null;
    if (tI < tJ) { i += stepI; tI += dI; } else { j += stepJ; tJ += dJ; }
  }
  return null;
}

/**
 * Hook a layer of a grid up. Every layer counts (flagged() reads all of them, drawn or not), so every layer tells collision when its cells change
 * so cached paths are sampled again; the first layer also installs the ray provider (both planes) and, on an xz grid, the collision field.
 * Called once per layer, when it is made. Everything it adds is taken back by grid.remove() (g._cleanups).
 * @internal
 */
export function hookCells(e, ctx, g, layer) {
  if (!g._solidHook) {
    // Native can omit rays. Collision may attach or detach after the layer is created.
    const active = () => e.world.inZone(g);
    const source = () => g.plane === 'xz' && active() ? e.colliders : null;
    const col = follows(source);
    const walls = new Map();   // 'i,j' -> colliders.add handle of a solid cell (xz only)
    const clearWalls = () => { for (const h of walls.values()) h.remove(); walls.clear(); };
    const c = g.cell, cd = g.cellDepth, ox = g.origin.x, oz = g.origin.z;
    // A data-only layer must not invoke game mapping callbacks at creation.
    let basis;
    const getFrame = () => basis === undefined ? (basis = wallFrame(g)) : basis;
    // make the cell's wall match flagged(): add it, take it away, or leave it
    const refresh = (i, j) => {
      const k = i + ',' + j, has = walls.get(k), want = !!flagged(g, [i, j], 'solid');
      if (has && !want) { has.remove(); walls.delete(k); }
      else if (!has && want) {
        const frame = getFrame();
        const x = frame ? frame.x + i * c * frame.cos + j * cd * frame.sin : ox + (i + 0.5) * c;
        const z = frame ? frame.z - i * c * frame.sin + j * cd * frame.cos : oz + (j + 0.5) * cd;
        walls.set(k, e.colliders.add({ shape: 'box', position: [x, 0, z], rotation: frame?.yaw ?? 0, size: [c, c, cd], y: g.y, rays: false }));
      }
    };
    const attach = () => {
      clearWalls();
      if (!source()) return;
      for (const l of g._layers.values()) for (const k of l._cells.keys()) { const [i, j] = k.split(',').map(Number); refresh(i, j); }
    };
    const ray = e.rays && ctx.track(e.rays.addProvider((o, dir, far) => active() ? castCells(e, g, o, dir, far, getFrame()) : null));
    g._solidHook = {
      sync() { col.sync(attach); },
      /** a layer cell changed (null: anywhere). An upright stack's foot carries the flags, so the cells of its column run change with it */
      changed(l, i, j) {
        if (col.sync(attach) || !source()) return;
        if (i == null) { attach(); return; }
        refresh(i, j);
        if (isUpright(l)) { for (let k = j + 1; l._cells.has(i + ',' + k); k++) refresh(i, k); for (let k = j - 1; l._cells.has(i + ',' + k); k--) refresh(i, k); }
      },
    };
    g._cleanups.push(() => { ray?.remove(); clearWalls(); g._solidHook = null; });
    g._solidHook.sync();
  } else g._solidHook.changed(layer, null);   // a layer made later may already hold cells (a save loaded before it)
  layer._watch.add((i, j) => g._solidHook?.changed(layer, i, j));
}
