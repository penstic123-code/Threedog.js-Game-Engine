// One placement grid (engine.grids.add returns it): world <-> cell math, footprints, occupancy, per-cell layers, check().
// Occupancy is not stored: it is an index derived from world records that carry a `grid` field
// ({ id, cell, size, rotation, item, occupy?, level? }), so a save holds each placed thing once (in world) and can never disagree with it.
// Occupancy has layers (an item's `occupy`: 'floor', 'furniture', 'wall'...; default 'main') and levels (storeys, integer, default 0): a cell is taken
// per (occupy, level), so a rug and a table share a cell while two tables do not, and a second floor holds its own furniture.
// Cells are integer pairs [i, j]; by default cell [0, 0] spans origin.x..origin.x+cell on x and origin.z..origin.z+cell on z. The cell <-> world
// mapping is one replaceable pair (grids.add({ mapping })), so a game with another lattice swaps two functions instead of every caller's math.
// A grid lies in one plane: 'xz' (the ground, seen from above, default) or 'xy' (a side-scroller's wall: i along +x, j up along +y; origin is [x, y] then).
// A cell may be a rectangle (cell: [width, depth]): an oblique orthographic view shortens depth by sin(pitch), so a game that wants square tile art square on screen
// makes its rows width / sin(pitch) deep. The grid knows no camera: the pitch belongs to the camera alone, and cell <-> world math (collision, saves, toCell) never
// depends on how the world is seen. What does depend on the view (how tall an upright layer is drawn) is read from the camera at draw time (tileDraw.js).
// Everything that is about the terrain (ground type, flatness, levels) is xz only. A tile map (Tiled import, tile sets) is data on top: tile layers are Layers
// whose cells are { tile: gid } (tileset.js), solid / sweep / drawing read them.
// A footprint is anchored at its min corner cell; rotation is in quarter turns (0-3) and odd turns swap width and depth.
import { Layer, checkLayerOpts } from './Layer.js';
import { xzOf } from '../../core/base/math.js';
import { codedError } from '../../core/base/errorHints.js';
import { makeTilesets } from './tileset.js';
import { flagged, sweep } from './cells.js';

/** The default occupancy layer of an item that names none */
export const MAIN = 'main';
/** Occupancy index key: one per (layer, level, cell) */
export const occKey = (occupy, level, i, j) => `${occupy}|${level}|${i},${j}`;
const cap = s => s[0].toUpperCase() + s.slice(1);
const FLAT_CORNERS = [[-1, -1], [1, -1], [-1, 1], [1, 1]];
// [x, z] here (a grid is flat), [x, y, z] / Vector3 / Object3D / { x, z } as everywhere else
export const planar = v => (Array.isArray(v) && v.length === 2 ? v : xzOf(v));
// the same for the xy plane: [x, y, z] / Vector3 / Object3D / { x, y }
const planarXY = v => {
  if (Array.isArray(v) && v.length === 2) return v;
  if (v?.isObject3D) { v.updateWorldMatrix(true, false); const m = v.matrixWorld.elements; return [m[12], m[13]]; }
  const x = Array.isArray(v) ? v[0] : v?.x, y = Array.isArray(v) ? v[1] : v?.y;
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw codedError('grids-misuse', `a position on an xy grid is [x, y], [x, y, z], a Vector3 or an Object3D; got ${JSON.stringify(v)}`, TypeError);
  return [x, y];
};

/**
 * A placement grid. Several can exist at once (a yard outdoors, a room indoors); each has its own cell size, origin and bounds.
 * @example
 * const room = engine.grids.add('room', { cell: 1, origin: [0, 0], size: [16, 12] });
 * room.toCell(engine.players.local.character.position);            // [3, 5]
 * room.check('table', [3, 5]).code;                // null or a reason: 'occupied' 'outOfBounds' 'notFlat' 'wrongGround' or a layer reason ...
 * engine.ops.run('grid.place', { grid: 'room', item: 'table', cell: [3, 5] });
 * engine.ops.run('grid.place', { grid: 'room', item: 'rug', cell: [3, 5] });   // rug: occupy 'floor', so it shares the table's cell
 * @experimental
 */
export class Grid {
  /** @internal */
  constructor(engine, owner, name, opts) {
    /** @internal */ this.engine = engine;
    /** @internal */ this._owner = owner;
    /** Grid name (the `grid` arg of the grid.* ops) @type {string} */
    this.name = name;
    const [cw, cd] = Array.isArray(opts.cell) ? opts.cell : [opts.cell ?? 1, opts.cell ?? 1];
    /** Cell width along x (meters) @type {number} */
    this.cell = cw;
    /** 'xz' = lying on the ground (default); 'xy' = standing like a wall, i along +x and j up along +y @task Side-scroller or top-down grid plane @recipe 16-world.md §13 @type {'xz' | 'xy'} */
    this.plane = opts.plane ?? 'xz';
    /** @internal the second axis name of the plane */ this._v = { xy: 'y', xz: 'z' }[this.plane];
    /** Cell size along the plane's second axis (z on xz, y on xy): cell unless grids.add({ cell: [width, depth] }); an oblique view wants width / sin(camera pitch) @task Oblique pixel view of a tile map @recipe 16-world.md §13 @type {number} */
    this.cellDepth = cd;
    const [ox, ov] = (this.plane === 'xy' ? planarXY : planar)(opts.origin ?? [0, 0]);
    /** World position of the min corner of cell [0, 0]: { x, z } on xz, { x, y } on xy @type {{ x: number, z?: number, y?: number }} */
    this.origin = { x: ox, [this._v]: ov };
    /** Cell count [width, depth]; null = unbounded @type {[number, number] | null} */
    this.size = opts.size ?? null;
    /** Level name this grid belongs to (null = everywhere); its tiles show only while engine.world.zone matches @type {string | null} */
    this.zone = opts.zone ?? null;
    /** Max height difference (m) allowed under a footprint before check() says 'notFlat' @type {number} */
    this.flat = opts.flat ?? 0.5;
    /** Height of level 0 (m); null = the ground under each cell (engine.ground.height) @type {number | null} */
    this.y = opts.y ?? null;
    /** Height of one level (m): level n stands at (y or the ground) + n * levelHeight @type {number} */
    this.levelHeight = opts.levelHeight ?? 3;
    /** @internal { toCell(x, z) => [i, j], center([i, j]) => [x, z] }: the one place cell <-> world math lives */
    /** @internal Only custom grids need a world-to-cell frame for walls. */ this._customMapping = !!opts.mapping;
    this._map = opts.mapping ?? {
      toCell: (x, v) => [Math.floor((x - this.origin.x) / this.cell), Math.floor((v - this.origin[this._v]) / this.cellDepth)],
      center: ([i, j]) => [this.origin.x + (i + 0.5) * this.cell, this.origin[this._v] + (j + 0.5) * this.cellDepth],
    };
    /** @internal occKey(occupy, level, i, j) -> world record id */ this._occ = new Map();
    /** @internal name -> Layer */ this._layers = new Map();
    /** Tile sets of this grid (hand-written with grids.add({ tilesets }), or from the Tiled file); a layer cell { tile: gid } picks one by gid @task Tile sets of a tile map @recipe 16-world.md §13 @type {readonly import('./tileset.js').Tileset[]} */
    this.tilesets = Object.freeze(opts.tilesets ? makeTilesets(`grids.add('${name}')`, opts.tilesets) : []);
    /** Objects of the Tiled object layers, read only: { id, name, type, layer, shape, x, y, w, h, props } with x, y the min corner in world units of the plane (y is z on xz) @task Tiled object layer markers @recipe 16-world.md §13 @type {readonly any[]} */
    this.objects = Object.freeze(opts.objects ?? []);
    /** Image layers of the Tiled file, drawn as one quad each: { name, mesh, parallax } (mesh.material can be swapped; parallax is the parallax() handle, null without a factor or until the camera is orthographic) @task Tiled image layer, parallax background @recipe 16-world.md §13 @type {readonly { name: string, mesh: import('three/webgpu').Mesh, parallax: { factor: [number, number], remove(): void } | null }[]} */
    this.images = Object.freeze([]);
    /** @internal where the camera stands for parallax layers to show at their own place (Tiled's parallax origin); null = the world origin */ this._parallaxOrigin = opts.parallaxOrigin ?? null;
    /** @internal url of the .tmj this grid was loaded from */ this._from = opts.from ?? null;
    /** @internal run on remove(): whoever hooked this grid up (drawing, collision, rays) takes its part back @type {(() => void)[]} */ this._cleanups = [];
    /** @internal the ray provider and collision field of the grid's cells, made with its first layer (cells.js hookCells); null before @type {{ sync(): void } | null} */ this._solidHook = null;
    /** @internal */ this._dead = false;
  }
  /**
   * World extent of the grid (null when it has no size), for the pixelSnap.bounds option of a camera rig: minX / maxX, and minZ / maxZ on xz or minY / maxY on xy
   * @task World extent of a tile map for the camera
   * @recipe 16-world.md §13
   * @returns {import('../../types/pixel').PixelBounds | null}
   */
  get bounds() {
    if (!this.size) return null;
    const [w, d] = this.size, x = this.origin.x, v = this.origin[this._v], X = x + w * this.cell, V = v + d * this.cellDepth;
    return this.plane === 'xy' ? { minX: x, maxX: X, minY: v, maxY: V, minZ: 0, maxZ: 0 } : { minX: x, maxX: X, minZ: v, maxZ: V };
  }
  /**
   * Take the grid away: its tiles, collision and ray hooks go, and it is no longer found by name. Placed world records keep their grid field (they take no cells
   * until a grid of that name exists again). The player's changes to its layers stay in the grids save, so a grid added again under the same name has them
   * @example map.remove(); await engine.grids.loadTiled('level', 'content/levels/level2.tmj')
   * @task Unload a tile map, change level
   * @recipe 16-world.md §13
   * @returns {void}
   */
  remove() { this._owner._removeGrid(this); }

  /**
   * World position (Vector3 / object / [x, z] / [x, y, z] / (x, z)) -> cell [i, j]
   * @example room.toCell(engine.players.local.character.position)
   * @param {any} x
   * @param {number} [z]
   * @returns {[number, number]}
   */
  toCell(x, z) {
    if (typeof x === 'object') [x, z] = (this.plane === 'xy' ? planarXY : planar)(x);
    return this._map.toCell(x, z);
  }
  /**
   * Center of a footprint in world space; y is the level's height (grid y, else the ground under it, plus level * levelHeight). Without size it is the
   * center of one cell
   * @example obj.position.copy(room.toWorld([3, 5]))
   * @example room.toWorld([3, 5], [1, 1], 0, 1)   // the same cell one storey up
   * @param {[number, number]} cell
   * @param {[number, number]} [size]
   * @param {number} [rotation]  quarter turns
   * @param {number} [level]  storey, default 0
   * @returns {{ x: number, y: number, z: number }}
   */
  toWorld(cell, size = [1, 1], rotation = 0, level = 0) {
    const p = this._anchor(cell, size, rotation, level);
    if (!Number.isFinite(p.y)) p.y = level * this.levelHeight;   // a rejected cell still needs a drawable preview
    return p;
  }
  /** @internal The actual placement point, before any visual fallback. */
  _anchor(cell, size, rotation, level) {
    const [w, d] = rotation & 1 ? [size[1], size[0]] : size;
    // the middle of the first and last cell's centers: the footprint center for the square lattice, a sane anchor for a replaced mapping
    const [ax, az] = this._map.center(cell), [bx, bz] = this._map.center([cell[0] + w - 1, cell[1] + d - 1]);
    const x = (ax + bx) / 2, z = (az + bz) / 2;
    if (this.plane === 'xy') return { x, y: z, z: 0 };   // a wall grid has no ground and no storeys
    const y = this.y ?? this.engine.ground.height(x, z);
    return { x, y: y + level * this.levelHeight, z };
  }
  /**
   * Snap a world position to the center of the cell it is in
   * @example mesh.position.copy(room.snap(hit.point))
   * @param {any} pos
   * @returns {{ x: number, y: number, z: number }}
   */
  snap(pos) { return this.toWorld(this.toCell(pos)); }
  /**
   * Is the cell inside the grid bounds (always true for an unbounded grid)
   * @param {[number, number]} cell
   * @returns {boolean}
   */
  inside([i, j]) { return !this.size || (i >= 0 && j >= 0 && i < this.size[0] && j < this.size[1]); }
  /**
   * Cells covered by a footprint anchored at cell (min corner)
   * @example room.footprint([2, 2], [2, 1], 1)   // [[2,2],[2,3]]: a 2x1 bench turned a quarter covers two cells along z
   * @param {[number, number]} cell
   * @param {[number, number]} [size]
   * @param {number} [rotation]  quarter turns
   * @returns {[number, number][]}
   */
  footprint(cell, size = [1, 1], rotation = 0) {
    const [w, d] = rotation & 1 ? [size[1], size[0]] : size, out = [];
    for (let a = 0; a < w; a++) for (let b = 0; b < d; b++) out.push([cell[0] + a, cell[1] + b]);
    return out;
  }
  /**
   * Id of the world record occupying a cell in one occupancy layer and level, or null. Without occupy: the 'main' layer
   * @example engine.world.get(room.at([3, 5]))                      // the table there
   * @example room.at([3, 5], { occupy: 'floor', level: 1 })         // the rug on that cell upstairs
   * @param {[number, number]} cell
   * @param {{ occupy?: string, level?: number }} [opts]
   * @returns {string | null}
   */
  at([i, j], { occupy = MAIN, level = 0 } = {}) { return this._occ.get(occKey(occupy, level, i, j)) ?? null; }
  /**
   * Everything on a cell at one level, by occupancy layer: { floor: 'rec1', main: 'rec2' } ({} when empty)
   * @example room.stack([3, 5])
   * @param {[number, number]} cell
   * @param {{ level?: number }} [opts]
   * @returns {Record<string, string>}
   */
  stack([i, j], { level = 0 } = {}) {
    const out = {}, tail = `|${level}|${i},${j}`;
    for (const [k, id] of this._occ) if (k.endsWith(tail)) out[k.slice(0, k.length - tail.length)] = id;
    return out;
  }
  /**
   * Ids of the records occupying any cell of an area in one occupancy layer and level (each once)
   * @example room.area([0, 0], [4, 4])
   * @param {[number, number]} cell  min corner
   * @param {[number, number]} [size]
   * @param {{ occupy?: string, level?: number }} [opts]
   * @returns {string[]}
   */
  area(cell, size = [1, 1], opts) {
    const ids = new Set();
    for (const c of this.footprint(cell, size)) { const id = this.at(c, opts); if (id) ids.add(id); }
    return [...ids];
  }
  /**
   * Can this go here? { code: null } when it fits, else { code, cell, by?, text? }: code is outOfBounds, occupied (by: the occupying record id), wrongGround, not<Field> (a layer rule such as notPowered), notFlat, or the item's own can reason.
   * what is an item name registered with engine.grids.define, a size [w, d], or an inline rule { size, occupy, ground, layer, flat, can }.
   * Occupied means taken in the item's own occupancy layer at that level: a 'floor' tile does not block a 'main' table. engine.explain reads the details.
   * @example room.check('table', [3, 5]).code                  // 'occupied' when another table stands there, null over a rug
   * @example field.check('tower', [3, 5]).code                 // 'notBuildable' until the zone layer marks the cell buildable
   * @example room.check([2, 1], [0, 0], { rotation: 1 })       // only bounds, occupancy and flatness
   * @param {string | [number, number] | GridRule} what
   * @param {[number, number]} cell
   * @param {{ rotation?: number, ignore?: string, level?: number }} [opts]  ignore: a record id to skip (moving a thing over its own cells); level: storey
   * @returns {{ code: string | null, cell?: [number, number], by?: string, text?: string }}
   */
  check(what, cell, { rotation = 0, ignore, level = 0 } = {}) {
    const rule = this._owner._rule(what), e = this.engine, cells = this.footprint(cell, rule.size, rotation), occupy = rule.occupy ?? MAIN;
    for (const c of cells) if (!this.inside(c)) return { code: 'outOfBounds', cell: c };
    for (const c of cells) { const by = this.at(c, { occupy, level }); if (by && by !== ignore) return { code: 'occupied', cell: c, by }; }
    // ground type and flatness are about the terrain: only level 0 on a grid that follows the ground stands on it
    const onGround = this.plane === 'xz' && level === 0 && this.y == null;
    if (this.plane === 'xz' && this.y == null && (!onGround || cells.length > 1)
      && !Number.isFinite(this._anchor(cell, rule.size, rotation, level).y)) {
      return { code: 'wrongGround', cell, text: 'no ground under the footprint center' };
    }
    const ground = rule.ground == null || !onGround ? null : [].concat(rule.ground);
    const flat = rule.flat ?? this.flat;
    let lo = Infinity, hi = -Infinity;
    for (const c of cells) {
      if (onGround) {
        const [x, z] = this._map.center(c);
        const h = e.ground.height(x, z);
        if (!Number.isFinite(h)) return { code: 'wrongGround', cell: c, text: 'no ground under this cell' };
        if (ground) {
          const type = e.ground.type(x, z);
          if (!ground.includes(type)) return { code: 'wrongGround', cell: c, text: `ground is ${type}, needs ${ground.join(' / ')}` };
        }
        lo = Math.min(lo, h); hi = Math.max(hi, h);
      }
      for (const [layer, field] of Object.entries(rule.layer ?? {})) {
        if (!this._layers.get(layer)?.get(c)?.[field]) return { code: 'not' + cap(field), cell: c, text: `layer ${layer} has no ${field} here` };
      }
    }
    if (flat < Infinity && onGround) {
      const hx = this.cell / 2, hz = this.cellDepth / 2;
      for (const c of cells) {
        const [x, z] = this._map.center(c);
        for (const [dx, dz] of FLAT_CORNERS) {
          const h = e.ground.height(x + dx * hx, z + dz * hz);
          if (!Number.isFinite(h)) return { code: 'wrongGround', cell: c, text: 'no ground under a cell corner' };
          lo = Math.min(lo, h); hi = Math.max(hi, h);
        }
      }
      if (hi - lo > flat) return { code: 'notFlat', text: `height varies ${(hi - lo).toFixed(2)} m, allowed ${flat}` };
    }
    const own = rule.can?.(e, { grid: this, cell, rotation, cells, level });
    if (own != null && own !== true) return { code: String(own) };
    return { code: null };
  }
  /**
   * A named per-cell data layer on this grid (created on first use): buildable zones, paint, ownership, power, soil, anything plain.
   * Writes go through ops like other saved gameplay state; the data is saved with the game (only non-empty cells).
   * @example const zone = field.layer('zone');   // in an op: zone.set([3, 5], { buildable: true })
   * @example room.layer('paint', { tiles: false })   // no tile visuals for this layer
   * @param {string} name
   * @param {import('./Layer.js').LayerOptions} [opts]  only read on creation
   * @returns {Layer}
   */
  layer(name, opts) {
    if (this._dead) throw codedError('grids-misuse', `grid '${this.name}' was removed; add it again (engine.grids.add / loadTiled) before using its layers`);
    let l = this._layers.get(name);
    if (l && opts) checkLayerOpts(this.plane, `grid '${this.name}'.layer('${name}')`, opts);
    if (!l) { l = new Layer(this, name, opts); this._layers.set(name, l); this._owner._layerAdded(l); }
    else if (opts && l._byContent) { l.opts = opts; this._owner._retile(l); }   // made early for content/grids.js cells: the game's first opts still count
    if (opts) l._byContent = false;
    return l;
  }
  /**
   * Does the cell block: a layer with solid: true holds it, or its tile has the property solid. The one answer that characters (collision), rays and sweep all read
   * @example if (map.solid(map.toCell(bullet.position))) bullet.remove();
   * @task Is a tile map cell a wall
   * @recipe 16-world.md §13
   * @param {[number, number]} cell
   * @returns {boolean}
   */
  solid(cell) { return flagged(this, cell, 'solid') != null; }
  /**
   * Is the cell a platform you can stand on but jump up through (layer option oneWay, or the tile property oneWay); solid wins when both are set
   * @param {[number, number]} cell
   * @returns {boolean}
   */
  oneWay(cell) { return !this.solid(cell) && flagged(this, cell, 'oneWay') != null; }
  /**
   * Move a box through the solid cells: along the first axis of the plane, then the second, stopped at the first solid cell it would enter (it never skips a thin wall,
   * however far it moves). To slide along a wall, call it with the full move and keep going with the axis that was not stopped. hit* is the direction that was stopped, 0 when free;
   * hitY -1 means it landed (grounded). oneWay cells stop only a box moving down that started above them.
   * @example const r = map.sweep({ x: p.x, y: p.y, w: 0.8, h: 1.6 }, vx * dt, vy * dt); p.x = r.x; p.y = r.y; if (r.hitY === -1) vy = 0;
   * @task Platformer or top-down movement against tiles
   * @recipe 16-world.md §13
   * @param {{ x: number, y: number, w: number, h: number }} box  centre and full size in the plane's axes (y is z on an xz grid)
   * @param {number} dx
   * @param {number} dy
   * @returns {{ x: number, y: number, hitX: -1 | 0 | 1, hitY: -1 | 0 | 1 }}
   */
  sweep(box, dx, dy) { return sweep(this, box, dx, dy); }
  /** Layers created so far @returns {Layer[]} */
  get layers() { return [...this._layers.values()]; }
  /** Number of occupied cells @returns {number} */
  get occupied() { return this._occ.size; }
}

/**
 * Placement rule: what engine.grids.define registers, or an inline rule for check()
 * @typedef {{ size?: [number, number], kind?: string, occupy?: string, ground?: string | string[], layer?: Record<string, string>, flat?: number,
 *   fields?: Record<string, any>, can?: (e: any, info: { grid: Grid, cell: [number, number], rotation: number, cells: [number, number][], level: number }) => true | string }} GridRule
 */
