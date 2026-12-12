import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve as resolvePath } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const find = p => pathToFileURL(createRequire(import.meta.url).resolve(p)).href;
const WEBGPU = find('three/src/Three.WebGPU.js');
export const MAP = { three: WEBGPU, 'three/webgpu': WEBGPU, 'three/tsl': find('three/src/Three.TSL.js') };

// Map workspace packages directly to sibling folders when running inside the monorepo or a worktree so one module instance is shared.
const engineDir = join(here, '../../engine');
const postDir = join(here, '../../post-effects');
const noiseDir = join(here, '../../terrain-noise');
const engineExports = existsSync(join(engineDir, 'package.json'))
  ? JSON.parse(readFileSync(join(engineDir, 'package.json'), 'utf8')).exports || {}
  : null;

export function resolveWorkspace(specifier) {
  if (engineExports) {
    if (specifier === 'threedog') return pathToFileURL(join(engineDir, 'index.js')).href;
    if (specifier.startsWith('threedog/')) {
      const sub = './' + specifier.slice('threedog/'.length);
      const entry = engineExports[sub];
      const rel = typeof entry === 'string' ? entry : entry?.default;
      if (rel) return pathToFileURL(join(engineDir, rel)).href;
    }
  }
  if (specifier === '@threedog/post-effects' && existsSync(join(postDir, 'index.js'))) {
    return pathToFileURL(join(postDir, 'index.js')).href;
  }
  if (specifier === '@threedog/terrain-noise' && existsSync(join(noiseDir, 'index.js'))) {
    return pathToFileURL(join(noiseDir, 'index.js')).href;
  }
  return null;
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
const versionOf = url => /[?&]v=(\d+)/.exec(url ?? '')?.[1] ?? null;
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
    // Allow standalone game folders without local node_modules to resolve dependencies from native's tree.
    if (err?.code === 'ERR_MODULE_NOT_FOUND' && !specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.startsWith('file:')) {
      return next(specifier, { ...context, parentURL: import.meta.url });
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
