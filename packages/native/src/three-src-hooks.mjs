import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const req = createRequire(import.meta.url);
const find = p => pathToFileURL(req.resolve(p)).href;
const WEBGPU = find('three/src/Three.WebGPU.js');
export const MAP = { three: WEBGPU, 'three/webgpu': WEBGPU, 'three/tsl': find('three/src/Three.TSL.js') };
const THREE_ALIAS = { three: 'three/src/Three.WebGPU.js', 'three/webgpu': 'three/src/Three.WebGPU.js', 'three/tsl': 'three/src/Three.TSL.js' };

// Optional prebuilt single-file Three.js bundle (packages/native/build/three-src-bundle.mjs + three-shims/*.mjs) for fast cold start.
// Every bundled specifier maps to a real file:// shim re-exporting from one module instance, preserving singleThreeGuard and sync createRequire().
const BUNDLE_PATH = resolvePath(here, '../build/three-src-bundle.mjs');
const BUNDLE_META_PATH = resolvePath(here, '../build/three-src-bundle.json');
const SHIMS_DIR = resolvePath(here, '../build/three-shims');
let _bundleUrls = null;
if (process.env.THREEDOG_NO_THREE_BUNDLE !== '1' && existsSync(BUNDLE_PATH) && existsSync(BUNDLE_META_PATH) && existsSync(SHIMS_DIR)) {
  try {
    const meta = JSON.parse(readFileSync(BUNDLE_META_PATH, 'utf8'));
    const threePkgPath = resolvePath(dirname(req.resolve('three/src/Three.WebGPU.js')), '../package.json');
    const threeVer = existsSync(threePkgPath) ? JSON.parse(readFileSync(threePkgPath, 'utf8')).version : null;
    if (meta?.entries && (!threeVer || meta.version === threeVer)) {
      const urls = Object.create(null);
      for (const [spec, file] of Object.entries(meta.entries)) {
        if (typeof file !== 'string' || !existsSync(join(SHIMS_DIR, file))) throw Error('Incomplete Three bundle');
        urls[spec] = pathToFileURL(join(SHIMS_DIR, file)).href;
      }
      _bundleUrls = urls;
    }
  } catch { /* ignore corrupt/stale bundle meta and fall back to loose three/src files */ }
}
function bundledUrl(specifier) {
  if (!_bundleUrls) return null;
  const canonical = THREE_ALIAS[specifier] ?? specifier;
  return _bundleUrls[canonical] ?? null;
}

// Map workspace packages directly to sibling folders when running inside the monorepo or a worktree so one module instance is shared.
const packagesDir = join(here, '../..');
const repoRootPkg = join(here, '../../..', 'package.json');
const repoRootPkgUrl = existsSync(repoRootPkg) ? pathToFileURL(repoRootPkg).href : null;
const EXPORT_CONDITIONS = ['import', 'node', 'module-sync', 'default'];

function pickExportPath(entry) {
  if (typeof entry === 'string') return entry;
  if (Array.isArray(entry)) {
    for (const item of entry) {
      const hit = pickExportPath(item);
      if (hit) return hit;
    }
    return null;
  }
  if (entry && typeof entry === 'object') {
    for (const cond of EXPORT_CONDITIONS) {
      if (cond in entry) {
        const hit = pickExportPath(entry[cond]);
        if (hit) return hit;
      }
    }
  }
  return null;
}

function matchExportMap(exp, sub) {
  if (exp === undefined || exp === null) return null;
  if (typeof exp === 'string' || Array.isArray(exp) || !Object.keys(exp).some(k => k.startsWith('.'))) {
    return sub === '.' ? pickExportPath(exp) : null;
  }
  if (sub in exp) return pickExportPath(exp[sub]);
  const wildcards = Object.keys(exp)
    .filter(k => k.includes('*'))
    .sort((a, b) => b.indexOf('*') - a.indexOf('*'));
  for (const key of wildcards) {
    const star = key.indexOf('*');
    const pre = key.slice(0, star), suf = key.slice(star + 1);
    if (sub.startsWith(pre) && sub.endsWith(suf) && sub.length >= key.length - 1) {
      const match = sub.slice(pre.length, sub.length - suf.length);
      if (match.includes('\\') || match.split('/').some(seg => seg === '.' || seg === '..')) return null;
      const target = pickExportPath(exp[key]);
      if (target) return target.replaceAll('*', match);
    }
  }
  return null;
}

function scanWorkspacePackages() {
  const map = new Map();
  if (!existsSync(packagesDir)) return map;
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(packagesDir, entry.name);
    const pkgPath = join(dir, 'package.json');
    if (!existsSync(pkgPath)) continue;
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (pkg?.name === 'threedog' || pkg?.name === 'threedog-native' || pkg?.name?.startsWith('@threedog/')) {
        map.set(pkg.name, { dir, exports: pkg.exports ?? null, main: pkg.main || 'index.js' });
      }
    } catch { /* skip unreadable package manifests */ }
  }
  return map;
}

const workspacePackages = scanWorkspacePackages();

export function resolveWorkspace(specifier) {
  if (specifier === '@threedog/native' || specifier === 'threedog-native') {
    const abs = resolvePath(here, 'index.js');
    return existsSync(abs) ? pathToFileURL(abs).href : null;
  }
  if (specifier === '@threedog/native/register' || specifier === 'threedog-native/register') {
    const abs = resolvePath(here, 'register.js');
    return existsSync(abs) ? pathToFileURL(abs).href : null;
  }
  let pkgName = null, sub = '.';
  if (specifier === 'threedog') pkgName = 'threedog';
  else if (specifier.startsWith('threedog-native/')) {
    pkgName = 'threedog-native';
    sub = './' + specifier.slice('threedog-native/'.length);
  } else if (specifier.startsWith('threedog/')) {
    pkgName = 'threedog';
    sub = './' + specifier.slice('threedog/'.length);
  } else if (specifier.startsWith('@threedog/')) {
    const rest = specifier.slice('@threedog/'.length);
    const slash = rest.indexOf('/');
    if (slash < 0) pkgName = specifier;
    else {
      pkgName = '@threedog/' + rest.slice(0, slash);
      sub = './' + rest.slice(slash + 1);
    }
  } else {
    return null;
  }
  const info = workspacePackages.get(pkgName);
  if (!info) return null;
  const rel = matchExportMap(info.exports, sub) ?? (info.exports === null && sub === '.' ? info.main : null);
  if (!rel) return null;
  const abs = resolvePath(info.dir, rel);
  const relPath = relative(info.dir, abs);
  if (!relPath || relPath === '.' || relPath.startsWith('..') || isAbsolute(relPath)) return null;
  return existsSync(abs) && statSync(abs).isFile() ? pathToFileURL(abs).href : null;
}

/**
 * The bare specifiers the runtime routes itself: three and every three/* subpath (resolved from native's own copy, so there is one three instance),
 * and the workspace packages (threedog, its exported subpaths, @threedog/*). A file: url, or null when Node resolves it from the importing file.
 * tools/pack.mjs traces with this same function, so a package carries the files the runtime loads.
 * @param {string} specifier @returns {string | null}
 */
export function routeBare(specifier) {
  if (MAP[specifier]) return MAP[specifier];
  // createRequire, not import.meta.resolve (missing on the hooks thread): three's subpath exports are plain strings, so the require and import answers are the same file
  if (specifier.startsWith('three/')) return find(specifier);
  return resolveWorkspace(specifier);
}

// virtual:threedog-gen, the generator kinds of engine.gen (picture/gen/*.js): the same source the vite plugin builds (genIndex in tools/vite/vite-threedog-cache.js).
// The game root is the folder holding picture/gen: the worker gets it from register's data (nativeHost), the main thread finds it above the importing file.
// Hot swap: the module's identity is its url, so a rebuilt one is `virtual:threedog-gen?root=<root>&v=<n>` (genUrl). Node keeps a module for as long as its url is the same, so every
// project file the kinds are made of (genDepFiles) is imported with the same ?v= as the file that imports it: one version of the kinds is one set of fresh modules, the engine's own files stay shared.
const GEN_VIRTUAL = 'virtual:threedog-gen';
let gameRoot = null;
export function initialize(data) { gameRoot = data?.gameRoot ?? null; }
/** The url of the generator kinds of a game folder; version 0 is the first load @param {string} root @param {number} [v] */
export const genUrl = (root, v = 0) => `${GEN_VIRTUAL}?root=${encodeURIComponent(root)}${v ? `&v=${v}` : ''}`;
function genRoot(parentURL) {
  if (gameRoot) return gameRoot;
  for (let d = parentURL?.startsWith('file:') ? dirname(fileURLToPath(parentURL)) : null; d; d = dirname(d) === d ? null : dirname(d)) if (existsSync(join(d, 'picture/gen'))) return d;
  throw new Error(`${GEN_VIRTUAL}: no picture/gen folder above ${parentURL}`);
}
const versionOf = url => /[?&#]v=(\d+)/.exec(url ?? '')?.[1] ?? null;
const lower = p => p.toLowerCase();
const genFiles = new Map();   // game root -> the project files its kinds are made of (set when the virtual module is loaded, before any of them is resolved)
/** Gives a file of the kinds the version of the module that imports it, so a changed file (and what it imports) is really read again */
function withVersion(r, parentURL) {
  const v = versionOf(parentURL);
  if (!v || !r.url.startsWith('file:') || r.url.includes('?')) return r;
  const file = lower(fileURLToPath(r.url));
  return [...genFiles.values()].some(set => set.has(file)) ? { ...r, url: `${r.url}?v=${v}` } : r;
}

export async function resolve(specifier, context, next) {
  if (specifier === GEN_VIRTUAL || specifier === '#gen-kinds') return { url: genUrl(genRoot(context.parentURL)), shortCircuit: true };
  if (specifier.startsWith(GEN_VIRTUAL + '?')) return { url: specifier, shortCircuit: true };   // a rebuilt one (Gen.hot), already named by genUrl
  // the generated source imports kind files by drive path ("C:/..."), which vite takes and Node does not
  if (/^[A-Za-z]:[\\/]/.test(specifier)) return withVersion({ url: pathToFileURL(resolvePath(specifier)).href, shortCircuit: true }, context.parentURL);
  const routed = routeBare(specifier);
  if (routed) return { url: routed, shortCircuit: true };
  try {
    return withVersion(await next(specifier, context), context.parentURL);
  } catch (err) {
    // Allow standalone game folders without local node_modules to resolve dependencies from native's tree and the monorepo root.
    if (err?.code === 'ERR_MODULE_NOT_FOUND' && !specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.startsWith('file:')) {
      try {
        return await next(specifier, { ...context, parentURL: import.meta.url });
      } catch (nativeErr) {
        if (nativeErr?.code === 'ERR_MODULE_NOT_FOUND' && repoRootPkgUrl) {
          try {
            return await next(specifier, { ...context, parentURL: repoRootPkgUrl });
          } catch (rootErr) {
            if (rootErr?.code === 'ERR_MODULE_NOT_FOUND') throw err;
            throw rootErr;
          }
        }
        if (nativeErr?.code === 'ERR_MODULE_NOT_FOUND') throw err;
        throw nativeErr;
      }
    }
    throw err;
  }
}

export async function load(url, context, next) {
  if (!url.startsWith(GEN_VIRTUAL + '?')) return next(url, context);
  const { genIndex, genDepFiles } = await import('../../tools/vite/vite-threedog-cache.js');
  const root = new URLSearchParams(url.slice(url.indexOf('?') + 1)).get('root');
  genFiles.set(root, new Set([...genDepFiles(root)].map(lower)));
  return { format: 'module', source: genIndex(root), shortCircuit: true };
}

function genDataUrl(genSpecifier) {
  const qs = genSpecifier.slice(genSpecifier.indexOf('?') + 1);
  const params = new URLSearchParams(qs);
  const root = params.get('root');
  const { genIndex, genDepFiles } = req('../../tools/vite/vite-threedog-cache.js');
  genFiles.set(root, new Set([...genDepFiles(root)].map(lower)));
  const b64 = Buffer.from(genIndex(root), 'utf8').toString('base64');
  return `data:text/javascript;base64,${b64}#${qs}`;
}

/** Synchronous resolve hook for Node 22 registerHooks() (avoids async loader worker thread & IPC overhead, and avoids Node 22 load-hook CJS bug). */
export function resolveSync(specifier, context, next) {
  if (specifier === GEN_VIRTUAL || specifier === '#gen-kinds') return { url: genDataUrl(genUrl(genRoot(context.parentURL))), format: 'module', shortCircuit: true };
  if (specifier.startsWith(GEN_VIRTUAL + '?')) return { url: genDataUrl(specifier), format: 'module', shortCircuit: true };
  if (/^[A-Za-z]:[\\/]/.test(specifier)) return withVersion({ url: pathToFileURL(resolvePath(specifier)).href, shortCircuit: true }, context.parentURL);
  const bundled = bundledUrl(specifier);
  if (bundled) return { url: bundled, format: 'module', shortCircuit: true };
  const routed = routeBare(specifier);
  if (routed) return { url: routed, shortCircuit: true };
  try {
    return withVersion(next(specifier, context), context.parentURL);
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND' && !specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.startsWith('file:')) {
      try {
        return next(specifier, { ...context, parentURL: import.meta.url });
      } catch (nativeErr) {
        if (nativeErr?.code === 'ERR_MODULE_NOT_FOUND' && repoRootPkgUrl) {
          try {
            return next(specifier, { ...context, parentURL: repoRootPkgUrl });
          } catch (rootErr) {
            if (rootErr?.code === 'ERR_MODULE_NOT_FOUND') throw err;
            throw rootErr;
          }
        }
        if (nativeErr?.code === 'ERR_MODULE_NOT_FOUND') throw err;
        throw nativeErr;
      }
    }
    throw err;
  }
}

/** Synchronous load hook for Node 22 registerHooks(). */
export function loadSync(url, context, next) {
  if (!url.startsWith(GEN_VIRTUAL + '?')) return next(url, context);
  const { genIndex, genDepFiles } = req('../../tools/vite/vite-threedog-cache.js');
  const root = new URLSearchParams(url.slice(url.indexOf('?') + 1)).get('root');
  genFiles.set(root, new Set([...genDepFiles(root)].map(lower)));
  return { format: 'module', source: genIndex(root), shortCircuit: true };
}
