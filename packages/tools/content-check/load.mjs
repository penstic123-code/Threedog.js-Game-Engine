// The reading part of content validation (used by packages/tools/content-check.mjs and gamemap.mjs): find game folders, read content/ data, find duplicate keys in one object, read the game's asset packs (assets.js).
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, rel, abs, gameDirs, CONTENT_RULES_REL } from '../paths.mjs';
import { parseAst } from 'vite';
import { keyName, literalValue } from '../lib/ast-value.mjs';
import { exportedLiteral, lineIndex } from '../vite/vite-threedog-content-src.js';
import { assetFiles } from '../lib/asset-url.mjs';
import { withDomStub } from './dom-stub.mjs';

// The engine's content vocabulary (path read from paths.mjs); content-check.mjs and gamemap.mjs also take mergeRules etc. from here
const rules = await import(pathToFileURL(abs(CONTENT_RULES_REL)).href);
export const { mergeRules, CLOCK_RE, describeCond, describeEffect, NO_GAME_EFFECTS, kindProblems, contentFiles, unknownContent } = rules;
export { ROOT, rel };

/** All game folders: those in packages/engine/examples/* and games/* that have a main.js (gameDirs in paths.mjs) */
export const findGames = gameDirs;

let loadSeq = 0;

/** Import one content file fresh: ?t= keeps a file rewritten during this process (content write checks before and after) out of the ESM cache */
export const importFresh = path => import(pathToFileURL(path).href + '?t=' + Date.now() + '-' + (++loadSeq));

export const partNames = names => names.filter(f => f.endsWith('.js') && f !== 'index.js').sort();

/** The files of one content kind in load order: [path] for content/<kind>.js, the folder's *.js by file name for content/<kind>/ (index.js skipped) */
function kindParts(cdir, name) {
  const folder = join(cdir, name);
  if (existsSync(folder) && statSync(folder).isDirectory()) return partNames(readdirSync(folder)).map(f => join(folder, f));
  return [join(cdir, name + '.js')];
}

// Dynamic keys can depend on the game. Only literal property names are knowable without running it.
const staticKey = p => p.type !== 'Property' ? null :
  p.key.type === 'Literal' && !p.key.regex ? String(p.key.value) : keyName(p);

/**
 * The names `export default { ... }` of content/index.js hands over, or null when it is not an object written out; spread = it also spreads something in.
 * Reads the source, not the module: index.js may use import.meta.glob (recipe 04), which only runs under vite. A computed export is not read.
 */
export function listedNames(dir) {
  const path = join(dir, 'content', 'index.js');
  if (!existsSync(path)) return null;
  let object;
  try { object = exportedLiteral(parseAst(readFileSync(path, 'utf8'))); }
  catch { return null; }   // a broken index is not evidence that some entries are intentionally omitted
  if (object?.type !== 'ObjectExpression') return null;
  const keys = object.properties.map(staticKey);
  return { names: new Set(keys.filter(k => k !== null)), spread: keys.includes(null) };
}

/**
 * Read all content files of a game: { data: { items, … }, files: { items: path }, parts: { items: [{ path, from, count }] }, unread: [path], errors, warnings }
 * A kind is one file (content/props.js) or a folder (content/props/forest.js, town.js…: arrays joined, objects merged, in file-name order, the
 * order the runtime contentParts() joins them). files[kind] is the file or the folder; parts says which file holds which entries (from = index of
 * its first entry in the joined array), so a tool can go from "props[731]" to "content/props/town.js[31]". unread: the files that failed to load, which parts leaves out.
 */
export async function loadGame(dir) {
  const data = {}, files = {}, parts = {}, unread = [], errors = [], warnings = [], listed = listedNames(dir);
  const cdir = join(dir, 'content');
  if (!existsSync(cdir)) return { data, files, parts, unread, errors, warnings };
  // arrangements/ is read by `content stamp` only, never at runtime, so it is no content kind. rules.js first: its kinds decide which other names are known (the same contentFiles() the engine loader uses)
  const names = readdirSync(cdir).filter(f => f !== 'index.js' && (f.endsWith('.js') || statSync(join(cdir, f)).isDirectory()))
    .map(f => f.replace(/\.js$/, '')).filter((f, i, a) => a.indexOf(f) === i && f !== 'arrangements').sort((a, b) => (b === 'rules') - (a === 'rules'));
  for (const name of names) {
    const folder = join(cdir, name), isFolder = existsSync(folder) && statSync(folder).isDirectory();
    if (isFolder && existsSync(folder + '.js')) { errors.push(`${rel(folder)}: both content/${name}.js and the folder content/${name}/ exist: keep one (move the file into the folder)`); continue; }
    if (!Object.hasOwn(contentFiles(data.rules), name)) {
      const at = rel(isFolder ? folder : folder + '.js');
      // index.js is what the page loads: a name it leaves out never reaches the loader, so it is the game's own file, not a broken one
      if (listed && !listed.spread && !listed.names.has(name)) warnings.push(`${at}: content/index.js does not load it and it is no content kind, so the engine never reads it: move a game's own data out of content/ (recipe 04), or register a kind in content/rules.js`);
      else errors.push(`${at}: ${unknownContent(name, data.rules)}`);
      continue;
    }
    const list = [];
    for (const path of kindParts(cdir, name)) {
      try { list.push({ path, mod: await importFresh(path) }); }
      catch (err) { unread.push(path); errors.push(`${rel(path)}: the file cannot be loaded (most likely a syntax error, such as a missing comma or bracket): ${err.message}`); }
    }
    if (!list.length) continue;
    files[name] = isFolder ? folder : list[0].path;
    if (!isFolder) {
      const { path, mod } = list[0], d = mod.default;
      data[name] = d; parts[name] = [{ path, from: 0, count: Array.isArray(d) ? d.length : Object.keys(d || {}).length }];
      if (mod.startItems) { data.startItems = mod.startItems; files.startItems = path; }
      continue;
    }
    // A folder: every part must have the same shape; object keys may not repeat across files (a merge would silently drop one, as a duplicate key does)
    const arrays = list.filter(p => Array.isArray(p.mod.default)).length;
    if (arrays && arrays !== list.length) { errors.push(`${rel(folder)}: some files export an array and some an object; every file of one kind exports the same shape`); continue; }
    let joined = arrays ? [] : {};
    const owner = new Map();
    parts[name] = [];
    for (const { path, mod } of list) {
      const d = mod.default ?? (arrays ? [] : {});
      if (arrays) {
        parts[name].push({ path, from: joined.length, count: d.length });
        joined = joined.concat(d);
        continue;
      }
      const keys = Object.keys(d);
      parts[name].push({ path, from: 0, count: keys.length, keys });
      for (const k of keys) {
        if (owner.has(k)) errors.push(`${rel(path)}: "${k}" is also defined in ${rel(owner.get(k))}; an id must be unique across the files of content/${name}/`);
        else owner.set(k, path);
      }
      joined = { ...joined, ...d };
    }
    data[name] = joined;
  }
  return { data, files, parts, unread, errors, warnings };
}

/** Which file holds entry `index` of a joined array kind: { path, index (in that file) } or null */
export function partOf(parts, name, index) {
  const p = (parts[name] || []).find(x => index >= x.from && index < x.from + x.count);
  return p ? { path: p.path, index: index - p.from } : null;
}

function visitSource(src, fn) {
  const visit = node => {
    if (!node?.type) return;
    fn(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) { for (const child of value) visit(child); }
      else if (value && typeof value === 'object') visit(value);
    }
  };
  visit(parseAst(src));
}

// A later spread may replace a literal URL. An unresolved URL makes missing markers uncertain.
export function levelUrls(src) {
  const urls = [];
  if (!/\blevel\s*\(/.test(src)) return urls;
  try {
    visitSource(src, node => {
      if (node.type !== 'CallExpression' || (node.callee.name ?? node.callee.property?.name) !== 'level') return;
      const options = node.arguments[0];
      if (options?.type !== 'ObjectExpression') return;
      for (const prop of options.properties.slice().reverse()) {
        const key = prop.type === 'Property' ? keyName(prop) : null;
        if (key !== 'url' && key !== null) continue;
        urls.push(key === 'url' ? literalValue(prop.value) : undefined);
        break;
      }
    });
  } catch { if (levelIsFile(src)) urls.push(undefined); }
  return urls;
}

// Two identical keys in one object (JS silently lets the later one overwrite, so they must be found in the source)
export function dupKeys(src) {
  const out = [], lineOf = lineIndex(src);
  // Parse with the writer's parser. Regex literals, template expressions and comments
  // must have the same meaning here and when the content file is actually evaluated.
  visitSource(src, node => {
    if (node.type === 'ObjectExpression') {
      const seen = new Map();
      for (const p of node.properties) {
        const key = staticKey(p);
        if (key == null) continue;
        const prev = seen.get(key);
        // A getter and a setter can define the same property together.
        if (!prev) seen.set(key, p);
        else if ((p.kind === 'get' && prev.kind === 'set') || (p.kind === 'set' && prev.kind === 'get')) {
          seen.set(key, { start: prev.start, kind: 'pair' });
        } else out.push({ key, line: lineOf(p.start), first: lineOf(prev.start) });
      }
    }
  });
  return out.sort((a, b) => a.line - b.line);
}

/**
 * The asset names a game registers, read from the asset pack objects themselves (not from scanning source text): <game>/assets.js exports the
 * packs main.js hands to engine.assets.manifest (export default one pack or a list), so the runtime and this check read the same objects.
 * Returns { file, models, textures, sounds, error }: file = the assets.js path (null when the game has none), the rest Sets of names,
 * error = why assets.js could not be imported (the names are then empty).
 */
export async function gameAssets(dir) {
  const file = join(dir, 'assets.js'), out = { file: existsSync(file) ? file : null, models: new Set(), textures: new Set(), sounds: new Set(), packs: [], error: null };
  if (!out.file) return out;
  let packs;
  // under no-op browser stand-ins: module-top canvas textures / materials (recipe 20) load in Node; only the names are read (dom-stub.mjs)
  try { packs = (await withDomStub(() => importFresh(file))).default; }
  catch (err) { out.error = `${rel(file)}: the file cannot be loaded: ${err.message}` + (/is not defined/.test(err.message) ? '. The check imports '
    + 'assets.js (and the files it imports) in Node to read the asset names; drawing and DOM calls run as no-ops there, other browser-only work '
    + 'at module top (loading a file, a font) does not: move it into the generator, or a texture function textures: { name: () => make() } '
    + '(runs on first use in the browser)' : ''); return out; }
  out.packs = [packs].flat();
  for (const pack of out.packs) for (const kind of ['models', 'textures', 'sounds']) for (const k of Object.keys(pack?.[kind] || {})) out[kind].add(k);
  return out;
}

export function assetWinners(assets) {
  const winners = new Map();
  for (const pack of assets.packs) for (const kind of ['models', 'textures', 'sounds']) for (const [name, entry] of Object.entries(pack?.[kind] || {})) winners.set(`${kind}/${name}`, { kind, name, entry, base: pack.base });
  return winners;
}

/**
 * Files the asset packs name that the project does not have. Why check says so: a pack naming a missing file passes the build too, and the game shows "load failed" to the player.
 * A local path is what the dev server and the build serve from public/; a remote url or inline data has a scheme, and a generator is no path: neither is ours to find.
 * Only the entry the game will load counts: the later pack wins a name, as in the engine, so an original replaced by the optimized pack needs no file.
 * @param {string} dir @param {{ packs: any[] }} assets @returns {string[]}
 */
export function missingAssetFiles(dir, assets, winners = assetWinners(assets)) {
  const out = [];
  for (const { kind, name, entry, base } of winners.values()) {
    const url = typeof entry === 'string' ? entry : entry?.url;
    const levels = kind === 'models' && url && Array.isArray(entry.lods) ? entry.lods : [];
    const seen = new Set();
    for (const path of [url, ...levels]) {
      const f = assetFiles(dir, path, base);
      if (!f || seen.has(f.served)) continue;
      seen.add(f.served);
      if (!existsSync(f.served)) out.push(`assets.js: ${kind} "${name}" names ${f.path}, which is not in public/: put the file there or fix the path`);
    }
  }
  return out;
}

/** The level is a file (level({ url })): its markers are inside the .glb and cannot be read statically */
export const levelIsFile = code => /\blevel\(\s*\{[^}]*\burl\s*:/.test(code);
