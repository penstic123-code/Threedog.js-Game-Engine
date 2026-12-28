// Reads a Tiled map (the JSON format: .tmj map, .tsj tile set) into plain data a grid takes. Written from the public format description
// (doc.mapeditor.org "JSON Map Format"); no Tiled code is used. No three.js, no DOM: runs in a page, a worker or Node.
// Supported: orthogonal maps; layer data as csv (array) or base64, uncompressed / zlib / gzip; infinite maps (chunks); tile layers, object layers, image layers
// and groups (group layers flatten to "group/layer", their parallax multiplies into the children's, as in Tiled); tile sets embedded or external (.tsj), one
// image each; gid flip flags; per-tile animation and properties; the layer property upright ('edge' | 'center') and parallaxx / parallaxy.
// Refused with the fix: .tmx / .tsx (XML), zstd data, image-collection tile sets, non-orthogonal maps, hexagonal rotation flags, an unknown upright value.
// Warned once, not refused: tile layer offsets, tile collision shapes, text objects' text.
// Row order: the map must read on screen as it does in Tiled, row 0 at the top. xy: up the screen is +y, so j = lastRow - row. xz: the camera looks from +z
// toward -z (an oblique view, or straight down as its 90 degree case), so up the screen is -z and j = row: row 0 lies farthest, at the smallest z.
// Objects come back in the grid plane's world units (xy: y up from the bottom of the map; xz: z from the far edge, a row is cellDepth deep), as their min corner + size.
import { codedError } from '../../core/base/errorHints.js';
import { inflate } from '../../core/base/inflate.js';

const HEX_ROTATE = 0x10000000;
const FIX_XML = "Tiled: File > Export As… and pick the JSON format (.tmj / .tsj), or in the map's Tileset panel use Embed Tileset; the engine reads JSON only (no XML parser is shipped, so there is one loader, not two)";

/** Tiled custom properties ([{ name, type, value }], or the pre-1.5 { name: value } object) -> a plain object */
function tiledProps(p) {
  if (Array.isArray(p)) return Object.fromEntries(p.map(q => [q.name, q.value]));
  return p && typeof p === 'object' ? { ...p } : {};
}

/**
 * Fetch and parse one Tiled JSON file; a failure names the url and the way out (XML files and missing files are the usual mistakes)
 * @param {string} url  absolute
 * @param {string} what  'map' or 'tile set', for messages
 * @param {(url: string) => Promise<any>} fetchFn
 */
export async function fetchTiledJson(url, what, fetchFn) {
  if (typeof fetchFn !== 'function') throw codedError('grids-misuse', `Tiled ${what} ${url}: fetchFn is required`);
  if (/\.(tmx|tsx)(\?|#|$)/i.test(url)) throw codedError('grids-misuse', `Tiled ${what} ${url} is XML. ${FIX_XML}`);
  let res;
  try { res = await fetchFn(url); } catch (e) { throw codedError('grids-misuse', `Tiled ${what} ${url}: could not be fetched (${e.message})`); }
  if (!res.ok) throw codedError('grids-misuse', `Tiled ${what} ${url}: ${res.status} ${res.statusText}. Put the file under the game's public/ folder (url '/content/levels/x.tmj') or next to the map for a tile set`.trim());
  const text = await res.text();
  try { return JSON.parse(text); } catch { throw codedError('grids-misuse', `Tiled ${what} ${url}: not JSON (it starts with '${text.slice(0, 20).replace(/\s+/g, ' ')}'). ${FIX_XML}`); }
}

function badMap(url, what) { return codedError('grids-misuse', `Tiled map ${url}: ${what}`); }

/** base64 text -> bytes */
function fromBase64(s) {
  const bin = atob(s.trim()), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** The gid list of a tile layer's data (or one chunk's): csv array, or base64 text with optional compression */
async function gidsOf(data, compression, count, url, layer) {
  if (Array.isArray(data)) return data;
  if (typeof data !== 'string') throw badMap(url, `layer '${layer}' has no data`);
  let bytes = fromBase64(data);
  if (compression === 'zstd') throw badMap(url, `layer '${layer}' is zstd compressed, which the platform cannot unpack. Tiled: Map Properties > Tile Layer Format: Base64 (zlib compressed), Base64 (gzip compressed) or CSV`);
  if (compression === 'zlib') bytes = await inflate(bytes, 'deflate');
  else if (compression === 'gzip') bytes = await inflate(bytes, 'gzip');
  else if (compression) throw badMap(url, `layer '${layer}': unknown compression '${compression}'`);
  if (bytes.length < count * 4) throw badMap(url, `layer '${layer}' holds ${bytes.length / 4} tiles, the map says ${count}`);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), out = new Array(count);
  for (let k = 0; k < count; k++) out[k] = dv.getUint32(k * 4, true);   // little endian, unsigned: flip flags are the top bits
  return out;
}

/**
 * Tile set definition (TilesetDef of tileset.js) from a Tiled tile set JSON object
 * @param {any} ts  the tile set (embedded in the map, or the content of a .tsj)
 * @param {number} firstgid
 * @param {string} base  absolute url the image path is relative to (the .tsj, or the .tmj for an embedded set)
 * @param {string} url  of the map, for messages
 * @param {(msg: string) => void} warn
 */
function tilesetDef(ts, firstgid, base, url, warn) {
  const name = ts.name ?? 'tileset';
  if (!ts.image) throw badMap(url, `tile set '${name}' is a collection of images (no single atlas image). Tiled: create the tile set with "Based on Tileset Image"`);
  const props = {}, animation = {};
  let shapes = false;
  const tiles = Array.isArray(ts.tiles) ? ts.tiles : [];
  for (const t of tiles) {
    if (t.image) throw badMap(url, `tile set '${name}' has a tile with its own image; only one atlas image per tile set is read`);
    const p = tiledProps(t.properties);
    if (t.type || t.class) p.class = t.class ?? t.type;
    if (Object.keys(p).length) props[t.id] = p;
    if (Array.isArray(t.animation) && t.animation.length) animation[t.id] = t.animation.map(f => ({ tileid: f.tileid, duration: f.duration }));
    if (t.objectgroup) shapes = true;
  }
  if (shapes) warn(`tile set '${name}' has collision shapes on tiles: they are not read (collision is whole cells: give a tile the property solid, or a layer solid)`);
  return {
    name, firstgid, count: ts.tilecount, tileWidth: ts.tilewidth, tileHeight: ts.tileheight, columns: ts.columns || Math.floor(ts.imagewidth / ts.tilewidth),
    margin: ts.margin ?? 0, spacing: ts.spacing ?? 0, texture: new URL(ts.image, base).href, imageWidth: ts.imagewidth, imageHeight: ts.imageheight, props, animation,
  };
}

/** An object of an object layer in plane world units (see the file header) */
function objectOf(o, layer, place) {
  const { sx, sy, u, v, xy } = place;
  const w = (o.width || 0) / sx * place.cell, h = (o.height || 0) / sy * place.depth;
  // a tile object's y is its bottom edge in Tiled, others' the top edge: on xy (y up) the bottom is the min corner, on xz (z down the screen) the top is
  const out = { id: o.id, name: o.name ?? '', type: o.class ?? o.type ?? '', layer, shape: 'rect', x: u(o.x), y: v(o.y) - (!o.gid === xy ? h : 0), w, h, props: tiledProps(o.properties) };
  if (o.gid) out.gid = o.gid;
  if (o.point) out.shape = 'point';
  else if (o.ellipse) out.shape = 'ellipse';
  else if (o.polygon || o.polyline) {
    out.shape = 'polyline';
    if (o.polygon) out.shape = 'polygon';
    out.points = (o.polygon || o.polyline).map(p => [u(o.x + p.x), v(o.y + p.y)]);
  } else if (o.text) out.shape = 'text';
  return out;
}

/**
 * Read a Tiled map object into grid data.
 * @param {any} map  the parsed .tmj
 * @param {{ url: string, cell: number, depth?: number, plane?: 'xz' | 'xy', origin: [number, number], loadTileset: (url: string) => Promise<any>, warn: (msg: string) => void }} o
 *   url: absolute url of the map; cell / origin: world size of one tile and the plane position of the min corner of cell [0, 0]; depth: world size of one row
 *   (the grid's cellDepth, default cell); plane: which way rows count (file header); loadTileset(url): the parsed JSON of an external .tsj
 * @returns {Promise<{ size: [number, number], tileWidth: number, tileHeight: number, tilesets: any[],
 *   layers: { name: string, order: number, rows: [number, number, { tile: number }][], solid: boolean, hidden: boolean, upright: 'edge' | 'center' | null, parallax: [number, number] | null, props: Record<string, any> }[],
 *   images: { name: string, order: number, image: string, at: [number, number], width: number, height: number, repeatX: boolean, repeatY: boolean, hidden: boolean, parallax: [number, number] | null, props: Record<string, any> }[],
 *   parallaxOrigin: [number, number], objects: any[], props: Record<string, any> }>}
 *   order: place among the drawn layers (tile and image layers, Tiled's order); image at: plane position of the image's top-left corner; width / height in pixels (0 = unknown)
 */
export async function parseTiledMap(map, { url, cell, depth = cell, plane = 'xy', origin, loadTileset, warn }) {
  if (!map || typeof map !== 'object' || !Array.isArray(map.layers) || !map.tilewidth) throw badMap(url, 'this is not a Tiled JSON map (no layers / tilewidth). ' + FIX_XML);
  if ((map.orientation ?? 'orthogonal') !== 'orthogonal') throw badMap(url, `orientation '${map.orientation}' is not supported, only orthogonal maps. Tiled: Map > Map Properties > Orientation: Orthogonal`);
  const tw = map.tilewidth, th = map.tileheight ?? map.tilewidth;
  // tile sets: external ones come through loadTileset, relative to the map
  const tilesets = [];
  for (const ref of map.tilesets ?? []) {
    if (ref.source != null) {
      if (/\.tsx$/i.test(ref.source)) throw badMap(url, `tile set ${ref.source} is XML. ${FIX_XML}`);
      const at = new URL(ref.source, url).href;
      tilesets.push(tilesetDef(await loadTileset(at), ref.firstgid, at, url, warn));
    } else tilesets.push(tilesetDef(ref, ref.firstgid, url, url, warn));
  }
  tilesets.sort((a, b) => a.firstgid - b.firstgid);

  // first pass: flatten groups, decode tile layer data to (col, row, gid) in Tiled's own counting
  const flat = [];
  const walk = (layers, prefix, [gx, gy], parentHidden = false) => {
    for (const l of layers) {
      const name = prefix + l.name, f = [gx * (l.parallaxx ?? 1), gy * (l.parallaxy ?? 1)];
      const hidden = parentHidden || l.visible === false;
      if (l.type === 'group') walk(l.layers ?? [], name + '/', f, hidden);
      else flat.push({ l, name, hidden, parallax: f[0] === 1 && f[1] === 1 ? null : f });
    }
  };
  walk(map.layers, '', [1, 1]);
  const decoded = [];
  let minCol = Infinity, maxCol = -Infinity, minRow = Infinity, maxRow = -Infinity;
  const grow = (c0, r0, w, h) => { minCol = Math.min(minCol, c0); maxCol = Math.max(maxCol, c0 + w - 1); minRow = Math.min(minRow, r0); maxRow = Math.max(maxRow, r0 + h - 1); };
  for (const entry of flat) {
    const { l, name } = entry;
    if (l.type === 'imagelayer' || l.type === 'objectgroup') { decoded.push(entry); continue; }
    if (l.type !== 'tilelayer') continue;
    if (l.offsetx || l.offsety) warn(`layer '${name}' has an offset: ignored, its tiles are placed on the map grid`);
    const parts = map.infinite ? l.chunks ?? [] : [{ x: l.x ?? 0, y: l.y ?? 0, width: l.width, height: l.height, data: l.data }], cells = [];
    for (const p of parts) {
      const gids = await gidsOf(p.data, l.compression, p.width * p.height, url, name);
      grow(p.x, p.y, p.width, p.height);
      for (let k = 0; k < gids.length; k++) {
        const gid = gids[k];
        if (!gid) continue;
        if (gid & HEX_ROTATE) throw badMap(url, `layer '${name}' uses the hexagonal rotation flag, which is not supported`);
        cells.push([p.x + (k % p.width), p.y + Math.floor(k / p.width), gid]);
      }
    }
    decoded.push({ ...entry, cells });
  }
  // finite maps are exactly width x height; an infinite map is the box around its chunks
  let W, H;
  if (map.infinite) {
    if (!Number.isFinite(minCol)) { minCol = 0; minRow = 0; W = H = 1; } else { W = maxCol - minCol + 1; H = maxRow - minRow + 1; }
  } else { minCol = minRow = 0; W = map.width; H = map.height; }
  const last = minRow + H - 1, xy = plane === 'xy';
  const rowOf = r => (xy ? last - r : r - minRow);
  // pixel position in Tiled's map space -> plane position (u along x, v along the plane's second axis)
  const u = px => origin[0] + (px / tw - minCol) * cell;
  const v = py => origin[1] + (xy ? H - (py / th - minRow) : py / th - minRow) * depth;
  const place = { cell, depth, sx: tw, sy: th, u, v, xy };
  const layers = [], images = [], objects = [];
  let order = 0;
  for (const { l, name, cells, parallax, hidden } of decoded) {
    if (l.type === 'objectgroup') { for (const o of l.objects ?? []) objects.push(objectOf(o, name, place)); continue; }
    const props = tiledProps(l.properties);
    if (l.type === 'imagelayer') {
      if (!l.image) { warn(`image layer '${name}' has no image: skipped`); continue; }
      images.push({ name, order: order++, image: new URL(l.image, url).href, at: [u(l.offsetx ?? 0), v(l.offsety ?? 0)], width: l.imagewidth ?? 0, height: l.imageheight ?? 0,
        repeatX: !!l.repeatx, repeatY: !!l.repeaty, hidden, parallax, props });
      continue;
    }
    const upright = props.upright ?? null;
    if (upright !== null && upright !== 'edge' && upright !== 'center') throw badMap(url, `layer '${name}' has upright ${JSON.stringify(upright)}; it is 'edge' (walls, fronts: standing on the cell's near edge) or 'center' (trees, posts), or left out for ground`);
    layers.push({
      name, order: order++, rows: cells.map(([c, r, gid]) => [c - minCol, rowOf(r), { tile: gid }]),
      solid: props.solid === true, hidden, upright, parallax, props,
    });
  }
  const parallaxOrigin = [u(map.parallaxoriginx ?? 0), v(map.parallaxoriginy ?? 0)];
  return { size: [W, H], tileWidth: tw, tileHeight: th, tilesets, layers, images, parallaxOrigin, objects, props: tiledProps(map.properties) };
}
