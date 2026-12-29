// The content id index, .threedog/content-index.json in the game folder: id -> the file and line that define it, plus per file its kind, stamp,
// where its entries start in the joined kind (a folder kind joins several files) and how many entries rely on their position for their id.
// Why: write-back (content-write.mjs) must open only the one file it edits. Without the index it would import every content file to find an id,
// which is what made `content set` slow on a game with thousands of placements in many files. Content check writes it (it has loaded everything
// anyway); write-back updates the one file's entry after each write and rebuilds the whole index when a file changed behind it or an id is not where it says.
// Also the one place that sees all files of a kind at once, so duplicate ids across files (content/props/forest.js and town.js) are reported here.
import * as fs from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseAst } from 'vite';
import { abs, CONTENT_IDS_REL } from '../paths.mjs';
import { keyName } from '../lib/ast-value.mjs';
import { writeAtomic } from '../lib/atomic.mjs';
import { exportedLiteral, lineIndex } from '../vite/vite-threedog-content-src.js';
import { contentFiles, partNames } from './load.mjs';

const { pickupId, templateId } = await import(pathToFileURL(abs(CONTENT_IDS_REL)).href);
/** Above this many entries in one file content check suggests splitting the kind into a folder (a hint, not an error) */
const SPLIT_HINT = 2000;
const VERSION = 3;   // v2 missed custom kinds and edits to the rules registering them
const sections = contentFiles();
// Rules aren't editable entries, but changes to them can invalidate the id lookup for any other file.
function contentLayout(dir, io, custom) {
  const path = join(dir, 'content');
  if (!io.existsSync(path)) return [];
  const layout = [];
  for (const name of io.readdirSync(path).sort()) {
    const kind = name.replace(/\.js$/, '');
    if (!Object.hasOwn(sections, kind) && !custom.includes(kind)) continue;
    if (!name.endsWith('.js') && !io.statSync(join(path, name)).isDirectory()) continue;
    const files = name.endsWith('.js') ? [name] : partNames(io.readdirSync(join(path, name))).map(f => name + '/' + f);
    layout.push([name, files]);
    if (kind === 'rules') for (const f of files) layout.push(fileStamp(io.statSync(join(path, f))));
  }
  return layout;
}
export const indexPath = dir => join(dir, '.threedog', 'content-index.json');
const relOf = (dir, path) => relative(dir, path).replace(/\\/g, '/');
/** A file as the index remembers it. Size too: two edits inside one tick of a coarse file clock leave the same time */
export const fileStamp = s => ({ mtime: s.mtimeMs, size: s.size });

/**
 * The id an array entry has at load: the written id, else the index id the engine gives it (ids.js / props.js), else null (no id: not addressable).
 * Must match the engine's rule, or write-back would look for an id the running game does not use.
 */
export function entryId(kind, p, i) {
  if (!p || typeof p !== 'object') return null;
  if (p.id != null) return String(p.id);
  if (kind === 'pickups') return pickupId(p, i);
  if (kind === 'props') return p.template ? templateId(p, i) : p.model != null ? `prop:${Array.isArray(p.model) ? p.model[0] : p.model}:${i}` : null;
  return null;
}
/** Entries whose id is their position (no written id) shift when an entry above them is added or removed: only pickups and template props keep state */
export const positional = (kind, p) => p && typeof p === 'object' && p.id == null && (kind === 'pickups' || (kind === 'props' && !!p.template));

/**
 * Index entries of one file: { ids: [[id, { file, kind, line, placed, generated? }]], indexIds }. value is what the file exports (evaluated),
 * text its source; an entry that is not a plain literal in the exported array / object (a loop, after a spread) gets generated: true and the
 * line of the export, which is the code to edit.
 */
export function fileEntries(kind, file, value, from, text) {
  const lineOf = lineIndex(text);
  let root = null, exportLine = 1;
  try {
    const ast = parseAst(text);
    root = exportedLiteral(ast);
    const s = ast.body.find(x => x.type === 'ExportDefaultDeclaration');
    if (s) exportLine = lineOf(s.start);
  } catch { /* not parseable: the load error is reported elsewhere */ }
  const ids = [], positions = [];
  if (Array.isArray(value)) {
    const els = root?.type === 'ArrayExpression' ? root.elements : [];
    const spread = els.findIndex(x => x?.type === 'SpreadElement');
    value.forEach((p, i) => {
      const id = entryId(kind, p, from + i);
      if (positional(kind, p)) positions.push(i);
      if (id == null) return;
      // the literal at the same position, unless a spread came first or code filtered / reordered the array (lengths differ)
      const el = (spread < 0 ? els.length === value.length : i < spread) ? els[i] : null;
      const lid = el?.type === 'ObjectExpression' ? el.properties.find(q => q.type === 'Property' && keyName(q) === 'id')?.value : null;
      const literal = el?.type === 'ObjectExpression' && (!lid || (lid.type === 'Literal' && String(lid.value) === id));
      ids.push([id, { file, kind, line: literal ? lineOf(el.start) : exportLine, placed: true, ...(!literal && { generated: true }) }]);
    });
  } else if (value && typeof value === 'object') {
    const props = root?.type === 'ObjectExpression' ? root.properties : [];
    for (const k of Object.keys(value)) {
      const p = props.find(q => q.type === 'Property' && keyName(q) === k);
      ids.push([k, { file, kind, line: p ? lineOf(p.start) : exportLine, placed: false, ...(!p && { generated: true }) }]);
    }
  }
  return { ids, indexIds: positions.length, positional: positions };
}

/**
 * The whole index from loaded content (loadGame's data and parts): { index, errors, warnings }
 * @param {string} dir game folder  @param {Record<string, any>} data  @param {Record<string, { path: string, from: number, count: number, keys?: string[] }[]>} parts
 */
export function buildIndex(dir, data, parts) {
  const custom = Object.keys(data.rules?.kinds ?? {});
  const index = { version: VERSION, custom, root: contentLayout(dir, fs, custom), files: {}, ids: Object.create(null) }, errors = [], warnings = [];
  for (const [kind, list] of Object.entries(parts)) {
    if (kind === 'startItems' || kind === 'rules') continue;
    const joined = data[kind];
    for (const { path, from, count, keys } of list) {
      const file = relOf(dir, path), text = fs.readFileSync(path, 'utf8');
      // loadGame knows which top-level keys each part exported, including shorthand and computed keys.
      const own = Array.isArray(joined) ? joined.slice(from, from + count) : keys ? Object.fromEntries(keys.map(k => [k, joined[k]])) : joined;
      const { ids, indexIds, positional } = fileEntries(kind, file, own, from, text);
      index.files[file] = { kind, ...fileStamp(fs.statSync(path)), from, count, indexIds, positional };
      for (const [id, e] of ids) (index.ids[id] ??= []).push(e);
      if (count > SPLIT_HINT) warnings.push(`${file}: ${count} entries in one file. Consider splitting it into a folder, content/${kind}/<part>.js (by area or by theme, your choice); `
        + 'write-back and the dev server then reread only the part that changed');
    }
  }
  for (const [id, list] of Object.entries(index.ids)) {
    const byKind = new Map();
    for (const e of list) { if (!byKind.has(e.kind)) byKind.set(e.kind, []); byKind.get(e.kind).push(e); }
    for (const [kind, es] of byKind) if (es.length > 1 && es[0].placed)
      errors.push(`${es[1].file}:${es[1].line}: id "${id}" is also used by ${es[0].file}:${es[0].line} (${kind}). Ids name an entry in saves and write-back, so each must be unique across every file of a kind: rename one`);
  }
  return { index, errors, warnings };
}
/** Never publish a partial index. A missing one is rebuilt before the next edit. */
export function cacheIndex(dir, index, io = fs) {
  if (!index) return io.rmSync(indexPath(dir), { force: true });
  io.mkdirSync(join(dir, '.threedog'), { recursive: true });
  writeAtomic(indexPath(dir), JSON.stringify(index), io);
}

/** Build and write .threedog/content-index.json (content check calls this): { errors, warnings } */
export function writeIndex(dir, data, parts, complete = true) {
  const { index, errors, warnings } = buildIndex(dir, data, parts);
  try { cacheIndex(dir, complete && !errors.length ? index : null); }
  catch (e) { warnings.push(`could not write ${relOf(dir, indexPath(dir))}: ${e.message} (write-back will rebuild it)`); }
  return { errors, warnings };
}

/**
 * Is every file the index names as it remembers it, and has no file joined a folder kind? A file gone throws, which readIndex takes as no.
 * Why at every read: an entry with no written id is named by its position across the kind's files, so a hand edit to an EARLIER file moves that id onto another entry,
 * in a file that did not change; the write would then land on the wrong entry and report success.
 * shortcut: looks at content/ only. A content file that imports its entries from outside content/ can change with no sign here; upgrade by stamping its imports if such a game writes wrongly.
 */
function upToDate(dir, index, io) {
  if (index.version !== VERSION || JSON.stringify(index.root) !== JSON.stringify(contentLayout(dir, io, index.custom))) return false;
  const files = Object.keys(index.files);
  for (const f of files) { const { mtime, size } = fileStamp(io.statSync(join(dir, f))); if (mtime !== index.files[f].mtime || size !== index.files[f].size) return false; }
  return true;
}

/** The index, or null when there is none yet, it cannot be read, or a file changed behind it: null means rebuild, nothing may be read from a stale one @param {string} dir @param {any} [io] */
export function readIndex(dir, io = fs) {
  try {
    if (!io.existsSync(indexPath(dir))) return null;
    const index = JSON.parse(io.readFileSync(indexPath(dir), 'utf8'));
    if (!upToDate(dir, index, io)) return null;
    index.ids = Object.assign(Object.create(null), index.ids);
    return index;
  } catch { return null; }
}
