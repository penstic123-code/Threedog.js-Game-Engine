// Which picture a layer gets, and the one drawing behind it (tileDraw.js).
// Layer option tiles: false = off; a function = your own part; true or { color, colors, lift, depth, upright, parallax } = this engine's drawing.
// The cells are drawn from the grid's tile sets (cells { tile: gid }) unless the layer has a color source; with one they are painted cells:
// tiles.color(data, cell) -> color | null, else tiles.colors = { field: color }, else the module's table grids({ tiles: { layer: { field: color } } })
// (first truthy field in the table's order wins), else neutral gray for `tiles: true`. A layer with neither a color source nor a tile set on its grid is a pure data layer.
import { readParams, keysSchema } from '../../core/base/params.js';
import { drawTileLayer } from './tileDraw.js';

const FALLBACK = 0x9a9a9a;

/** Color function from a { field: color } table: the first truthy field in the table's order wins (the layer's tiles.colors wins over the module's grids({ tiles })) @internal */
function tableColor(table) {
  if (!table) return null;
  const order = Object.entries(table);
  return d => { for (const [f, c] of order) if (d[f]) return c; return null; };
}

/** Build the picture of a layer, or null when it has none. Returns { frame(), dispose() } @internal */
export function layerTiles(e, layer, st) {
  const t = layer.opts.tiles, name = layer.name;
  if (t === false) return null;
  if (typeof t === 'function') return customTiles(layer, t(e, layer));
  if (t && typeof t === 'object') readParams(`layer('${name}') tiles`, keysSchema(['color', 'colors', 'lift', 'depth', 'upright', 'parallax']), t);
  const obj = t && typeof t === 'object' ? t : null;
  const painted = t === true || !!(obj && (obj.color || obj.colors || obj.lift != null));   // asked for painted cells by name: gray when no color source says otherwise
  const color = (obj && (obj.color || tableColor(obj.colors))) || tableColor(st.tiles[name]) || (painted ? () => FALLBACK : null);
  if (color) return drawTileLayer(e, layer, { color, lift: t?.lift ?? st.tileLift });
  return layer.grid.tilesets.length ? drawTileLayer(e, layer, null) : null;
}

/** A game-made tile part: called with the cell list whenever the layer changes @internal */
function customTiles(layer, part) {
  let changed = true;
  const watch = () => { changed = true; };
  layer._watch.add(watch);
  return {
    frame() { if (changed) { changed = false; part?.update?.(layer.query()); } },
    dispose() { layer._watch.delete(watch); part?.dispose?.(); },
  };
}
