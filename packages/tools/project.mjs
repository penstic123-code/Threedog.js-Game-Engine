// Which project a command runs in (helper of paths.mjs, which re-exports TOOLS and project): the monorepo, or a game that installed threedog from npm.
// Lives next to paths.mjs so TOOLS (the folder of this file) and the createRequire fallback resolve the same as they did there.
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, dirname, sep, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/** The tools package folder (where this file lives) */
export const TOOLS = realpathSync(dirname(fileURLToPath(import.meta.url)));
export const readJson = f => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const MONO = (() => { const r = resolve(TOOLS, '..', '..'); return readJson(join(r, 'packages', 'engine', 'package.json'))?.name === 'threedog' ? r : null; })();
export const subdirs = d => existsSync(d) ? readdirSync(d, { withFileTypes: true }).filter(x => x.isDirectory() && x.name !== 'node_modules' && !x.name.startsWith('.')).map(x => join(d, x.name)).sort() : [];

// Inspect command positions only. A Vite URL, config or log message may itself
// end in "threedog-native". Keep quoted paths intact, including Windows paths.
function startsNative(script) {
  if (typeof script !== 'string') return false;
  const tokens = script.match(/"[^"]*"|'[^']*'|[^\s"'&|;]+|[&|;]+/g) ?? [];
  const word = i => (tokens[i] ?? '').replace(/^(['"])(.*)\1$/, '$2').replaceAll('\\', '/');
  const command = i => word(i).split('/').at(-1).toLowerCase();
  for (let i = 0; i < tokens.length; i++) {
    if (i && !/^[&|;]+$/.test(tokens[i - 1])) continue;
    let at = i;
    if (/^cmd(?:\.exe)?$/.test(command(at)) && /^\/c$/i.test(word(at + 1))) at += 2;
    while (/^\w+=/.test(word(at))) at++;
    const tool = command(at);
    if (/^node(?:\.exe)?$/.test(tool)) {
      at++;
      while (/^--(?:enable-source-maps|no-warnings|trace-warnings)$/.test(word(at))) at++;
    } else if (/^npx(?:\.cmd)?$/.test(tool)) {
      at++;
      if (/^(?:--no-install|--yes|-y)$/.test(word(at))) at++;
    }
    if (/^threedog-native(?:\.mjs|\.cmd)?$/.test(command(at))) return true;
    if (/(?:^|\/)\.threedog\/run\.mjs$/.test(word(at)) && word(at + 1) === 'native') return true;
  }
  return false;
}

// A standalone Native project invokes the CLI by path and needs no npm dependencies.
export function nativeProject(dir, pkg = readJson(join(dir, 'package.json'))) {
  if (!pkg) return false;
  // The portable launcher is the project marker even if the author changes npm scripts.
  return existsSync(join(dir, '.threedog', 'run.mjs')) || startsNative(pkg.scripts?.start);
}

/** Host selection is independent of shader syntax. A browser page can load any module name. */
export function projectPlatform(dir) {
  const pkg = readJson(join(dir, 'package.json'));
  if (nativeProject(dir, pkg)) return 'native';
  // The engine's own example index is the CLI fallback outside a game.
  if (pkg?.name === 'threedog') return null;
  return ['index.html', 'main.js', 'src/main.js'].some(f => existsSync(join(dir, f))) ? 'web' : null;
}

/** Prefer the starter's own dispatcher. That project may have no CLI on PATH. */
export function nativeCommands(dir, nativeDir) {
  if (dir && existsSync(join(dir, '.threedog', 'run.mjs'))) return { schema: 'node .threedog/run.mjs native --schema ', ctl: 'node .threedog/run.mjs native --ctl ', tools: 'node .threedog/run.mjs tools ' };
  const pkg = nativeDir && dir && readJson(join(dir, 'package.json'));
  const ctl = pkg && nativeProject(dir, pkg) && !pkg.scripts?.live
    ? `node "${join(nativeDir, 'bin', 'threedog-native.mjs')}" --ctl ` : 'npm run live -- ';
  return { schema: 'threedog inspect --schema ', ctl, tools: 'threedog ' };
}

/** Nearest folder at or above dir whose package.json depends on threedog (or is the engine itself); null if none */
function gameRootOf(dir) {
  for (let d = resolve(dir); ; d = dirname(d)) {
    const pkg = readJson(join(d, 'package.json'));
    if (pkg && !d.split(sep).includes('node_modules')) {
      const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
      if (nativeProject(d, pkg) || deps.threedog || deps['@threedog/tools'] || pkg.name === 'threedog') return d;
    }
    if (dirname(d) === d) return null;
  }
}

// Windows paths are case-insensitive: the cwd drive letter case may differ from realpath (VS Code terminals give c:\), so every path comparison
// in the tools goes through these two; a plain === / startsWith made a lower-case cwd miss its game and silently fall back to the engine
export const norm = p => process.platform === 'win32' ? p.toLowerCase() : p;
/** Whether path p is dir or lies under it (case-insensitive and slash-normalized on Windows) */
export const within = (p, dir) => {
  const a = norm(resolve(p)), b = norm(resolve(dir));
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);
};
/** Whether a folder is one of this monorepo's own workspaces (the root, packages/*, games/*), so commands there run in monorepo mode */
const monorepoOwns = d => d === MONO || within(d, join(MONO, 'packages')) || within(d, join(MONO, 'games'));

/**
 * Resolve the project a command runs in. Returns { mode, root, engineDir, gameDirs(), docRef(p) }:
 *   mode       'monorepo' (cwd in this repository's root, packages/* or games/*) or 'game' (any other game folder: installed from npm,
 *              or a game anywhere else, even nested inside this repository or another repo's npm workspaces)
 *   root       the monorepo root, or the game folder (nearest package.json at or above cwd that depends on threedog)
 *   engineDir  the engine package folder: monorepo = its own packages/engine; game mode = found with createRequire from root
 *   gameDirs() monorepo = engine examples/* + games/* with main.js; game mode = recognized Web or Native projects in root and games/*
 *   docRef(p)  how generated game docs cite an engine file: `node_modules/threedog/<p>`, valid in both layouts
 */
export function project(cwd = process.cwd()) {
  // Why look for the nearest game root to cwd first: running a command from the monorepo's tools used to always count as the monorepo, so a game elsewhere in the repo (e.g. .demo/x) or outside it
  // npm run dev / check acted on the outer one ("dev: packages/engine") and the game's own checks never ran. The monorepo's own workspaces (root, packages/*, games/*) are still the monorepo
  const game = gameRootOf(cwd);
  const root = MONO && (!game || monorepoOwns(game)) ? MONO : game ?? resolve(cwd);
  // Monorepo: the engine is this repository's own packages/engine, taken directly. Node resolution would climb out of a git worktree that has no
  // node_modules of its own and land on the main checkout's node_modules/threedog, so check / test / map silently read and wrote the other copy
  let engineDir = MONO && norm(root) === norm(MONO) ? join(MONO, 'packages', 'engine') : undefined;
  if (!engineDir) for (const from of [join(root, 'package.json'), fileURLToPath(import.meta.url)]) {
    try { engineDir = realpathSync(dirname(createRequire(from).resolve('threedog/package.json'))); break; } catch {}
  }
  engineDir ??= join(root, 'node_modules', 'threedog');
  const mode = MONO && norm(root) === norm(MONO) ? 'monorepo' : 'game';
  const gameDirs = () => (mode === 'monorepo' ? [...subdirs(join(engineDir, 'examples')), ...subdirs(join(root, 'games'))]
    : [root, ...subdirs(join(root, 'games'))]).filter(d => mode === 'game' ? projectPlatform(d) : existsSync(join(d, 'main.js')));
  // Native starters run the checkout's toolchain without installing its dependencies in each game.
  const assetToolsRoot = MONO && nativeProject(root, readJson(join(root, 'package.json'))) ? MONO : root;
  return { mode, root, assetToolsRoot, engineDir, gameDirs, docRef: p => `node_modules/threedog/${p.replace(/^\/+/, '')}` };
}
