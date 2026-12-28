// grids() module: placement grids. Anything placed on cells (furniture, building, towers, crops, tactics tiles); installed as engine.grids, free when not installed.
//   engine.use(world(), grids());
//   const room = engine.grids.add('room', { cell: 1, origin: [0, 0], size: [16, 12] });
//   engine.grids.define('rug', { occupy: 'floor' }); engine.grids.define('table', { size: [2, 1] });   // a table may stand on a rug
//   engine.ops.run('grid.place', { grid: 'room', item: 'table', cell: [3, 5], level: 1 });           // upstairs
// Where state lives (nothing is stored twice):
//   placed things  -> world records with a `grid` field (saved by world); occupancy is an index rebuilt from them (world:add / change / remove / load)
//   per-cell layers -> Layer maps, saved here under the save key 'grids' (version 2) as a per-cell diff against the authored cells (Layer.js)
// Tile maps: a grid can carry tile sets and tile layers (cells { tile: gid }); grids.loadTiled reads a Tiled .tmj into one (tiled.js, tileset.js); tileDraw.js draws the layers. The authored
//   cells are the layer baseline, so the save keeps only what the player changed, also across grid.remove() (the diff waits in _loaded for the next grid of that name).
// Picture: grids({ ok, bad, previewOpacity, previewHeight, tiles, tileLift }) for the plain values, pv.material and layer.material for the three.js materials.
// The index is the "don't go around it" check: in dev a record's grid field is frozen (editing it in place throws), writes outside ops
// trigger the ops guard, and a record whose footprint overlaps another one is reported with the fix.
import { Grid, MAIN, occKey, planar } from './Grid.js';
import { fetchTiledJson, parseTiledMap } from './tiled.js';
import { locateGid, splitGid } from './tileset.js';
import { hookCells, flagText, isUpright, stack } from './cells.js';
import { layerTiles } from './tiles.js';
import { freeTilesets, drawImageLayer } from './tileDraw.js';
import { checkLayerOpts } from './Layer.js';
import { makePreview } from './preview.js';
import { defineGridOps, placed } from './ops.js';

/** Grids save part: version 1 stored every cell of a layer whole ([[i, j, data]]); version 2 stores a diff against the authored cells (Layer.js) */
const GRIDS_MIGRATE = { 1: d => Object.fromEntries(Object.entries(d || {}).map(([g, ls]) => [g, Object.fromEntries(Object.entries(ls || {}).map(([n, rows]) => [n, { set: rows, whole: true }]))])) };
import { closest, DEV, warnOnce, fmt, BASE_URL } from '../../core/base/validate.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { failure } from '../../core/ops/opsFail.js';
import { STRINGS as TEXT } from './strings.js';
import { codedError, coded } from '../../core/base/errorHints.js';
import { isPlainObject } from '../../core/base/util.js';
import { refuseSave } from '../../core/base/saveValues.js';

const STRINGS = {
  dup: "grids.add('{name}'): a grid with this name exists",
  noGrid: "grid '{name}': no such grid{hint}. Grids: {list}",
  noItem: "grid item '{name}' is not defined{hint}: engine.grids.define('{name}', { size: [1, 1] }). Defined: {list}",
  orphan: "[engine] grid '{grid}': {id} is a '{item}', which this content no longer defines; it is kept in the save but takes no cells. Define '{item}' again (engine.grids.define) to bring it back, or remove it with engine.ops.run('grid.remove', { id })",
  overlap: "[engine] grid '{grid}': {id} overlaps {other} at cell {cell}; the cell stays with {other}. Place things with engine.ops.run('grid.place', ...) / 'grid.move', which check can() first",
};
const hint = (n, list) => { const c = closest(n, list); return c ? ` (did you mean '${c}'?)` : ''; };
const freeze = p => { Object.freeze(p.cell); Object.freeze(p.size); return Object.freeze(p); };

/**
 * engine.grids: every placement grid, the item rules, previews and the occupancy index
 * @example
 * const shop = engine.grids.add('shop', { cell: 1, origin: [0, 0], size: [16, 12] });
 * engine.grids.define('shelf', { size: [2, 1], kind: 'furniture', fields: { model: 'shelf' } });
 * engine.ops.run('grid.place', { grid: 'shop', item: 'shelf', cell: [4, 4], rotation: 1 });
 * @experimental
 */
export class Grids {
  /**
   * @internal
   * @param {any} e
   * @param {GridsOptions} o
   */
  constructor(e, o) {
    /** @internal */ this.engine = e;
    /** Preview color where it can be placed, read when a preview is made @type {any} @internal */ this.ok = o.ok;
    /** Preview color where it cannot be placed, read when a preview is made @type {any} @internal */ this.bad = o.bad;
    /** Opacity of the preview box, read when a preview is made @internal */ this.previewOpacity = o.previewOpacity;
    /** Height of the preview box (meters), read when a preview is made @internal */ this.previewHeight = o.previewHeight;
    /** Tile colors by layer name, { layer: { field: color } } (first truthy field of a cell wins), read when a layer is made @type {Record<string, Record<string, any>>} @internal */ this.tiles = o.tiles;
    /** Height of tiles above the ground (meters), read when a layer is made @internal */ this.tileLift = o.tileLift;
    /** @internal */ this._grids = new Map();
    /** @internal */ this._defs = new Map();
    /** @internal id -> { g, keys } */ this._byId = new Map();
    /** @internal */ this._tiles = new Map();
    /** @internal */ this._previews = new Set();
    /** @internal layer data from a save, for layers created after the load */ this._loaded = null;
  }
  /** @internal A failed content load takes its grids back (core/base/sections.js undo): the function that does it @returns {() => void} */
  undoPoint() {
    // The grids section only adds missing names. Undo releases those instances without saving their edits.
    const previous = new Set(this._grids.values());
    return () => {
      for (const g of this._grids.values()) if (!previous.has(g)) this._release(g);
      this._rebuild();
    };
  }
  /**
   * Create a grid. cell: edge length (m, default 1), or [width, depth] for rectangular cells (an oblique view: depth = width / sin(camera pitch) shows square art square); origin: world [x, z] of the min corner of cell [0, 0]; size: [cells wide, cells deep] (omit = unbounded);
   * zone: level name (tiles only show there); flat: max height difference under a footprint (m, default 0.5);
   * y: height of level 0 (m; default the ground under each cell), levelHeight: meters per level (default 3; level n is at y + n * levelHeight);
   * mapping: { toCell(x, z) => [i, j], center([i, j]) => [x, z] } replaces the square cell <-> world math (one place: toCell, toWorld, tiles, flatness);
   * layers: authored cells { zone: [[i, j, { buildable: true }], ...] } (content/grids.js): the baseline a save diffs against, so a save keeps only changed cells;
   * plane: 'xz' (default, lying on the ground) or 'xy' (standing, a side-scroller: i along +x, j up; origin is [x, y]); tilesets: tile sets for tile layers
   * ({ name, texture, tileWidth, tileHeight, columns, count?, props?, animation? }; a layer cell { tile: gid } picks a tile)
   * @example const room = engine.grids.add('room', { cell: 0.5, origin: [-3, -3], size: [12, 12], zone: 'house' })
   * @example const tower = engine.grids.add('tower', { cell: 1, origin: [0, 0], size: [8, 8], y: 0.1, levelHeight: 3.2 })   // three floors of one building
   * @param {string} name
   * @param {{ cell?: number | [number, number], origin?: any, size?: [number, number], zone?: string, flat?: number, y?: number, levelHeight?: number,
   *   plane?: 'xz' | 'xy', tilesets?: import('./tileset.js').TilesetDef[],
   *   mapping?: { toCell(x: number, z: number): [number, number], center(cell: [number, number]): [number, number] },
   *   layers?: Record<string, [number, number, Record<string, any>][]> }} [opts]
   * @returns {Grid}
   */
  add(name, opts = {}) {
    readParams(`grids.add('${name}')`, keysSchema(['cell', 'origin', 'size', 'zone', 'flat', 'y', 'levelHeight', 'mapping', 'layers', 'plane', 'tilesets']), opts);
    return this._make(name, opts);
  }
  /** @internal grids.add after the option check; loadTiled adds objects and from */
  _make(name, opts) {
    if (opts.plane != null && opts.plane !== 'xz' && opts.plane !== 'xy') throw codedError('grids-misuse', `grids.add('${name}'): plane is 'xz' (lying on the ground) or 'xy' (standing, side view); got ${JSON.stringify(opts.plane)}`);
    const m = opts.mapping;
    if (m && !(typeof m.toCell === 'function' && typeof m.center === 'function')) throw codedError('grids-misuse', `grids.add('${name}'): mapping needs both toCell(x, z) => [i, j] and center([i, j]) => [x, z]`, TypeError);
    if (this._grids.has(name)) throw codedError('grids-misuse', fmt(STRINGS.dup, { name }));
    // a cell of 0 or NaN turns every position into cell NaN: placed things collide with nothing and every later lookup misses
    const { cell = 1, origin = [0, 0], size = null } = opts, whole = n => Number.isSafeInteger(n) && n > 0;
    if (!goodCell(cell) || ![].concat(opts.plane === 'xy' ? [origin[0], origin[1]] : planar(origin)).every(Number.isFinite) || !(size === null || (Array.isArray(size) && size.length === 2 && size.every(whole))))
      throw codedError('grids-misuse', `grids.add('${name}'): cell must be a number > 0 or [width, depth] of them, origin finite and size [width, depth] whole numbers > 0 or left out; got ${JSON.stringify({ cell, origin, size })}`);
    const g = new Grid(this.engine, this, name, opts);
    this._grids.set(name, g);
    for (const [ln, rows] of Object.entries(opts.layers ?? {})) { const l = g.layer(ln); l._byContent = true; l._setBase(rows); }
    this._rebuild();   // records placed on it before it existed (content, a loaded save) now count
    return g;
  }
  /**
   * Read a Tiled map (.tmj JSON, tile sets embedded or .tsj) into a new grid: one tile layer per Tiled tile layer (cells { tile: gid }, authored, so a save
   * keeps only what the player changed), grid.tilesets, grid.objects (object layers), size = the map. Rows are flipped: Tiled counts down from the top,
   * cell j counts up. cell: world size of one tile (default 1), or [width, depth] as in grids.add; origin: plane position of the map's bottom-left corner (default [0, 0]), which must be a
   * multiple of cell / tileWidth (a pixel of the picture), else it throws with the nearest valid value; plane: 'xz' (default) or 'xy'.
   * On xz the map reads as in Tiled for a camera looking from +z toward -z: row 0 lies farthest (smallest z), one row is cellDepth deep.
   * Layers get depth 0.01 * cell * their order (toward the camera). Layer property solid: true marks a layer; upright: 'edge' | 'center' stands its cells (xz);
   * parallaxx / parallaxy hand the layer to threedog/pixel parallax(); image layers become grid.images. Tile properties stay in grid.tilesets.
   * .tmx / .tsx (XML) are refused: Tiled > File > Export As > JSON. Unsupported parts (tile collision shapes, tile layer offsets) warn once.
   * @example const level = await engine.grids.loadTiled('level', '/content/levels/level1.tmj', { plane: 'xy' });
   * @example engine.grids.get('level')?.remove(); await engine.grids.loadTiled('level', '/content/levels/level2.tmj', { plane: 'xy' });   // change level
   * @task Tile map, load a Tiled level
   * @recipe 16-world.md §13
   * @param {string} name
   * @param {string} url  a url, or '/path' under the game's public folder
   * @example const town = await engine.grids.loadTiled('town', '/content/levels/town.tmj', { cell: [1, 1 / Math.sin(PITCH)] });   // camera at PITCH below the horizon: square art stays square
   * @param {{ cell?: number | [number, number], origin?: [number, number], plane?: 'xz' | 'xy', zone?: string }} [opts]
   * @returns {Promise<Grid>}
   */
  async loadTiled(name, url, opts = {}) {
    readParams(`grids.loadTiled('${name}')`, keysSchema(['cell', 'origin', 'plane', 'zone']), opts);
    if (this._grids.has(name)) throw codedError('grids-misuse', fmt(STRINGS.dup, { name }));
    const { cell: size = 1, origin = [0, 0], plane = 'xz', zone } = opts;
    const [cell, depth] = Array.isArray(size) ? size : [size, size];
    if (!goodCell(size) || !Array.isArray(origin) || origin.length !== 2 || !origin.every(Number.isFinite)) throw codedError('grids-misuse', `grids.loadTiled('${name}'): cell must be a number > 0 or [width, depth] of them, and origin [x, ${{ xy: 'y' }[plane] ?? 'z'}], got ${JSON.stringify({ cell: size, origin })}`);
    const abs = new URL(/^[a-z][a-z\d+.-]*:/i.test(url) ? url : url.startsWith('/') ? BASE_URL + url.slice(1) : url, this.engine.host.href()).href;
    const map = await fetchTiledJson(abs, 'map', this.engine.host.fetch);
    // the camera's pixelSnap puts the world origin on a pixel line, so a map whose own lines sit elsewhere would shimmer against it
    // along the second axis a pixel of the art is depth / tile width (rectangular cells stretch square tiles, they do not change the art)
    const step = cell / (map?.tilewidth || 1), steps = [step, step * depth / cell];
    const bad = origin.find((o, k) => Math.abs(o / steps[k] - Math.round(o / steps[k])) > 1e-6);
    if (bad !== undefined) throw codedError('grids-misuse', `grids.loadTiled('${name}'): origin ${JSON.stringify(origin)} is not a whole number of pixels (one pixel is ${steps.map(v => +v.toPrecision(12)).join(' x ')} m: cell ${JSON.stringify(size)} / tile width ${map.tilewidth}). Nearest valid: ${JSON.stringify(origin.map((o, k) => +(Math.round(o / steps[k]) * steps[k]).toPrecision(12)))}`);
    const warn = msg => DEV && warnOnce(coded('grid-tiled', `[engine] grids.loadTiled('${name}') ${abs}: ${msg}`));
    const d = await parseTiledMap(map, { url: abs, cell, depth, plane, origin, loadTileset: u => fetchTiledJson(u, 'tile set', this.engine.host.fetch), warn });
    // every layer's options are checked before the grid exists, so a refused map leaves nothing behind
    const layerOpts = d.layers.map(L => ({ tiles: L.hidden ? false : { depth: +(L.order * cell * 0.01).toPrecision(12), ...(L.upright && { upright: L.upright }), ...(L.parallax && { parallax: L.parallax }) }, solid: L.solid, props: L.props }));
    d.layers.forEach((L, n) => checkLayerOpts(plane, `grids.loadTiled('${name}') layer '${L.name}'`, layerOpts[n]));
    if (this._grids.has(name)) throw codedError('grids-misuse', fmt(STRINGS.dup, { name }));   // added while the file loaded
    const [px, pv] = d.parallaxOrigin, parallaxOrigin = plane === 'xy' ? { x: px, y: pv, z: 0 } : { x: px, y: 0, z: pv };
    const g = this._make(name, { cell: size, origin, plane, zone, size: d.size, tilesets: d.tilesets, objects: d.objects, from: url, parallaxOrigin });
    d.layers.forEach((L, n) => g.layer(L.name, layerOpts[n])._setBase(L.rows));
    const drawn = d.images.map(im => drawImageLayer(this.engine, g, im, step));
    g.images = Object.freeze(drawn.map(x => x.entry));
    g._imageDraws = drawn;
    g._cleanups.push(() => { for (const x of drawn) x.dispose(); });
    return g;
  }
  /**
   * A grid by name, or undefined when there is none
   * @param {string} name
   * @returns {Grid | undefined}
   */
  get(name) { return this._grids.get(name); }
  /** @internal A grid by name; throws with the names that exist */
  _must(name) {
    const g = this._grids.get(name);
    if (!g) throw codedError('grids-misuse', fmt(STRINGS.noGrid, { name, hint: hint(name, [...this._grids.keys()]), list: [...this._grids.keys()].join(', ') || 'none' }));
    return g;
  }
  /**
   * @internal The record a placement makes (kind + fields), the same math as the grid.place op; content uses it for pre-placed grid items (props entries with grid)
   * @param {string} grid @param {string} item @param {[number, number]} cell @param {number} rotation @param {number} [level]
   */
  placement(grid, item, cell, rotation, level = 0) {
    const g = this._must(grid), rule = this._rule(item);
    return { kind: rule.kind ?? item, fields: { ...structuredClone(rule.fields ?? {}), ...placed(g, rule, item, cell, rotation, level) } };
  }
  /** All grids (a new array) @returns {Grid[]} */
  list() { return [...this._grids.values()]; }
  /**
   * Register what can be placed and its rules. size [w, d] in cells (default [1, 1]); kind of the world record (default the item name);
   * occupy: the occupancy layer it takes (default 'main'): things in different layers share a cell ('floor' tile, 'main' table, 'wall' lamp), two in one
   * layer do not; ground: allowed engine.ground.type values; layer: { layerName: field } that must be truthy on every cell (reason 'not' + Field, e.g.
   * notBuildable); flat: max height difference (overrides the grid's); fields: copied into the record; can(e, { grid, cell, rotation, cells, level }): your own rule
   * @example engine.grids.define('tower', { size: [2, 2], layer: { zone: 'buildable' }, fields: { range: 6 } })   // tower defense
   * @example engine.grids.define('tile', { occupy: 'floor' }); engine.grids.define('sofa', { size: [2, 1] })        // a sofa stands on a tile
   * @example engine.grids.define('shed', { size: [3, 2], ground: ['grass', 'dirt'], flat: 0.2 })
   * @param {string} name
   * @param {import('./Grid.js').GridRule} rule
   * @returns {{ name: string, remove(): void }} remove() takes the rule out again
   */
  define(name, rule) {
    readParams(`grids.define('${name}')`, keysSchema(['size', 'kind', 'occupy', 'ground', 'layer', 'flat', 'fields', 'can']), rule);
    const def = { size: [1, 1], ...rule };
    this._defs.set(name, def);
    // the occupancy layer is derived from rules (_ruleOf), so changing a placed item's rule must rebuild the index, or at() and check() disagree again
    if (this._byId.size) this._rebuild();
    return {
      name,
      remove: () => {
        if (this._defs.get(name) !== def) return;   // defined again: that rule is someone else's
        this._defs.delete(name);
        if (this._byId.size) this._rebuild();
      },
    };
  }
  /** @internal a placed record's rule: its item's current rule when that item is defined, else the record's own size / occupy (inline rules, items this content no longer has) */
  _ruleOf(p) {
    return (p.item && this._defs.get(p.item)) || { size: p.size, occupy: p.occupy };
  }
  /** @internal item name / size / inline rule -> rule */
  _rule(what) {
    if (typeof what === 'string') {
      const r = this._defs.get(what);
      if (!r) throw codedError('grids-misuse', fmt(STRINGS.noItem, { name: what, hint: hint(what, [...this._defs.keys()]), list: [...this._defs.keys()].join(', ') || 'none' }));
      return r;
    }
    return Array.isArray(what) ? { size: what } : { size: [1, 1], ...what };
  }
  /**
   * Show where an item would go: the target cell under the pointer ('pointer', default), in front of the player ('front') or from your
   * function, turned by the input action rotate (default name 'rotate'; the game binds it, e.g. presets.bindings.gridRotate; the engine binds no key itself), light when can() passes, dark otherwise (neutral tool colors; grids({ ok, bad }) override them).
   * draw: false = no visual; (engine) => ({ update(view), hide(), dispose() }) = your own; pv.material is the default box's three.js material. With draw: false it reads null and cannot be set. place() runs grid.place with what is shown
   * @example engine.input.bind({ place: ['Mouse0'], ...presets.bindings.gridRotate });   // the game's own bindings
   *   const pv = engine.grids.preview({ grid: 'field', item: 'tower' });
   *   engine.onFrame(() => { if (engine.input.pressed('place')) { const r = pv.place(); if (!r.ok) toast(engine, engine.i18n.t('grid.' + r.code)); } });
   * @param {{ grid: string, item: string, from?: 'pointer' | 'front' | ((e: any) => any), rotate?: string | false, rotation?: number, draw?: false | ((e: any) => any) }} opts
   * @returns {{ material: import('three').Material | null, cell: [number, number] | null, rotation: number, ok: boolean, code: string | null, rotate(n?: number): void, place(fields?: object): { ok: boolean, value?: any, code?: string }, remove(): void }}
   */
  preview(opts) {
    readParams('grids.preview()', keysSchema(['grid', 'item', 'from', 'rotate', 'rotation', 'draw']), opts);
    return makePreview(this.engine, this, opts);
  }

  /** @internal Grid.remove() */
  _removeGrid(g) {
    if (g._dead) return;
    // the player's changes to its layers wait in the loaded table: the next grid of this name takes them back (toJSON writes them too)
    const rec = (this._loaded ??= {});
    for (const l of g._layers.values()) {
      if (l._same) delete rec[g.name]?.[l.name]; else (rec[g.name] ??= {})[l.name] = l.toJSON();
    }
    if (rec[g.name] && !Object.keys(rec[g.name]).length) delete rec[g.name];
    this._release(g);
    this._rebuild();   // its placed records no longer count as occupying anything
  }
  /** @internal Release a grid independently of whether its layers should persist. */
  _release(g) {
    g._dead = true;
    this._grids.delete(g.name);
    for (const f of g._cleanups.splice(0)) f();
    for (const l of g._layers.values()) l._watch.clear();
    freeTilesets(g);
  }
  /** @internal a layer was created: load saved data waiting for it, build its tiles */
  _layerAdded(l) {
    const d = this._loaded?.[l.grid.name]?.[l.name];
    if (d) l.fromJSON(d);
    this._draw(l);
    l.grid._cleanups.push(() => this._undraw(l));
    hookCells(this.engine, this._ctx, l.grid, l);
  }
  /** @internal a layer's options changed after content created it: recompute cell flags as well as the draw */
  _retile(l) { this._undraw(l); this._draw(l); l.grid._solidHook?.changed(l, null); }
  /** @internal */
  _draw(l) { const t = layerTiles(this.engine, l, this); if (t) this._tiles.set(l, t); }
  /** @internal */
  _undraw(l) { this._tiles.get(l)?.dispose(); this._tiles.delete(l); }
  /** @internal */
  _index(rec) {
    const p = rec.grid, g = this._grids.get(p.id);
    if (DEV && !Object.isFrozen(p)) freeze(p);
    if (!g) return;
    // size and occupancy layer read the rule, not the record: grid.move's can() reads the rule too, same source on both sides, so old saves do not occupy by the old cells when content later changed an item's size / added occupy
    const keys = [], rule = this._ruleOf(p), occupy = rule.occupy ?? MAIN, level = p.level ?? 0;
    // an item this content no longer defines has no size to occupy (a named record stores none): the record stays in the save, takes no cells
    if (!rule.size) { if (DEV) warnOnce(coded('grid-orphan', fmt(STRINGS.orphan, { grid: g.name, id: rec.id, item: p.item }))); this._byId.set(rec.id, { g, keys }); return; }
    for (const [i, j] of g.footprint(p.cell, rule.size, p.rotation)) {
      const k = occKey(occupy, level, i, j), other = g._occ.get(k);
      if (other && other !== rec.id) { if (DEV) warnOnce(coded('grid-overlap', fmt(STRINGS.overlap, { grid: g.name, id: rec.id, other, cell: k }))); continue; }
      g._occ.set(k, rec.id); keys.push(k);
    }
    this._byId.set(rec.id, { g, keys });
  }
  /** @internal */
  _unindex(id) {
    const x = this._byId.get(id); if (!x) return;
    for (const k of x.keys) if (x.g._occ.get(k) === id) x.g._occ.delete(k);
    this._byId.delete(id);
  }
  /** @internal */
  _reindex(id) { this._unindex(id); const r = this.engine.world.get(id); if (r?.grid) this._index(r); }
  /** @internal whole index from world records, by id so overlaps resolve the same way every time */
  _rebuild() {
    for (const g of this._grids.values()) g._occ.clear();
    this._byId.clear();
    const recs = [...this.engine.world.records.values()].filter(r => r.grid).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const r of recs) this._index(r);
  }
  /** @internal */
  toJSON() {
    // orphans kept: a loaded diff for a grid or layer that does not exist (yet) this run is written back as it was, so nothing is lost
    const out = structuredClone(this._loaded ?? {});
    for (const g of this._grids.values()) for (const l of g._layers.values()) {
      if (l._same) { if (out[g.name]) delete out[g.name][l.name]; } else (out[g.name] ??= {})[l.name] = l.toJSON();
    }
    for (const k of Object.keys(out)) if (!Object.keys(out[k]).length) delete out[k];
    return out;
  }
  /** @internal */
  fromJSON(d) {
    if (d != null && !(isPlainObject(d) && Object.values(d).every(isPlainObject))) refuseSave('grids', 'the part', 'must be { gridName: { layerName: diff } }', d);
    this._loaded = d ?? {};
    for (const g of this._grids.values()) for (const l of g._layers.values()) l.fromJSON(this._loaded[g.name]?.[l.name]);
  }
  /** @internal one line per grid for describe() */
  _describe() {
    const out = {};
    for (const g of this._grids.values()) {
      const items = {};
      for (const [id, x] of this._byId) if (x.g === g) { const it = this.engine.world.get(id)?.grid?.item ?? 'other'; items[it] = (items[it] || 0) + 1; }
      const layers = {};
      for (const l of g._layers.values()) layers[l.name] = l.count;
      const o = { cell: g.cell, size: g.size, occupied: g.occupied, items, layers, plane: g.plane };
      if (g.cellDepth !== g.cell) o.cellDepth = g.cellDepth;
      if (g.tilesets.length) o.tilesets = Object.fromEntries(g.tilesets.map(t => [t.name, t.count]));
      const tl = {};
      const par = {};
      for (const l of g._layers.values()) {
        if (!this._tiles.get(l)?.atlas) continue;
        const t = l.opts.tiles || {};
        tl[l.name] = { cells: l.count, depth: t.depth ?? 0, solid: !!l.opts.solid, ...(t.upright && { upright: t.upright }) };
        if (t.parallax) par[l.name] = t.parallax;
      }
      for (const x of g._imageDraws ?? []) if (x.factor) par[x.entry.name] = x.factor;
      if (Object.keys(tl).length) o.tileLayers = tl;
      if (g.images.length) o.images = g.images.map(im => im.name);
      if (Object.keys(par).length) o.parallax = par;
      const drawn = [...g._layers.values()].map(l => this._tiles.get(l)?.stats?.()).filter(Boolean);
      if (drawn.length) {
        o.chunks = { total: drawn.reduce((n, d) => n + d.chunks.total, 0), visible: drawn.reduce((n, d) => n + d.chunks.visible, 0) };
        o.animated = drawn.reduce((n, d) => n + d.animated, 0);
      }
      let edited = 0;
      for (const l of g._layers.values()) { const j = l.toJSON(); edited += j.set.length + (j.clear?.length ?? 0); }
      if (edited) o.edited = edited;
      if (g._from) o.from = g._from;
      out[g.name] = o;
    }
    return out;
  }
  /** @internal engine.explain({ grid: { grid, cell } }): what each layer holds on a cell, which tile it is, authored or changed by the player */
  _explainCell(g, cell) {
    const lines = [];
    for (const l of g._layers.values()) {
      const d = l.get(cell);
      if (!d) continue;
      let what = JSON.stringify(d);
      if (typeof d.tile === 'number') {
        const f = splitGid(d.tile), at = locateGid(g.tilesets, d.tile), flips = [f.flipX && 'flipX', f.flipY && 'flipY', f.flipD && 'diagonal'].filter(Boolean).join('+');
        what = at ? `tile ${f.id} = '${at.set.name}' #${at.local}${flips ? ' ' + flips : ''}${at.set.props(at.local) ? ' props ' + JSON.stringify(at.set.props(at.local)) : ''}` : `tile ${f.id}: no tileset owns this gid (tilesets: ${g.tilesets.map(t => `${t.name} ${t.firstgid}..${t.firstgid + t.count - 1}`).join(', ') || 'none'})`;
      }
      let up = '';
      if (isUpright(l)) { const s = stack(l, cell[0], cell[1]); up = `, upright ${l.opts.tiles.upright}: ${s.height === 1 ? 'stands alone' : `cell ${s.foot - cell[1] + 1} of a stack of ${s.height}`}, foot [${cell[0]},${s.foot}]`; }
      lines.push(`  ${l.name}: ${what} (${l._edited(cell) ? 'changed by the player' : 'authored'}${up})`);
    }
    for (const flag of ['solid', 'oneWay']) { const why = flagText(g, cell, flag); if (why) lines.push(`  ${flag}: yes, ${why}`); }
    return { ok: true, text: `grid ${g.name} cell [${cell}]${g.inside(cell) ? '' : ' (outside the grid)'}:\n` + (lines.join('\n') || '  empty on every layer') };
  }
  /** @internal engine.explain({ grid: { grid, item, cell, rotation } }) */
  _explain(q) {
    const g = this.get(q?.grid);
    if (!g) return { ok: false, text: `no grid '${q?.grid}' (grids: ${[...this._grids.keys()].join(', ') || 'none'})` };
    if (q.item == null && q.cell) return this._explainCell(g, q.cell);
    const r = g.check(q.item, q.cell, { rotation: q.rotation ?? 0, level: q.level ?? 0 });
    const head = `${q.item} at ${g.name} [${q.cell}] rotation ${q.rotation ?? 0}`;
    if (!r.code) return { ok: true, text: `${head} can be placed` };
    const by = r.by ? ` by ${r.by} (${this.engine.world.get(r.by)?.grid?.item ?? this.engine.world.get(r.by)?.kind})` : '';
    return Object.assign(failure({ code: r.code, facts: { cell: r.cell ?? null, by: r.by ?? null } }), { text: `${head} cannot be placed: ${r.code}${r.cell ? ` at cell [${r.cell}]` : ''}${by}${r.text ? ` (${r.text})` : ''}` });
  }
}

// tool colors, not art: neutral defaults that still tell the two apart (light = can place, dark = cannot)
const GRID_PARAMS = {
  ok: { type: 'any', default: 0xe0e0e0, desc: 'preview color where it can be placed' },
  bad: { type: 'any', default: 0x3a3a3a, desc: 'preview color where it cannot be placed' },
  previewOpacity: { type: 'number', default: 0.45, min: 0, max: 1, desc: 'opacity of the preview box' },
  previewHeight: { type: 'number', default: 0.08, min: 0, desc: 'height of the preview box (meters)' },
  tiles: { type: 'any', default: {}, desc: 'tile colors by layer name: { layer: { field: color } }, first truthy field of a cell wins; a layer named here draws tiles' },
  tileLift: { type: 'number', default: 0.03, desc: 'height of tiles above the ground (meters)' },
};
/**
 * Options of grids().
 * @typedef {object} GridsOptions
 * @property {any} [ok] Preview color where an item can be placed (default 0xe0e0e0).
 * @property {any} [bad] Preview color where an item cannot be placed (default 0x3a3a3a).
 * @property {number} [previewOpacity] Opacity of the placement preview box (default 0.45).
 * @property {number} [previewHeight] Height of the placement preview box in meters (default 0.08).
 * @property {Record<string, Record<string, any>>} [tiles] Tile colors by layer name ({ layer: { field: color } }).
 * @property {number} [tileLift] Height of layer tiles above the ground in meters (default 0.03).
 */

/**
 * Grid placement module: installed as engine.grids. Needs world(). Adds the ops grid.place / grid.remove / grid.move and the save key 'grids' (layers).
 * Options: ok, bad, previewOpacity, previewHeight (the preview box), tiles, tileLift (layer tiles). The materials are pv.material and layer.material.
 * @example engine.use(world(), grids())
 * @example engine.use(world(), grids({ ok: 0x66dd88, bad: 0xdd5544, tiles: { soil: { watered: 0x5b3d2a, tilled: 0x8a6243 } } }))
 * @param {GridsOptions} [opts]
 * @returns {import('../../types/core').ModuleDef<Grids>}
 * @experimental
 */
export function grids(opts = {}) {
  const o = readParams('grids', GRID_PARAMS, opts);
  let G = null;
  return {
    // layout rules, not saved, before props: a props entry with grid places an item on one; a repeated load keeps the grid that exists
    content: { grids: { desc: 'placement grids (name -> { cell, origin, size, zone?, flat? }); layout rules, not saved', undo: (d, { engine: e }) => e.grids.undoPoint(), commit(d, { engine: e }) { for (const [name, g] of Object.entries(d)) if (!e.grids.get(name)) e.grids.add(name, g); } } },
    name: 'grids', skipKind: 'none', type: 'world', label: 'Grid placement', stage: 'gameplay', requires: ['world', '@actions'], optional: ['colliders'], params: GRID_PARAMS, options: o,
    install(e, ctx) {
      G = new Grids(e, o);
      G._ctx = ctx;   // what hookCells' ray provider is tracked on
      e.i18n.set(TEXT);   // grid.<code> player text for every built-in failure code, and the rotate action's label
      ctx.saves?.define('grids', { atomic: true, initial: {}, version: 2, migrate: GRIDS_MIGRATE, save: () => G.toJSON(), load: d => G.fromJSON(d) });
      defineGridOps(ctx, G);
      ctx.track(e.events.on('world:add', ({ id }) => G._reindex(id)));
      ctx.track(e.events.on('world:remove', ({ id }) => G._unindex(id)));
      ctx.track(e.events.on('world:change', ({ id, keys }) => { if (keys.includes('grid')) G._reindex(id); }));
      return G;
    },
    worldLoad() { G._rebuild(); },   // the records were replaced wholesale (a load): index them again
    frame() {
      for (const g of G._grids.values()) { g._solidHook?.sync(); if (g._imageDraws) for (const x of g._imageDraws) x.frame(); }
      for (const t of G._tiles.values()) t.frame();
      for (const p of G._previews) p.frame();
    },
    explain: { grid: (e, q) => G._explain(q) },
    describe() { return G._describe(); },
    dispose() {
      for (const g of G._grids.values()) G._release(g);
      for (const p of [...G._previews]) p.remove();
    },
  };
}

/** cell of grids.add / loadTiled: a size > 0, or [width, depth] of them @internal */
const goodCell = c => (!Array.isArray(c) || c.length === 2) && [].concat(c).every(v => v > 0 && Number.isFinite(v));

export const handRolled = 'none: cell maths is one Math.floor that any other code writes too';
