// Tile sets of a grid: one atlas image cut into equal tiles, and the gid arithmetic that ties a layer cell to one of them.
// A tile layer cell is { tile: gid }. A gid is a plain number (save safe): the low 28 bits count tiles across all of the grid's tile sets
// (set k owns firstgid_k .. firstgid_k + count_k - 1, like Tiled), the high bits are Tiled's flip flags. 0 means "no tile" (the cell is just not stored).
// No three.js here: a Tileset is data (the atlas url or texture, tile rectangles, per-tile properties and animation); the drawing part owns the material.
import { codedError } from '../../core/base/errorHints.js';

/** Flip flag bits of a gid (Tiled's): horizontal, vertical, anti-diagonal. 0x10000000 (hexagonal rotation) is never stored: Tiled hex maps are refused */
const FLIP_X = 0x80000000, FLIP_Y = 0x40000000, FLIP_D = 0x20000000;
const ID_MASK = 0x0FFFFFFF;

/**
 * A gid split into its tile number and flip flags
 * @example splitGid(0x80000005)   // { id: 5, flipX: true, flipY: false, flipD: false }
 * @param {number} gid
 * @returns {{ id: number, flipX: boolean, flipY: boolean, flipD: boolean }}
 */
export function splitGid(gid) {
  return { id: (gid & ID_MASK) >>> 0, flipX: (gid & FLIP_X) !== 0, flipY: (gid & FLIP_Y) !== 0, flipD: (gid & FLIP_D) !== 0 };
}

/**
 * One tile set: an atlas of equal tiles. Made by grids.add({ tilesets }) or the Tiled import; the list is grid.tilesets.
 * material is yours to replace (any three.js material; one without a map gets the atlas as its map when it has loaded, so it can be set before); null until
 * the picture is drawn or you set one. The default is lit (neutral): a game without lights sets an unlit one, e.g. MeshBasicMaterial({ alphaTest: 0.5, toneMapped: false }).
 * @example const hero = grid.tilesets.find(t => t.name === 'terrain'); hero.pixelRect(5)   // { x: 80, y: 0, w: 16, h: 16 } in image pixels, y down
 * @experimental
 */
export class Tileset {
  /** @internal */
  constructor(def, firstgid) {
    /** Tile set name @type {string} */ this.name = def.name;
    /** First gid this set owns @type {number} */ this.firstgid = firstgid;
    /** Tile count @type {number} */ this.count = def.count;
    /** Tile width in image pixels @type {number} */ this.tileWidth = def.tileWidth;
    /** Tile height in image pixels @type {number} */ this.tileHeight = def.tileHeight;
    /** Tiles per atlas row @type {number} */ this.columns = def.columns;
    /** Pixels around the atlas edge before the first tile @type {number} */ this.margin = def.margin ?? 0;
    /** Pixels between neighbouring tiles @type {number} */ this.spacing = def.spacing ?? 0;
    /** The atlas: an image url (resolved, from the Tiled file or given), a name registered with engine.assets, or a THREE.Texture @type {any} */ this.texture = def.texture;
    /** Atlas size in pixels (0 = not known yet: needed for uv) @type {number} */ this.imageWidth = def.imageWidth ?? 0;
    /** @type {number} */ this.imageHeight = def.imageHeight ?? 0;
    /** The three.js material the tiles draw with (null until the picture exists or you set one; one without a map gets the atlas when it has loaded) @type {import('three').Material | null} */ this.material = null;
    /** @internal local id -> plain properties */ this._props = def.props ?? {};
    /** @internal local id -> [{ tileid, duration }] */ this._anim = def.animation ?? {};
  }
  /**
   * Does this set own the gid (flags ignored)
   * @param {number} gid
   * @returns {boolean}
   */
  has(gid) { const id = (gid & ID_MASK) >>> 0; return id >= this.firstgid && id < this.firstgid + this.count; }
  /**
   * Properties the author gave a tile (Tiled custom properties, or the props of the definition), by local id; read only
   * @example set.props(12)?.solid
   * @param {number} local  gid - firstgid
   * @returns {Record<string, any> | undefined}
   */
  props(local) { return this._props[local]; }
  /**
   * Animation of a tile by local id: frames { tileid (local id shown), duration (ms) }; undefined for a still tile
   * @param {number} local
   * @returns {{ tileid: number, duration: number }[] | undefined}
   */
  animation(local) { return this._anim[local]; }
  /**
   * Where a tile sits in the atlas image, in pixels (y down, as in the image file)
   * @param {number} local
   * @returns {{ x: number, y: number, w: number, h: number }}
   */
  pixelRect(local) {
    const c = local % this.columns, r = Math.floor(local / this.columns);
    return { x: this.margin + c * (this.tileWidth + this.spacing), y: this.margin + r * (this.tileHeight + this.spacing), w: this.tileWidth, h: this.tileHeight };
  }
  /**
   * Texture rectangle [u0, v0, u1, v1] of a tile (v up, as three.js textures), pulled in by `inset` texel on every side so nearest sampling
   * never reads the neighbouring tile. Needs imageWidth / imageHeight
   * @param {number} local
   * @param {number} [inset]  in texels, default 1/64
   * @returns {[number, number, number, number]}
   */
  uv(local, inset = 1 / 64) {
    const W = this.imageWidth, H = this.imageHeight;
    if (!(W > 0 && H > 0)) throw codedError('grids-misuse', `tileset '${this.name}'.uv(): the atlas size is not known (imageWidth / imageHeight are 0); set them when the texture has loaded`);
    const { x, y, w, h } = this.pixelRect(local);
    return [(x + inset) / W, 1 - (y + h - inset) / H, (x + w - inset) / W, 1 - (y + inset) / H];
  }
}

/**
 * The tile set a gid belongs to (flags ignored) and its local id, or null when no set owns it
 * @param {readonly Tileset[]} sets  sorted by firstgid
 * @param {number} gid
 * @returns {{ set: Tileset, local: number } | null}
 */
export function locateGid(sets, gid) {
  const id = (gid & ID_MASK) >>> 0;
  for (let k = sets.length - 1; k >= 0; k--) if (id >= sets[k].firstgid) return id < sets[k].firstgid + sets[k].count ? { set: sets[k], local: id - sets[k].firstgid } : null;
  return null;
}

/**
 * Definition of a tile set for grids.add({ tilesets }) (what the Tiled import produces too)
 * @typedef {{ name: string, texture: any, tileWidth: number, tileHeight: number, columns: number, count?: number, firstgid?: number,
 *   margin?: number, spacing?: number, imageWidth?: number, imageHeight?: number,
 *   props?: Record<number, Record<string, any>>, animation?: Record<number, { tileid: number, duration: number }[]> }} TilesetDef
 */

/**
 * Tile sets from definitions: validated, firstgid assigned in order (1, then after the previous set) unless given, and sorted.
 * @internal
 * @param {string} where
 * @param {TilesetDef[]} defs
 * @returns {Tileset[]}
 */
export function makeTilesets(where, defs) {
  if (!Array.isArray(defs)) throw codedError('grids-misuse', `${where}: tilesets must be a list of { name, texture, tileWidth, tileHeight, columns, count? }`, TypeError);
  const out = [], names = new Set();
  let next = 1;
  for (const d of defs) {
    const whole = n => Number.isSafeInteger(n) && n > 0;
    if (!d || typeof d.name !== 'string' || !d.name) throw codedError('grids-misuse', `${where}: every tileset needs a name`);
    if (names.has(d.name)) throw codedError('grids-misuse', `${where}: two tilesets are named '${d.name}'`);
    if (!whole(d.tileWidth) || !whole(d.tileHeight) || !whole(d.columns) || d.texture == null) throw codedError('grids-misuse', `${where}: tileset '${d.name}' needs texture and whole numbers tileWidth, tileHeight, columns (> 0)`);
    const margin = d.margin ?? 0, spacing = d.spacing ?? 0;
    let count = d.count;
    // without a count the rows come from the image height
    if (count == null && d.imageHeight > 0) count = d.columns * Math.floor((d.imageHeight - margin + spacing) / (d.tileHeight + spacing));
    if (!whole(count)) throw codedError('grids-misuse', `${where}: tileset '${d.name}' needs count (the number of tiles), or imageHeight to work it out`);
    const firstgid = d.firstgid ?? next;
    if (!whole(firstgid) || firstgid < next) throw codedError('grids-misuse', `${where}: tileset '${d.name}' firstgid ${firstgid} overlaps the set before it (next free gid is ${next})`);
    out.push(new Tileset({ ...d, count }, firstgid));
    names.add(d.name);
    next = firstgid + count;
  }
  return out;
}
