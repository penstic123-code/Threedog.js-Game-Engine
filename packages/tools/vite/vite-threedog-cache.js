// Automatic cache for code-generated models (engine.assets.cached / generator functions in the manifest) and the stale-bake check.
//
// During development (npm run dev) it provides:
//   POST /__threedog/cache/file      { path } → { hash }: the content hash of a file a generator kind reads as an input (inputs: { x: { file } }; a path under public/), the same one gen/keys.json `files` has in a release
//   POST /__threedog/cache/key        { name, src, params } → { key, hit }: hash = name + generator source + parameters +
//                                contents of the file it lives in and the project files it imports. Change the code and the hash changes, so the cache invalidates itself.
//                                Engine files count too: names imported from the engine entry (index.js / threedog), such as mergeColored, are traced to the file that defines them (with the engine files it imports),
//                                without hashing the whole engine (otherwise changing any engine code would invalidate every cache). node_modules does not count.
//                                External variables a generator uses (closures) are not in its source: the caller must put them in params (see Assets.cached, internal)
//   GET/PUT /__threedog/cache/<key>.<ext>   read/write this workspace's .threedog/cache/<key>.<ext> (any extension; "hit" counts any of them). Total bytes are capped at maxBytes (default 2 GB):
//                                the least recently used (reads count) go first, using an in-memory index built once at startup (cache-store.js)
//   GET/POST /__threedog/cache/actions   the generation action table (key → [outHash, bytes, ms, uses?], core/gen/store.js): GET gives { actions, blobs } (blobs: the outHash.bin files held), POST merges a batch; kept in memory, saved as actions.json
//   GET /__threedog/bake-lists        for the bake page of npm run bake: { baked: URL of the module holding toGLB, lists: [{ url, from }] }
//   GET /models/baked/index.json     returns {} when nothing has been baked yet (not a 404)
//   import gens from 'virtual:threedog-gen'   procedural generator kinds (engine.gen): static imports of every *.js in the gen folders (default picture/gen, and examples/*/picture/gen in the engine package), each with its
//                                code hash (the module file and the project files it imports, keyOf.filesHash). Static, so the gen worker (modules/gen/genWorker.js imports
//                                the same virtual module) bundles the generators and their helpers in a build too; a bare new URL('x.js') would be copied as an asset and its imports lost
// When building (npm run build):
//   gen/keys.json (genKeys): the code hash of every generator kind, the hash of the other sources and of the files the kinds read, for the cache keys on a player's machine
//   stale baked files in public/models/baked/index.json (generator code changed) → error, telling you to run npm run bake
//   with no bake list, outputs an empty {}
//
//   Installed automatically by gameConfig (./gameConfig.js); paths (engine entry, add-ons) are read from ../paths.mjs. File paths in hashes are relative to the repo root.
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { resolve, relative, dirname, extname, basename, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { isTrustedPage, readBody } from './local.js';
import { createCacheStore, parseCacheName } from './cache-store.js';
import { ROOT as REPO, abs, rel, within, posix, ENGINE_PKG, INDEX_JS_REL, BAKED_REL, ENGINE_CODE_DIRS_REL, optionalEntry, SKIP_DIRS as SKIP_DIR_NAMES } from '../paths.mjs';

const SKIP_DIRS = new Set(SKIP_DIR_NAMES);
const normPath = p => process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p);
// When looking for generator source the engine source is not searched (generators live in the game, its picture/ folder included)
const ENGINE_CODE = new Set(ENGINE_CODE_DIRS_REL.map(p => normPath(abs(p))));
const BARREL = normPath(abs(INDEX_JS_REL));
const NAMED_RE = /(?:import|export)\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g;
const names = (list, side = 0) => list.split(',').map(x => x.trim().split(/\s+as\s+/).at(side)).filter(Boolean);
const SRC_EXT = new Set(['.js', '.mjs', '.ts']);
const IMPORT_RE = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s*['"]([^'"]+)['"]/g;
const sha = s => createHash('sha1').update(s).digest('hex');

/** Read project source files (cached by modification time) */
function makeReader() {
  const files = new Map();   // path → { mtime, text, hash }
  return path => {
    const m = statSync(path).mtimeMs, c = files.get(path);
    if (c && c.mtime === m) return c;
    const text = readFileSync(path, 'utf8'), v = { mtime: m, text, hash: sha(text) };
    files.set(path, v); return v;
  };
}

/** Hash helpers for generators (shared by the dev server, the build check and npm run bake). root is the workspace directory (engine package or a game) */
export function keyMaker(root) {
  // Directory to search: this workspace only. A game's models live in its own folder (its picture/ included), so no other folder holds
  // generator source the game uses
  const read = makeReader();
  let list = null, listAt = 0;
  const walk = () => {
    if (list && Date.now() - listAt < 1000) return list;
    list = []; listAt = Date.now();
    (function w(d) {
      for (const f of readdirSync(d, { withFileTypes: true })) {
        const p = resolve(d, f.name);
        if (f.isDirectory()) { if (!SKIP_DIRS.has(f.name) && !ENGINE_CODE.has(normPath(p)) && !f.name.startsWith('.')) w(p); }
        else if (SRC_EXT.has(extname(f.name))) list.push(p);
      }
    })(root);
    return list;
  };
  const resolveSpec = (file, spec) => {
    if (spec === ENGINE_PKG) return abs(INDEX_JS_REL);                                          // a game's import 'threedog'
    const opt = optionalEntry(spec);
    if (opt) return opt;                                                                       // an add-on (@threedog/terrain-noise)
    if (!/^\.{1,2}\/|^\//.test(spec)) return null;
    let p = spec.startsWith('/') ? resolve(root, '.' + spec) : resolve(dirname(file), spec);
    if (!extname(p) && existsSync(p + '.js')) p += '.js';
    // Native can launch a standalone game by absolute path from the tools checkout.
    // Follow that game's helpers as well as workspace and engine sources.
    const base = within(p, root) ? root : within(p, REPO) ? REPO : null;
    if (!base || relative(base, p).split(/[\\/]/).some(s => SKIP_DIRS.has(s))) return null;
    return p;
  };
  const isBarrel = p => normPath(p) === BARREL;
  /** Which file each name in the entry file comes from */
  const barrelMap = p => {
    const map = new Map();
    for (const m of read(p).text.matchAll(NAMED_RE)) { const src = resolveSpec(p, m[2]); if (src) for (const n of names(m[1], -1)) map.set(n, src); }
    return map;
  };
  const deps = (file, out) => {
    if (out.has(file) || !existsSync(file)) return out;
    out.add(file);
    const text = read(file).text, viaBarrel = new Set();
    // Imports by name from the engine entry: only traced to the files that define those names
    for (const m of text.matchAll(NAMED_RE)) {
      const p = resolveSpec(file, m[2]);
      if (!p || !isBarrel(p)) continue;
      viaBarrel.add(m[2]);
      const map = barrelMap(p);
      for (const n of names(m[1])) { const src = map.get(n); if (src) deps(src, out); }
    }
    for (const m of text.matchAll(IMPORT_RE)) {
      const spec = m[1] || m[2] || m[3];
      if (viaBarrel.has(spec)) continue;
      const p = resolveSpec(file, spec);
      if (p && !isBarrel(p)) deps(p, out);
    }
    return out;
  };
  /** { name, src, params } → { key, files }: files are the file the generator lives in and the files it imports (relative paths) */
  const keyOf = ({ name, src, params = null }) => {
    const found = walk().filter(f => read(f).text.includes(src)), all = new Set();
    for (const f of found) deps(f, all);
    const files = [...all].map(rel).sort();
    const key = sha([name, src, JSON.stringify(params), ...files.map(f => f + ':' + read(resolve(REPO, f)).hash)].join('\0')).slice(0, 16);
    return { key, files };
  };
  /** Content hash of a set of files together with the project files they import (npm run bake uses it to decide "nothing changed") */
  keyOf.filesHash = list => {
    const all = keyOf.depFiles(list.map(f => resolve(REPO, f)));
    return sha([...all].map(f => rel(f) + ':' + read(f).hash).sort().join('\0'));
  };
  /** The files (absolute paths) a set of files stands on: themselves and the project files they import, engine files traced through the entry's names included: the one walk filesHash and the native hot swap share @param {string[]} list */
  keyOf.depFiles = list => { const all = new Set(); for (const f of list) deps(f, all); return all; };
  /** Content hash of every project source file of this workspace except `skip` (absolute paths): the code that is not a generator kind. keys.json `code`: what the part models' keys carry in a release, where no dev server can hash the files one generator imports */
  keyOf.sourcesHash = (skip = []) => {
    const out = new Set(skip.map(normPath));
    return sha(walk().filter(f => !out.has(normPath(f))).map(f => rel(f) + ':' + read(f).hash).sort().join('\0'));
  };
  /** Bake list files (relative to the repo root): the files named bake.js in this workspace (except tests/) */
  keyOf.bakeLists = () => walk().filter(f => basename(f) === 'bake.js' && !relative(root, f).split(/[\\/]/).includes('tests')).map(rel).sort();
  return keyOf;
}

/** Stale items in the bake list (generator code changed, file lost): [{ name, why }] */
export function staleBaked(root, index, keyOf = keyMaker(root)) {
  const dir = resolve(root, 'public/models/baked'), out = [];
  for (const [name, it] of Object.entries(index)) {
    if (!existsSync(resolve(dir, it.file))) out.push({ name, why: 'missing' });
    else if (it.source !== 'file' && keyOf({ ...it, name }).key !== it.key) out.push({ name, why: 'changed' });
  }
  return out;
}

export const GEN_VIRTUAL = 'virtual:threedog-gen', GEN_RESOLVED = '\0' + GEN_VIRTUAL;
/** The name the gen worker imports (engine package.json "imports"): the same kinds, but a build without this plugin still resolves it */
const GEN_WORKER_ID = '#gen-kinds';
const GEN_HOT = 'virtual:threedog-gen-hot', GEN_HOT_RESOLVED = '\0' + GEN_HOT;
/** The page script of the generator hot swap: hands the server's message to every engine.gen of the page (Gen registers itself in the global set; the script cannot import the engine). The gen worker never gets it, so it loads no HMR client */
const GEN_HOT_CODE = `if (import.meta.hot) import.meta.hot.on('threedog:gen', msg => { for (const g of globalThis[Symbol.for('threedog.gens')] ?? []) g.hot(msg).catch(err => console.error('[threedog] gen hot swap failed', err)); });\nif (import.meta.hot) import.meta.hot.on('threedog:gen-files', () => { for (const g of globalThis[Symbol.for('threedog.gens')] ?? []) g.filesChanged()?.catch(err => console.error('[threedog] gen file swap failed', err)); });`;
const GEN_JOB = resolve(dirname(abs(INDEX_JS_REL)), 'modules/gen/genJob.js');
/** The generator kind modules of a workspace: every .js directly in the gen folders, sorted (absolute paths). Rule R84 scans the same list */
export function genModules(root, dirs = GEN_DIRS) {
  return genDirs(root, dirs).flatMap(dir => readdirSync(dir).filter(f => SRC_EXT.has(extname(f))).sort().map(f => resolve(dir, f)));
}
/** A game's generators live in picture/gen. The engine package is one Vite root with several example games, each with its own picture/gen, so one * segment is a folder name: examples/* / picture/gen */
export const GEN_DIRS = ['picture/gen', 'examples/*/picture/gen'];
/** The existing folders the patterns name (absolute paths, one * segment expanded) */
function genDirs(root, dirs) {
  return dirs.flatMap(d => {
    const [head, ...tail] = d.split('*');
    if (!tail.length) return [resolve(root, d)];
    const base = resolve(root, head);
    return existsSync(base) ? readdirSync(base, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => resolve(base, e.name, tail.join('*').replace(/^[\/]/, ''))) : [];
  }).filter(existsSync);
}
/** The code hash of every generator kind file (absolute path -> sha1): the file and the project files it imports. The page bundle's marks, gen/keys.json and the native hot swap read this one list @param {string[]} files */
export const kindHashes = (files, keyOf) => new Map(files.map(f => [f, keyOf.filesHash([rel(f)])]));
/** The keys whose hash a save changed, added or removed (kind files, or the files kinds read as inputs): the one rule both hosts (the vite plugin and the native watcher) swap by. Empty = nothing a kind reads changed @param {Map<string,string>} was @param {Map<string,string>} now */
export const changedKeys = (was, now) => [...new Set([...was.keys(), ...now.keys()])].filter(f => was.get(f) !== now.get(f));

/** The project files the generator kinds of a workspace are made of (absolute paths): the kind files and the helpers they import, not the engine's own files (those are one shared instance, never loaded again). What the native host loads again when a kind changes and watches for changes */
export function genDepFiles(root, dirs = GEN_DIRS, keyOf = keyMaker(root)) {
  const engine = [...ENGINE_CODE].map(d => d + sep);
  return new Set([...keyOf.depFiles(genModules(root, dirs))].filter(f => !engine.some(d => normPath(f).startsWith(d))));
}

/**
 * gen/keys.json of a release: what a player machine's cache keys are made from, written at build time because the player has no Node and no dev server to hash files.
 *   kinds  generator kind file (repo-relative) -> code hash: the file and every project file it imports (keyOf.filesHash), the same values the bundle marks its kinds with
 *   code   hash of every other project source file: the part models (engine.assets builders) a far stand-in merged are hashed with it, so a changed helper a builder imports is not missed
 *   files  baked model files (public/models/baked) and the files the kinds read as inputs (`file: 'path'` literals in a kind, relative to public/) -> content hash
 * shortcut: `code` is one hash for all non-generator sources, so any such edit makes every stand-in merge again after an update; per-builder hashes need the builders found at build time
 */
/** The content hash of a file under public/ (a gen file input; sub: another folder the host reads files from, the native host's is the game folder itself), or null when there is none or the path leaves it @param {string} root @param {string} path @param {string} [sub] */
export function publicFileHash(root, path, sub = 'public') {
  const pub = resolve(root, sub), f = resolve(pub, path);
  return f.startsWith(pub + sep) && existsSync(f) && statSync(f).isFile() ? sha(readFileSync(f)) : null;
}
/** The literal paths written as `file: '<path>'` in the kind files (a path built at run time is not found) @param {string[]} mods */
export const fileInputPaths = mods => [...new Set(mods.flatMap(f => [...readFileSync(f, 'utf8').matchAll(/\bfile\s*:\s*(['"])([^'"\\]+)\1/g)].map(m => m[2])))];
/** path -> content hash of every listed file input that exists (sub: the folder the paths are relative to) @param {string} root @param {string[]} mods @param {string} [sub] */
export const fileInputHashes = (root, mods, sub = 'public') => new Map(fileInputPaths(mods).map(p => [p, publicFileHash(root, p, sub)]).filter(([, h]) => h));
export function genKeys(root, keyOf, dirs = GEN_DIRS) {
  const mods = genModules(root, dirs), hashes = kindHashes(mods, keyOf), files = {};
  const bakedDir = resolve(root, 'public/models/baked'), idx = resolve(bakedDir, 'index.json');
  if (existsSync(idx)) for (const it of Object.values(JSON.parse(readFileSync(idx, 'utf8')))) if (it?.file && existsSync(resolve(bakedDir, it.file))) files['models/baked/' + it.file] = sha(readFileSync(resolve(bakedDir, it.file)));
  // shortcut: a file input is found as a `file: '<literal path>'` in the kind's own source, a path built at run time is not listed (the page then hashes the bytes it fetched); upgrade when kinds name files in helpers
  for (const [p, h] of fileInputHashes(root, mods)) files[p] = h;
  return { v: 1, kinds: Object.fromEntries(mods.map(f => [rel(f), hashes.get(f)])), code: keyOf.sourcesHash(mods), files };
}

/** Source of virtual:threedog-gen: { kind name: module }; the vite plugin below and the native host's module hook (packages/native/src/three-src-hooks.mjs) both build it here, each module marked with its code hash (genJob.js bundledKinds). Namespace imports: a helper beside the kinds
 *  (picture/gen/streets.js) has no default export and is left out of the list, but still bundled through the kinds that import it */
export function genIndex(root, dirs = GEN_DIRS, keyOf = keyMaker(root)) {
  const files = genModules(root, dirs), hashes = kindHashes(files, keyOf);
  // Only generator kinds need a default export. A static namespace.default read
  // produces a missing-export diagnostic for every named-only helper.
  return [`import { bundledKinds } from ${JSON.stringify(posix(GEN_JOB))};`,
    ...files.map((f, i) => `import * as m${i} from ${JSON.stringify(posix(f))};`),
    `export default bundledKinds([${files.map((f, i) => `[Reflect.get(m${i}, "default"), ${JSON.stringify(hashes.get(f).slice(0, 16))}]`).join(', ')}]);`, ''].join('\n');
}

/**
 * virtual:threedog-gen for the page and for the gen worker. gameConfig puts it in plugins and in worker.plugins: vite builds a worker bundle with worker.plugins only,
 * so without the second the worker could not resolve the virtual module in a build. gen: the folders whose .js files are generator kinds.
 * Dev hot swap: when a kind file or a project file it imports changes, the page is not reloaded; the server sends 'threedog:gen' { url, files } with the url of the virtual module built
 * again (every changed module in it carries its own ?t=, vite's usual HMR stamp), and engine.gen loads it, gives the same url to the gen worker, and swaps what is drawn (Gen.hot).
 */
export function threedogGen({ gen = GEN_DIRS } = {}) {
  let root = process.cwd(), keyOf = null, refresh;
  return {
    name: 'threedog-gen',
    enforce: 'pre',   // '#gen-kinds' is a package import that vite's own resolver would answer with noKinds.js before a plain plugin saw it
    configResolved(c) { root = c.root; keyOf = keyMaker(root); },
    resolveId(id) { return id === GEN_VIRTUAL || id === GEN_WORKER_ID ? GEN_RESOLVED : id === GEN_HOT ? GEN_HOT_RESOLVED : null; },
    load(id) { return id === GEN_RESOLVED ? genIndex(root, gen, keyOf) : id === GEN_HOT_RESOLVED ? GEN_HOT_CODE : null; },
    transformIndexHtml(html, ctx) { return ctx.server ? [{ tag: 'script', attrs: { type: 'module', src: '/@id/__x00__' + GEN_HOT }, injectTo: 'body' }] : []; },
    configureServer(server) {
      // the code hash of every kind file as the page has it: a save that changes none (a comment in a file nobody imports) swaps nothing
      let hashes = kindHashes(genModules(root, gen), keyOf);
      // the files kinds read as inputs live in public/, which vite does not watch: watch the listed ones, and when one's content hash changes the page asks the hashes again (engine.gen.filesChanged)
      let fileHashes = fileInputHashes(root, genModules(root, gen));
      const pub = posix(resolve(root, 'public')) + '/';
      const watchFiles = () => server.watcher.add([...fileInputPaths(genModules(root, gen))].map(p => resolve(root, 'public', p)));
      const fileEvent = f => {
        if (!posix(f).startsWith(pub)) return;
        const now = fileInputHashes(root, genModules(root, gen));
        if (!changedKeys(fileHashes, now).length) return;
        fileHashes = now;
        server.ws.send({ type: 'custom', event: 'threedog:gen-files', data: {} });
      };
      watchFiles();
      for (const ev of ['change', 'add', 'unlink']) server.watcher.on(ev, fileEvent);
      refresh = () => {
        const next = kindHashes(genModules(root, gen), keyOf);
        const changed = changedKeys(hashes, next);
        hashes = next;
        if (changed.length) {
          watchFiles();
          fileHashes = fileInputHashes(root, [...next.keys()]);
        }
        return changed.map(rel);
      };
      // Vite only calls handleHotUpdate for edits. A changed file list must advance the same snapshot.
      const relist = f => {
        const path = resolve(f);
        if (!SRC_EXT.has(extname(path))) return;
        if (!hashes.has(path) && !genDirs(root, gen).includes(dirname(path))) return;
        if (!refresh().length) return;
        const m = server.moduleGraph.getModuleById(GEN_RESOLVED);
        if (m) server.moduleGraph.invalidateModule(m);
      };
      server.watcher.on('add', relist); server.watcher.on('unlink', relist);
    },
    handleHotUpdate({ modules, server, timestamp }) {
      const files = refresh?.();
      if (!files?.length) return;
      // stamp the changed modules and everything that imports them (the virtual module included) as updated now: the rebuilt virtual module imports the changed ones with ?t=
      const graph = server.environments.client.moduleGraph, virtual = graph.getModuleById(GEN_RESOLVED);
      for (const m of [...modules.map(m => graph.getModuleById(m.id)), virtual]) if (m) graph.invalidateModule(m, new Set(), timestamp, true);   // ctx.modules are the mixed-environment nodes: ask the client graph for its own
      server.ws.send({ type: 'custom', event: 'threedog:gen', data: { url: server.config.base + '@id/__x00__' + GEN_VIRTUAL + '?t=' + timestamp, files } });
      // Only suppress Vite's reload if all import paths end at the generator boundary.
      const seen = new Set();
      const usedByPage = m => {
        if (m === virtual || seen.has(m)) return false;
        seen.add(m);
        return !m.importers.size || [...m.importers].some(usedByPage);
      };
      if (!modules.some(m => usedByPage(graph.getModuleById(m.id) ?? m))) return [];
    },
  };
}

const STRINGS = {
  stale: 'Baked files are stale (generator code changed or a file is missing): {list}\nRun npm run bake first (it only re-bakes what changed), then build.',
};

/** maxBytes: the dev cache cap; gen: the same folders as threedogGen({ gen }) (gen/keys.json lists the kinds there) */
export default function threedogCache({ maxBytes = 2 * 1024 ** 3, gen = GEN_DIRS } = {}) {
  let root = process.cwd(), base = '/', keyOf = null, command = 'serve', store = null;
  const cacheDir = () => resolve(root, '.threedog/cache');
  const indexFile = () => resolve(root, 'public/models/baked/index.json');
  return {
    name: 'threedog-cache',
    configResolved(c) { root = c.root; base = c.base; command = c.command; keyOf = keyMaker(root); store = createCacheStore({ dir: cacheDir(), maxBytes }); },
    configureServer(server) {
      server.httpServer?.on('close', () => store.flush());   // 防抖里还没落盘的索引在服务停时写掉
      server.middlewares.use(async (req, res, next) => {
        const path = req.url.split('?')[0];
        if (path === base + 'models/baked/index.json' && !existsSync(indexFile())) { res.setHeader('Content-Type', 'application/json'); return res.end('{}'); }
        if ((path === '/__threedog/bake-lists' || path.startsWith('/__threedog/cache/')) && !isTrustedPage(req)) { res.statusCode = 403; return res.end(); }
        if (path === '/__threedog/bake-lists') {   // modules the bake page (packages/tools/bake-page.js) loads: absolute paths go through vite's /@fs/
          const fsUrl = f => '/@fs' + abs(f).replace(/\\/g, '/').replace(/^(?!\/)/, '/');
          res.setHeader('Content-Type', 'application/json');
          return res.end(JSON.stringify({ baked: fsUrl(BAKED_REL), lists: keyOf.bakeLists().map(f => ({ url: fsUrl(f), from: f })) }));
        }
        if (!path.startsWith('/__threedog/cache/')) return next();
        try {
          const name = path.slice('/__threedog/cache/'.length);
          if (name === 'key' && req.method === 'POST') {
            const { key, files } = keyOf(JSON.parse(await readBody(req, 64 * 1024 * 1024)));
            res.setHeader('Content-Type', 'application/json');
            return res.end(JSON.stringify({ key, files, hit: store.has(key) }));
          }
          if (name === 'file' && req.method === 'POST') {
            const hash = publicFileHash(root, JSON.parse(await readBody(req, 64 * 1024)).path);
            if (!hash) { res.statusCode = 404; return res.end(); }
            res.setHeader('Content-Type', 'application/json');
            return res.end(JSON.stringify({ hash }));
          }
          if (name === 'actions') {   // the generation action table (core/gen/store.js): GET the whole table + which outHash blobs exist, POST a batch of new entries
            if (req.method === 'POST') { store.record(JSON.parse(await readBody(req, 64 * 1024 * 1024))); return res.end('ok'); }
            res.setHeader('Content-Type', 'application/json');
            return res.end(JSON.stringify(store.actions()));
          }
          const id = parseCacheName(name);
          if (!id) return next();
          if (req.method === 'PUT') { store.write(id.key, id.ext, await readBody(req, 64 * 1024 * 1024)); return res.end('ok'); }
          const bytes = store.ext(id.key) === id.ext ? store.read(id.key) : null;
          if (!bytes) return next();
          res.setHeader('Content-Type', id.ext === 'glb' ? 'model/gltf-binary' : 'application/octet-stream');
          res.end(bytes);
        } catch (err) { res.statusCode = 500; res.end(String(err)); }
      });
    },
    buildStart() {
      if (command !== 'build' || !existsSync(indexFile())) return;
      const bad = staleBaked(root, JSON.parse(readFileSync(indexFile(), 'utf8')), keyOf);
      if (bad.length) this.error(STRINGS.stale.replace('{list}', bad.map(b => b.name).join(', ')));
    },
    generateBundle() {
      if (!existsSync(indexFile())) this.emitFile({ type: 'asset', fileName: 'models/baked/index.json', source: '{}' });
      if (genModules(root, gen).length) this.emitFile({ type: 'asset', fileName: 'gen/keys.json', source: JSON.stringify(genKeys(root, keyOf, gen)) });
    },
  };
}
