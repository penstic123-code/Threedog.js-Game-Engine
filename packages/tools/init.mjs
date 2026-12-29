// threedog init [folder] creates a new project. Omitting the folder uses the current directory.
//   WebGPU (default)  threedog init my-web-game --web     → cd my-web-game → npm install → npm run dev (main.js)
//   Native (Windows)  threedog init my-native-game --native → cd my-native-game → npm start (main.mjs)
// Native requires the Native CLI. Use the project's existing launcher when working on an existing game.
//
// Web starts also accept one of --2d (unlit pixel scene), --blank (threedog/core), or --example side2d|oblique2d.
// Web keeps existing template files, merges package.json (including setting type to module) and configures MCP.
// Give Web and Native projects separate folders. Web init refuses an existing Native launcher.
// In the engine repository, threedog init games/my-farm --web creates a Web workspace.
import { readFileSync } from 'node:fs';
import { writeAtomic } from './lib/atomic.mjs';
import { join, basename, resolve, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { TOOLS, GAMES, MODE, within } from './paths.mjs';
import { nativeProject } from './project.mjs';
import { parseArgs, readInitPackage, copyTemplates, writeMcpConfigs, gameName, pathNote } from './lib/scaffold.mjs';

const USAGE = 'Usage: threedog init [folder] [--native | --web | --2d | --blank | --example side2d|oblique2d]   (folder: where the game goes, default the current folder)';
const parsed = parseArgs(process.argv.slice(2), process.env);
if (parsed.error) { console.error(parsed.error + '\n' + USAGE); process.exit(1); }
// Why the argument is a path: it used to be only a name, so `threedog init .demo/town-farm` wrote 18 files into the repo root and merged the root package.json
const dir = resolve(parsed.name ?? '.');
if (parsed.native) {
  const { runNativeCli } = await import('./lib/native-runner.mjs');
  process.exit(runNativeCli(['--init', dir]));
}
// A package.json with "workspaces" is a repository root, not a game: the game's files and scripts would be mixed into the repo
const pkgPath = join(dir, 'package.json');
const pkg = readInitPackage(dir);
// Check the starter dispatcher even when its package.json is missing.
if (nativeProject(dir, pkg ?? {})) {
  console.error(`✗ ${dir} already has a Native launcher. Create the Web project in a separate folder with threedog init my-web-game --web.`);
  process.exit(1);
}
if (pkg?.workspaces) { console.error(`✗ ${dir} is a repository root (its package.json has "workspaces"), not a game folder. Name the game's own folder: threedog init games/my-game\n${USAGE}`); process.exit(1); }
// a folder under this repository's games/ becomes a workspace game: its own steps (link, map, check) are in lib/init-repo.mjs
if (MODE === 'monorepo' && dir !== GAMES && within(dir, GAMES)) process.exit((await import('./lib/init-repo.mjs')).initInRepo(dir, parsed));
const name = gameName(basename(dir));
const opts = { ...parsed, name };
const made = [], kept = [];

// The template layers (blank base; a start flag overlays it); a file that already exists is kept; package.json is merged below
const r = copyTemplates(dir, opts, { skipPackage: true });
made.push(...r.made); kept.push(...r.kept);

// package.json: keep what the folder has, add only what is missing
const tpl = JSON.parse(readFileSync(join(TOOLS, 'templates', opts.blank ? 'blank' : 'game', 'package.json'), 'utf8'));
const out = pkg ?? { version: '0.1.0', private: true };
out.name ??= name;
// every file of a game is an ES module: under "commonjs" (what a newer `npm init -y` writes) node cannot load content/*.js, so the tools cannot read the game
const wasType = out.type !== 'module' && out.type;
out.type = 'module';
// the test line `npm init` writes only fails: it stands for "no test yet", and left in place it hides the game's own
const scripts = { ...out.scripts };
if (/no test specified/.test(scripts.test ?? '')) delete scripts.test;
out.scripts = { ...tpl.scripts, ...scripts };
// Keep packages where the folder already placed them (dependencies vs devDependencies)
const wanted = Object.entries(tpl.dependencies ?? {}).filter(([n]) => !out.devDependencies?.[n]);
out.dependencies = { ...Object.fromEntries(wanted), ...out.dependencies };
const wantedDev = Object.entries(tpl.devDependencies ?? {}).filter(([n]) => !out.dependencies?.[n]);
if (wantedDev.length || out.devDependencies) out.devDependencies = { ...Object.fromEntries(wantedDev), ...out.devDependencies };
writeAtomic(pkgPath, JSON.stringify(out, null, 2) + '\n', undefined, { exclusive: !pkg });
// A Hub-managed install registers only after dependencies are ready. A standalone init can succeed with a read-only home.
if (process.env.THREEDOG_HUB_CREATING !== '1') {
  try { const { addProject } = await import('./hub/registry.mjs'); const added = addProject(dir); if (!added.ok) throw new Error(added.reason); }
  catch (e) { console.log(`! could not add the game to the hub list: ${e.message}`); }
}

// The tools running this command, when the game sits under the folder that holds them (hoisted to a repo's node_modules, or the workspace packages/tools of this
// repository); otherwise the game's own node_modules (npx from a cache: the game installs its own copy next)
const home = resolve(TOOLS, ...(TOOLS.split(sep).includes('node_modules') ? ['..', '..', '..'] : ['..', '..']));
const bin = within(dir, home) ? relative(dir, join(TOOLS, 'bin', 'threedog.mjs')).replaceAll('\\', '/') : 'node_modules/@threedog/tools/bin/threedog.mjs';
const mcpRes = writeMcpConfigs(dir, bin);
made.push(...mcpRes.made); kept.push(...mcpRes.kept, ...mcpRes.broken);
for (const f of mcpRes.broken) console.warn(`! ${f} is not valid JSON, so the threedog server was not added: fix it and run threedog init again`);

// GAMEMAP.md belongs to a finished game: without it the very first threedog check failed. It needs the engine installed, so before npm install it cannot be written yet
const map = spawnSync(process.execPath, [join(TOOLS, 'gamemap.mjs')], { cwd: dir, encoding: 'utf8' });
if (map.status === 0) made.push(join(dir, 'GAMEMAP.md'));

const short = p => p.slice(dir.length + 1).replaceAll('\\', '/');
const where = relative(process.cwd(), dir).replaceAll('\\', '/');
console.log(`✓ threedog init${where ? ' ' + where : ''}: ${made.length} files written, package.json ${pkg ? 'merged' : 'created'}${kept.length ? `, ${kept.length} existing files kept (${kept.slice(0, 5).map(short).join(', ')}${kept.length > 5 ? ', …' : ''})` : ''}`);
{ const note = pathNote(dir); if (note) console.log(note); }
// a kept file is harmless unless it is one the game starts through: an existing app's entry page, vite config or dev script means npm run dev never loads main.js
// (a vite starter: index.html loads /src/main.ts). Kept, as promised, but named with its one-line fix
const clash = [];
const keptName = n => kept.some(p => short(p) === n);
if (keptName('index.html') && !/src=["']?(\.?\/)?main\.js\b/.test(readFileSync(join(dir, 'index.html'), 'utf8'))) clash.push('index.html does not load main.js: add <script type="module" src="/main.js"></script> (or move your page aside and run init again)');
for (const v of ['vite.config.js', 'vite.config.mjs', 'vite.config.ts']) if (keptName(v) && !readFileSync(join(dir, v), 'utf8').includes('@threedog/tools/vite')) clash.push(`${v} is your own: build it from gameConfig of @threedog/tools/vite (templates/game/vite.config.js), or the dev bridge and Worker settings are missing`);
if (scripts.dev && scripts.dev !== tpl.scripts.dev) clash.push(`package.json scripts.dev is "${scripts.dev}": set it to "${tpl.scripts.dev}"`);
for (const c of clash) console.log('! ' + c);
if (wasType) console.log(`! package.json "type" was "${wasType}", now "module": a game's files are ES modules, and a CommonJS file of your own in this folder needs the .cjs ending`);
console.log(`Next: ${where ? `cd ${where}  →  ` : ''}npm install  →  ${map.status === 0 ? '' : 'npx threedog map  →  '}npm run dev  →  Web: read AGENTS.md and main.js. Current topics: npx threedog how --browse`);
