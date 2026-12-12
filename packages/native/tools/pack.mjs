#!/usr/bin/env node
// Pack a 3dog.native game into a folder that runs on a Windows machine without Node:
//   node tools/pack.mjs <game-entry.js> --out <dir> [--name <Game>]
// Layout (see README "打包"):
//   <Game>.exe        node.exe with a tiny SEA launcher injected (Node single-executable applications)
//   app/              the JS the game really imports (traced), at its repo-relative paths so import.meta.dirname / '../build/*.node' keep working
//   app/**/build/     addon .node + runtime dlls (only the ones the addon LoadLibrary's)
//   licenses/, THIRD-PARTY-LICENSES.txt   original licence text of every shipped component (generated, tools/licenses.mjs) + the NVIDIA EULA template
//   --console         keep the console subsystem (CLI / headless / dev packs); without it the exe is a GUI-subsystem release: no console window, output goes to launcher.log
//   --check-licenses  only trace and collect licences (no build output needed beyond build/dxc, webview2), exit 1 when one is missing
// Why not bundle with esbuild: the game and engine use import.meta.dirname, createRequire and a resolve hook for three/src;
// a bundle would change all of those. Copying the traced files changes nothing about how they resolve.
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync, statSync, readdirSync, rmSync, openSync, readSync, writeSync, closeSync } from 'node:fs';
import { dirname, resolve, relative, join, basename, sep, extname, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire, isBuiltin } from 'node:module';
import { parse } from 'acorn';   // the engine's own parser (packages/engine dependency)
import { optionReader } from '../src/cliOpt.js';
import { collectLicenses, renderLicenses, npmPackageDir } from './licenses.mjs';

const nativeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = optionReader(args);
const entryArg = args.find((a, i) => !a.startsWith('--') && (i === 0 || !args[i - 1].startsWith('--')));
if (!entryArg || !opt('--out')) { console.error('usage: node tools/pack.mjs <game-entry.js> --out <dir> [--name <Game>]'); process.exit(2); }
const entry = resolve(entryArg);
const outDir = resolve(opt('--out'));
const gameDir = dirname(entry);
const name = (opt('--name') || basename(gameDir)).replace(/[^\w.-]+/g, '_');
if (!existsSync(entry)) { console.error(`entry not found: ${entry}`); process.exit(2); }

// ---- 0. bake the game's models: the package carries the baked copies, not the source glb files --------------------------------------
// bin/bake.mjs (the same bakeAsset() the runtime's worker uses) writes <game>/.threedog/baked/. What baked fine is copied to <game>/baked/ below (its index.json makes the runtime
// load by key, nothing is baked on the player's machine, no bake dependency ships). A model that failed to bake keeps its source file in the package and is listed in the report.
// --skip: the output folder may lie inside the game (<game>/dist); a previous pack there holds model.glb copies that are not the game's models.
const baked = new Map();   // index key -> hash, of this run's successful bakes
const bakeFailed = [];
const bakeRun = spawnSync(process.execPath, [join(nativeRoot, 'bin/bake.mjs'), gameDir, '--skip', outDir], { encoding: 'utf8', maxBuffer: 1 << 26 });
process.stdout.write(bakeRun.stdout);
for (const m of bakeRun.stdout.matchAll(/^(?:baked|cache hit)\s+(.+?)\s+->\s+([0-9a-f]+)/gm)) baked.set(m[1], m[2]);
for (const m of (bakeRun.stderr || '').matchAll(/^failed\s+(.+)$/gm)) bakeFailed.push(m[1].trim());
if (bakeRun.status !== 0 && !bakeFailed.length) { console.error(bakeRun.stderr || bakeRun.stdout); process.exit(1); }
const bakedSources = new Set([...baked.keys()].filter(k => !isAbsolute(k) && !k.startsWith('..')).map(k => resolve(gameDir, k).toLowerCase()));

// ---- 1. trace the JS the game imports ------------------------------------------------------------------------------------------
// Bare specifiers go the way the runtime's resolve hook (src/three-src-hooks.mjs resolve) sends them: three and the workspace packages through its routeBare,
// everything else by Node's package resolution from the importing file, then from native's own tree.
const hooks = await import(pathToFileURL(join(nativeRoot, 'src/three-src-hooks.mjs')).href), { routeBare } = hooks;
const files = new Set();   // absolute paths to copy

function findPkgDir(from, name) {
  for (let d = dirname(from); ; d = dirname(d)) {
    const p = join(d, 'node_modules', name);
    if (existsSync(join(p, 'package.json'))) return p;
    if (dirname(d) === d) return null;
  }
}
// Node's ESM conditions (import, node, module-sync) plus default, which always matches
const CONDITIONS = new Set(['import', 'node', 'module-sync', 'default']);
const pickTarget = t => typeof t === 'string' ? t
  : Array.isArray(t) ? t.map(pickTarget).find(Boolean) ?? null
  : t && typeof t === 'object' ? Object.entries(t).filter(([k]) => CONDITIONS.has(k)).map(([, v]) => pickTarget(v)).find(Boolean) ?? null : null;
/** The file a package's "exports" maps the subpath ('.' or './x') to, as Node's PACKAGE_EXPORTS_RESOLVE does: an exact key first, then the longest '*' pattern */
function exportTarget(exp, sub) {
  if (typeof exp === 'string' || Array.isArray(exp) || !Object.keys(exp).some(k => k.startsWith('.'))) return sub === '.' ? pickTarget(exp) : null;
  if (sub in exp) return pickTarget(exp[sub]);
  const key = Object.keys(exp).filter(k => { const i = k.indexOf('*'); return i >= 0 && sub.startsWith(k.slice(0, i)) && sub.endsWith(k.slice(i + 1)) && sub.length >= k.length; })
    .sort((a, b) => b.indexOf('*') - a.indexOf('*'))[0];
  if (!key) return null;
  const i = key.indexOf('*');
  return pickTarget(exp[key])?.replaceAll('*', sub.slice(i, sub.length - (key.length - i - 1))) ?? null;
}
function resolveBare(spec, from) {
  const routed = routeBare(spec);
  if (routed) return fileURLToPath(routed);
  const m = spec.match(/^(@[^/]+\/[^/]+|[^/]+)(\/.*)?$/);
  const dir = findPkgDir(from, m[1]);
  if (!dir) { try { return fileURLToPath(import.meta.resolve(spec)); } catch { return null; } }   // the runtime's fallback: native's own tree
  const pj = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')), sub = m[2] ? '.' + m[2] : '.';
  if (pj.exports !== undefined) { const t = exportTarget(pj.exports, sub); return t ? join(dir, t) : null; }
  return join(dir, m[2] ?? (pj.main || 'index.js'));   // no exports: Node's ESM loader reads "main" (never "module")
}
// Dev-time entry points that runtime code reaches by a dynamic import or a worker url, which a packed game never runs: the tracer does not follow an edge into them,
// so neither they nor what they import ship. This list is the one place that says what a packed game leaves out; an entry that no longer exists stops the pack.
const DEV_ONLY = [
  'packages/tools/vite/gameConfig.js',    // the dev server's vite preset (paths.mjs viteOptions): vite, its plugins, the dev bridge, playwright
  'packages/native/src/assets/bake.mjs',  // model baking (assets.js, assets/worker.js): a packed game loads the baked copies shipped in <game>/baked
].map(p => resolve(nativeRoot, '../..', p));
for (const f of DEV_ONLY) if (!existsSync(f)) { console.error(`✗ dev-only entry ${f} does not exist: update DEV_ONLY in tools/pack.mjs`); process.exit(1); }
// The game's virtual:threedog-gen is built by the runtime's own hook from the game folder (the hooks thread gets it as gameRoot, nativeHost: the entry's folder).
hooks.initialize({ gameRoot: gameDir });

// How Node reads a .js file: an ES module under "type": "module", else CommonJS (a script: only import() can load further ES modules from it)
const typeOfDir = new Map();
function isModule(file) {
  if (file.endsWith('.mjs')) return true;
  const typeAt = d => {
    if (!typeOfDir.has(d)) typeOfDir.set(d, existsSync(join(d, 'package.json')) ? JSON.parse(readFileSync(join(d, 'package.json'), 'utf8')).type ?? 'commonjs' : dirname(d) === d ? 'commonjs' : typeAt(dirname(d)));
    return typeOfDir.get(d);
  };
  return typeAt(dirname(file)) === 'module';
}
/**
 * The files a module loads, read from its syntax tree (acorn, the engine's own parser): import / export ... from, import() with a constant string, and
 * new URL('./x', import.meta.url), how worker scripts and data files next to the code are named. A string or comment that only looks like one is not an import;
 * an import() of a computed path is decided at run time and not followed.
 * @param {string} src @param {boolean} module @returns {{ spec: string, url: boolean }[]}
 */
function importsOf(src, module) {
  const out = [];
  const constant = n => n?.type === 'Literal' && typeof n.value === 'string' ? n.value : n?.type === 'TemplateLiteral' && !n.expressions.length ? n.quasis[0].value.cooked : null;
  const isMetaUrl = n => n?.type === 'MemberExpression' && n.object.type === 'MetaProperty' && n.property.name === 'url';
  (function walk(n) {
    if (Array.isArray(n)) { for (const c of n) walk(c); return; }
    if (!n || typeof n.type !== 'string') return;
    if ((n.type === 'ImportDeclaration' || n.type === 'ExportAllDeclaration' || n.type === 'ExportNamedDeclaration') && n.source) out.push({ spec: n.source.value, url: false });
    else if (n.type === 'ImportExpression' && constant(n.source) !== null) out.push({ spec: constant(n.source), url: false });
    else if (n.type === 'NewExpression' && n.callee.type === 'Identifier' && n.callee.name === 'URL' && constant(n.arguments[0])?.startsWith('.') && isMetaUrl(n.arguments[1])) out.push({ spec: constant(n.arguments[0]), url: true });
    for (const k in n) if (k !== 'type' && n[k] && typeof n[k] === 'object') walk(n[k]);
  })(parse(src, { ecmaVersion: 'latest', sourceType: module ? 'module' : 'script', allowHashBang: true, allowReturnOutsideFunction: !module }));
  return out;
}
const seen = new Set();
/** @param {string} id a file path, or the url of a virtual module @param {string} [source] the virtual module's text */
async function trace(id, source) {
  if (seen.has(id)) return;
  seen.add(id);
  const virtual = source !== undefined;
  if (!virtual) files.add(id);
  if (!virtual && !/\.(m?js)$/.test(id)) return;
  const where = virtual ? id.slice(0, id.indexOf('?')) : relative(nativeRoot, id);
  let found;
  try { found = importsOf(source ?? readFileSync(id, 'utf8'), virtual || isModule(id)); }
  catch (e) { console.error(`✗ cannot parse ${where}: ${e.message}`); process.exit(1); }
  for (const { spec, url } of found) {
    if (isBuiltin(spec)) continue;
    // a virtual module (virtual:threedog-gen): resolved and built by the runtime's own hook, traced from the source it gives the game
    if (spec.startsWith('virtual:')) {
      const r = await hooks.resolve(spec, { parentURL: pathToFileURL(id).href }, null);
      await trace(r.url, (await hooks.load(r.url, {}, null)).source);
      continue;
    }
    // relative, or by drive path: the generated virtual:threedog-gen source imports its kinds that way
    const target = spec.startsWith('.') || isAbsolute(spec) ? resolve(virtual ? '' : dirname(id), spec) : resolveBare(spec, id);
    if (!target) { console.warn(`  ! cannot resolve '${spec}' in ${where} (skipped)`); continue; }
    if (DEV_ONLY.includes(target)) continue;
    if (existsSync(target) && statSync(target).isFile()) await trace(target);
    else if (!(url && existsSync(target))) console.warn(`  ! missing ${relative(nativeRoot, target)} imported by ${where} (skipped)`);   // new URL('..') names a folder: nothing to ship
  }
}
await trace(entry);
await trace(join(nativeRoot, 'src/launch.js'));
await trace(join(nativeRoot, 'src/three-src-hooks.mjs'));
// the game's own folder is "assets": everything next to the entry (textures, html, wav...) ships, minus dev leftovers and the output folder itself
// (pack into <game>/dist and a second pack would otherwise take the first one's exe and app/ as assets)
function addDir(d) {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    if (['node_modules', 'out', '.threedog', '.git'].includes(e.name)) continue;
    const p = join(d, e.name);
    if (e.isDirectory()) { if (p.toLowerCase() !== outDir.toLowerCase()) addDir(p); }   // Windows paths: case-insensitive
    else if (!bakedSources.has(p.toLowerCase())) files.add(p);   // a baked source stays out: the package has its baked copy
  }
}
addDir(gameDir);
// the baked models are loaded with meshopt decoding through createRequire (the tracer cannot see that): ship the package
if ([...files].some(f => /src[\\/]assets[\\/]assets\.js$/.test(f))) {
  const dir = findPkgDir(join(nativeRoot, 'src/assets/assets.js'), 'meshoptimizer');
  if (dir) (function add(d) { for (const e of readdirSync(d, { withFileTypes: true })) e.isDirectory() ? add(join(d, e.name)) : files.add(join(d, e.name)); })(dir);
}

// npm packages that load a prebuilt .node at run time through createRequire (the tracer only follows import/from, so it never sees it): ship the .node of
// this platform only. Such packages carry one per platform side by side (node-web-audio-api: 7, 46 MB); the platform is in the file name (win32-x64-msvc).
for (const dir of new Set([...files].map(npmPackageDir).filter(Boolean))) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isFile() && e.name.endsWith('.node') && e.name.includes(`${process.platform}-${process.arch}`)) files.add(join(dir, e.name));
  }
}

// ---- 1b. third-party licences of everything that ships (npm packages from the traced files + the binaries below) -----------------
// Collected before anything is copied: a missing licence text stops the pack. `--check-licenses` stops here (native test: new dependency without licence fails).
let licenseSet;
try { licenseSet = collectLicenses({ files, nativeRoot }); } catch (e) { console.error(`✗ ${e.message}`); process.exit(1); }
if (args.includes('--check-licenses')) {
  for (const c of licenseSet) console.log(`  ${c.name} ${c.version} [${c.license}] ${c.texts.length} text(s)`);
  console.log(`✓ licences: ${licenseSet.length} components, all with original text`);
  process.exit(0);
}

// ---- 2. native runtime: the .node and the dlls the addon loads itself (LoadLibrary next to the .node) ---------------------------
const buildDir = join(nativeRoot, 'build');
// the data world's addon (loads the precompiled system dlls); getNativeAddon() requires it by a computed path, the tracer cannot see that
const dataAddon = join(nativeRoot, 'build-data/data_core_native.node');
const usesDataAddon = [...files].some(f => /native[\\/]src[\\/]data[\\/]nativeTarget\.js$/.test(f));
if (usesDataAddon) { if (!existsSync(dataAddon)) { console.error(`missing ${dataAddon}: run npm run build in packages/native first`); process.exit(1); } files.add(dataAddon); }
const nativeFiles = [
  'threedog_native.node',
  'dxcompiler.dll', 'dxil.dll',                       // DXC (addon/shader.cpp)
  'WebView2Loader.dll',                               // HTML UI (addon/webview.cpp), needs the Evergreen WebView2 Runtime on the machine
  'sl.interposer.dll', 'sl.common.dll', 'sl.dlss.dll', 'sl.dlss_g.dll', 'sl.pcl.dll', 'sl.reflex.dll',  // Streamline
  'nvngx_dlss.dll', 'nvngx_dlssg.dll',                // NVIDIA runtimes: redistributable runtime dlls only (no SDK/headers/libs)
  'amd_fidelityfx_dx12.dll',                          // FSR3
];
for (const f of nativeFiles) {
  if (!existsSync(join(buildDir, f))) { console.error(`missing ${join(buildDir, f)}: run npm run build first`); process.exit(1); }
}

// ---- 3. lay out the folder -----------------------------------------------------------------------------------------------------
const all = [...files, ...nativeFiles.map(f => join(buildDir, f))];
// common ancestor: keeps '../..' imports valid
const parts = all.map(f => dirname(f).split(sep));
let common = parts[0];
for (const p of parts) { let i = 0; while (i < common.length && common[i] === p[i]) i++; common = common.slice(0, i); }
const root = common.join(sep);
const app = join(outDir, 'app');
rmSync(outDir, { recursive: true, force: true });
const copy = (src, dst) => { mkdirSync(dirname(dst), { recursive: true }); copyFileSync(src, dst); };
for (const f of all) copy(f, join(app, relative(root, f)));
// nearest package.json of every file ("type": "module", exports)
for (const f of all) {
  for (let d = dirname(f); d.length > root.length; d = dirname(d)) {
    if (existsSync(join(d, 'package.json'))) { copy(join(d, 'package.json'), join(app, relative(root, join(d, 'package.json')))); break; }
  }
}
// baked copies: <game>/baked/index.json + the hash folders it lists (only this run's successful bakes)
if (baked.size) {
  const devCache = join(gameDir, '.threedog/baked'), shipDir = join(app, relative(root, gameDir), 'baked');
  const devIndex = JSON.parse(readFileSync(join(devCache, 'index.json'), 'utf8')), entries = {};
  const copyTree = (src, dst) => { for (const e of readdirSync(src, { withFileTypes: true })) e.isDirectory() ? copyTree(join(src, e.name), join(dst, e.name)) : copy(join(src, e.name), join(dst, e.name)); };
  for (const [key, hash] of baked) { entries[key] = devIndex.entries[key]; copyTree(join(devCache, hash), join(shipDir, hash)); }
  writeFileSync(join(shipDir, 'index.json'), JSON.stringify({ version: 1, entries }, null, 1));
}
writeFileSync(join(app, 'entry.txt'), relative(root, entry).split(sep).join('/'));

// licences next to the binaries: licenses/<component>/<file> + THIRD-PARTY-LICENSES.txt, generated from licenseSet (tools/licenses.mjs).
// The NVIDIA RTX SDK terms require the notice to travel with nvngx_*.dll; the EULA template is what the game's own EULA has to carry (README "发布清单").
renderLicenses(licenseSet, (rel, text) => { const dst = join(outDir, rel); mkdirSync(dirname(dst), { recursive: true }); writeFileSync(dst, text); });
copy(join(nativeRoot, 'thirdparty/licenses/EULA-NVIDIA-terms-template.txt'), join(outDir, 'licenses/EULA-NVIDIA-terms-template.txt'));

// ---- 4. launcher exe: Node SEA ---------------------------------------------------------------------------------------------------
// The injected script is CJS (SEA requirement). With the main-context dynamic import loader it imports src/launch.js from app/ and hands it the entry:
// the same native startup bin/run.mjs runs (resolve hook, native engine factory, then the game), so an ordinary `import { createEngine } from 'threedog'` game boots on native.
const gui = !args.includes('--console');   // release pack: GUI subsystem, patched into the exe after the prewarm run (4c)
const tmp = join(outDir, '.sea');
mkdirSync(tmp, { recursive: true });
writeFileSync(join(tmp, 'launcher.cjs'), `
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), { pathToFileURL } = require('node:url');
const dir = path.dirname(process.execPath);
const entry = path.join(dir, 'app', fs.readFileSync(path.join(dir, 'app', 'entry.txt'), 'utf8').trim());
const launch = path.join(dir, 'app', ${JSON.stringify(relative(root, join(nativeRoot, 'src/launch.js')).split(sep).join('/'))});
process.argv[1] = entry;   // the game reads process.argv.slice(2)
process.chdir(dir);
// packed build: native data systems load the precompiled dlls in syscache/, never invoke MSVC (pack prewarm overrides both)
process.env.THREEDOG_PACKED ??= '1';
process.env.THREEDOG_SYSCACHE ??= path.join(dir, 'syscache');
if (${gui} && !process.env.THREEDOG_NO_LAUNCHER_LOG) {
  // GUI subsystem: there is no console, so console output and crashes would vanish. Everything goes to launcher.log (truncated each launch) next to the exe, or under
  // %APPDATA%/threedog-native/<name>/ where the exe's folder is read-only (Program Files).
  const open = d => { try { fs.mkdirSync(d, { recursive: true }); return fs.openSync(path.join(d, 'launcher.log'), 'w'); } catch { return -1; } };
  let fd = open(dir);
  if (fd < 0) fd = open(path.join(process.env.APPDATA || dir, 'threedog-native', ${JSON.stringify(name)}));
  if (fd >= 0) {
    const w = chunk => { try { fs.writeSync(fd, typeof chunk === 'string' ? chunk : Buffer.from(chunk)); } catch {} return true; };
    process.stdout.write = w; process.stderr.write = w;
  }
}
const fail = e => {
  const msg = (e && e.stack) || String(e);
  try { fs.writeFileSync(path.join(dir, 'crash.log'), msg); } catch {}
  console.error(msg); process.exit(1);
};
process.on('unhandledRejection', fail);
new vm.Script('import(' + JSON.stringify(pathToFileURL(launch).href) + ')', { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER })
  .runInThisContext().then(m => m.launch(entry, process.argv.slice(2))).then(() => process.exit(0), fail);
`);
writeFileSync(join(tmp, 'sea.json'), JSON.stringify({ main: 'launcher.cjs', output: 'sea.blob', disableExperimentalSEAWarning: true }));
const run = (cmd, a, cwd) => { const r = spawnSync(cmd, a, { cwd, stdio: 'inherit', shell: false }); if (r.status !== 0) { console.error(`${cmd} failed`); process.exit(1); } };
run(process.execPath, ['--experimental-sea-config', 'sea.json'], tmp);
const exe = join(outDir, `${name}.exe`);
copyFileSync(process.execPath, exe);
const postject = createRequire(import.meta.url).resolve('postject/dist/cli.js');
run(process.execPath, [postject, exe, 'NODE_SEA_BLOB', join(tmp, 'sea.blob'), '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2'], tmp);
rmSync(tmp, { recursive: true, force: true });

// ---- 4b. prewarm: run the packed game once, headless, with MSVC allowed -----------------------------------------------------------
// One run fills both caches next to the exe: syscache/<hash>.dll (native data systems, THREEDOG_NATIVE_COLLECT compiles each at define time,
// the same compileNativeSync the dev run uses) and the addon's shader-cache (DXC output keyed by shader source) so the first launch on the player's machine compiles nothing.
// shortcut: one default prewarm run; systems defined only later at runtime are not collected, pass --prewarm args when needed.
// A game that needs input to reach its systems/shaders passes --prewarm "<args>".
const prewarmArgs = (opt('--prewarm') ?? '--headless --frames 30').split(/\s+/).filter(Boolean);
if (!args.includes('--no-prewarm')) {
  // the compiler wrapper is dev-only: it is in the folder just for this run (the packed game never compiles)
  const msvcEnv = usesDataAddon ? join(app, relative(root, join(nativeRoot, 'src/data/addon/msvc-env.cmd'))) : null;
  if (msvcEnv) copy(join(nativeRoot, 'src/data/addon/msvc-env.cmd'), msvcEnv);
  const r = spawnSync(exe, prewarmArgs, { cwd: outDir, encoding: 'utf8', timeout: 300000,
    env: { ...process.env, THREEDOG_NO_LAUNCHER_LOG: '1', THREEDOG_PACKED: '0', THREEDOG_NATIVE_COLLECT: '1', THREEDOG_SYSCACHE: join(outDir, 'syscache') } });
  // a failed run means the packed game itself does not start (a file the trace missed, a crash): stop loudly instead of shipping it
  if (r.status !== 0) { console.error(`✗ prewarm run failed (exit ${r.status}): the packed game does not start; nothing precompiled. Its output:
${(r.stderr || r.stdout || '').slice(0, 2000)}`); process.exit(1); }
  rmSync(join(outDir, 'crash.log'), { force: true });
  if (msvcEnv) rmSync(dirname(msvcEnv), { recursive: true, force: true });
  for (const f of existsSync(join(outDir, 'syscache')) ? readdirSync(join(outDir, 'syscache')) : []) if (!f.endsWith('.dll')) rmSync(join(outDir, 'syscache', f), { force: true });   // .cpp/.obj/.lib are build leftovers
}

// ---- 4c. subsystem ---------------------------------------------------------------------------------------------------------------
// node.exe is a console-subsystem program, so a double-clicked game shows a black console window. A release pack flips the PE Optional Header's Subsystem field to
// WINDOWS_GUI (2; same offset in PE32 and PE32+); the launcher then logs to launcher.log. Done last: the prewarm run above needs the console's stdout, and --console keeps it for CLI packs.
if (gui) {
  const fd = openSync(exe, 'r+'), b = Buffer.alloc(4);
  readSync(fd, b, 0, 4, 0x3c);
  const subsystemAt = b.readUInt32LE(0) + 24 + 68;
  writeSync(fd, Buffer.from([2, 0]), 0, 2, subsystemAt);
  closeSync(fd);
}

// ---- 5. report -------------------------------------------------------------------------------------------------------------------
let total = 0;
const list = [];
(function walk(d) { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else { const s = statSync(p).size; total += s; list.push([relative(outDir, p), s]); } } })(outDir);
console.log(`packed ${list.length} files, ${(total / 1048576).toFixed(1)} MB -> ${outDir}`);
if (baked.size) console.log(`baked models shipped (source glb left out): ${[...baked.keys()].join(', ')}`);
if (bakeFailed.length) console.log(`! bake failed, source shipped as is: ${bakeFailed.join(', ')}`);
const nSys = existsSync(join(outDir, 'syscache')) ? readdirSync(join(outDir, 'syscache')).filter(f => f.endsWith('.dll')).length : 0;
console.log(`prewarm: ${nSys} precompiled data world system dll(s) in syscache/ (the packed game never runs MSVC)`);
console.log(`run: ${exe}   (${gui ? 'GUI subsystem, output in launcher.log; pack with --console for headless runs' : 'console subsystem; headless: ' + name + '.exe --headless --frames 60 --shot out.png'})`);
