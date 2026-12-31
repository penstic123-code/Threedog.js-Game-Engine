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
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync, statSync, readdirSync, rmSync, openSync, readSync, writeSync, closeSync } from 'node:fs';
import { dirname, resolve, relative, join, basename, sep, extname, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire, isBuiltin } from 'node:module';
import { bindings } from '../src/services.js';
import { checkOutput, releaseLayout, stageRelease } from './packOutput.mjs';
import { lightmapFiles } from '../../engine/bin/lightmapPack.mjs';
import { scanModule } from './pack-scan.mjs';
import { optionReader } from '../src/cliOpt.js';
import { collectLicenses, renderLicenses, npmPackageDir } from './licenses.mjs';

const nativeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = optionReader(args);
const entryArg = args.find((a, i) => !a.startsWith('--') && (i === 0 || !args[i - 1].startsWith('--')));
if (!entryArg || !opt('--out')) { console.error('usage: node tools/pack.mjs <game-entry.js> --out <dir> [--name <Game>]'); process.exit(2); }
const entry = resolve(entryArg);
const destination = resolve(opt('--out'));
const gameDir = dirname(entry);
const name = (opt('--name') || basename(gameDir)).replace(/[^\w.-]+/g, '_');
if (!existsSync(entry)) { console.error(`entry not found: ${entry}`); process.exit(2); }

// ---- 0. bake the game's models: the package carries the baked copies, not the source glb files --------------------------------------
// bin/bake.mjs (the same bakeAsset() the runtime's worker uses) writes <game>/.threedog/baked/. What baked fine is copied to <game>/baked/ below (its index.json makes the runtime
// load by key, nothing is baked on the player's machine, no bake dependency ships). A model that failed to bake keeps its source file in the package and is listed in the report.
// --skip: the output folder may lie inside the game (<game>/dist); a previous pack there holds model.glb copies that are not the game's models.
const sources = [entry, nativeRoot];
if (!args.includes('--check-licenses')) checkOutput(destination, sources);
const baked = new Map();   // index key -> hash, of this run's successful bakes
const bakeFailed = [];
const bakeRun = spawnSync(process.execPath, [join(nativeRoot, 'bin/bake.mjs'), gameDir, '--skip', destination], { encoding: 'utf8', maxBuffer: 1 << 26 });
process.stdout.write(bakeRun.stdout);
for (const m of bakeRun.stdout.matchAll(/^(?:baked|cache hit)\s+(.+?)\s+->\s+([0-9a-f]+)/gm)) baked.set(m[1], m[2]);
for (const m of (bakeRun.stderr || '').matchAll(/^failed\s+(.+)$/gm)) bakeFailed.push(m[1].trim());
if (bakeRun.status !== 0 && !bakeFailed.length) { console.error(bakeRun.stderr || bakeRun.stdout); process.exit(1); }
const rawModels=new Set();
const bakedSources = new Set([...baked.keys()].filter(k => !isAbsolute(k) && !k.startsWith('..')).map(k => resolve(gameDir, k).toLowerCase()));

// ---- 1. trace the JS the game imports ------------------------------------------------------------------------------------------
// Bare specifiers go the way the runtime's resolve hook (src/three-src-hooks.mjs resolve) sends them: three and the workspace packages through its routeBare,
// everything else by Node's package resolution from the importing file, then from native's own tree.
const hooks = await import(pathToFileURL(join(nativeRoot, 'src/three-src-hooks.mjs')).href), { routeBare } = hooks;
const files = new Set();   // absolute paths to copy
const selected = new Set();
const graphics = { seen: false, rt: false, frameGen: false, dlss: false, fsr3: false, upscalerUnknown: false };
const pending = [];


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
  'packages/native/src/devBridge.js',    // the local control server and its image tooling are disabled for packs and prewarm
  'packages/native/src/control/observe.js',  // development-only observation and pixel queries
  'packages/native/src/dev/f3Overlay.js', // development-only minimal F3 observation overlay (never ships in release packs)
  'packages/native/src/assets/worker.js', // the offline pack ships a baked index, including when it is empty
  'packages/native/src/assets/bake.mjs',  // model baking (assets.js, assets/worker.js): a packed game loads the baked copies shipped in <game>/baked
].map(p => resolve(nativeRoot, '../..', p));
const normPath = p => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
const runtimeDir = resolve(nativeRoot, '../..');
const inRuntime = p => normPath(p).startsWith(normPath(runtimeDir) + sep);
let linked = inRuntime(entry);
const DEV_ONLY_SET = new Set(DEV_ONLY.map(normPath));
for (const f of DEV_ONLY) if (!existsSync(f)) { console.error(`✗ dev-only entry ${f} does not exist: update DEV_ONLY in tools/pack.mjs`); process.exit(1); }
// The game's virtual:threedog-gen is built by the runtime's own hook from the game folder (the hooks thread gets it as gameRoot, nativeHost: the entry's folder).
hooks.initialize({ gameRoot: gameDir });

// How Node reads a .js file: an ES module under "type": "module", else CommonJS (literal require calls use Node's CommonJS resolver)
const typeOfDir = new Map();
function isModule(file) {
  if (file.endsWith('.mjs')) return true;
  if (file.endsWith('.cjs')) return false;
  const typeAt = d => {
    if (!typeOfDir.has(d)) {
      const type = existsSync(join(d, 'package.json')) ? JSON.parse(readFileSync(join(d, 'package.json'), 'utf8')).type
        : dirname(d) === d ? undefined : typeAt(dirname(d));
      typeOfDir.set(d, type);
    }
    return typeOfDir.get(d);
  };
  const type = typeAt(dirname(file));
  if (type == null && !file.includes(sep + 'node_modules' + sep)) return undefined;
  return type === 'module';
}
const seen = new Set();
const atNative = p => join(nativeRoot, p);
const nativeEntry = atNative('src/engine.js');
const hostEntry = atNative('src/nativeHost.js');
const launchEntry = atNative('src/launch.js');
const rootEntries = new Set(['src/core.js', 'src/index.js', 'src/launch.js', 'src/engine.js'].map(atNative));
const hostEntries = new Set(['src/nativeHost.js', 'src/host/index.js'].map(atNative));
const uiEntry = atNative('src/uiHost.html');
// Explicit construction bindings are also the only optional edges traced by the packer.
const engineOptionEdges = new Map(Object.entries(bindings).flatMap(([feature, hooks]) =>
  Object.values(hooks).map(([path]) => [path, feature])));
const gameFactorySpecifiers = new Set(['threedog-native', 'threedog-native/core', '@threedog/native', '@threedog/native/core', 'threedog', 'threedog/core']);
function entryKind(id, spec) {
  if (gameFactorySpecifiers.has(spec)) return 'factory';
  if (spec === 'threedog-native/host' || spec === '@threedog/native/host') return 'host';
  if (!spec.startsWith('.')) return null;
  const target = resolve(dirname(id), spec);
  if (rootEntries.has(target)) return 'factory';
  if (hostEntries.has(target)) return 'host';
  return null;
}
function defer(feature, follow) { pending.push({ feature, follow }); }

async function trace(id, source) {
  if (seen.has(id)) return;
  seen.add(id);
  const virtual = id.startsWith('virtual:');
  const html = id === uiEntry;
  if (!virtual) files.add(id);
  if (!virtual && !html && !/\.[cm]?js$/.test(id)) return;
  const where = virtual ? id.split('?')[0] : relative(nativeRoot, id);
  const infer = !rootEntries.has(id) && id !== atNative('src/host/index.js') && !html;
  let result;
  try {
    const raw = source ?? readFileSync(id, 'utf8');
    const script = html ? [...raw.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n') : raw;
    if (html && !script) throw Error('native UI host has no module script');
    result = scanModule(script, virtual || html || isModule(id), infer ? spec => entryKind(id, spec) : undefined);
  } catch (e) { throw new Error(`cannot parse ${where}: ${e.message}`, { cause: e }); }
  if (!relative(gameDir,id).startsWith('..') && !id.includes(sep+'node_modules'+sep))
    for (const source of result.rawModels) rawModels.add(source);
  for (const feature of result.selected) selected.add(feature);
  if (result.graphics?.seen) {
    graphics.seen = true;
    graphics.rt ||= result.graphics.rt;
    graphics.frameGen ||= result.graphics.frameGen;
    graphics.dlss ||= result.graphics.dlss;
    graphics.fsr3 ||= result.graphics.fsr3;
    graphics.upscalerUnknown ||= result.graphics.upscalerUnknown;
  }

  if (id === nativeEntry) for (const spec of engineOptionEdges.keys()) result.edges.push({spec, kind: 'cjs'});
  for (const { spec, kind } of result.edges) {
    if (isBuiltin(spec)) continue;
    if (spec.startsWith('virtual:') || spec === '#gen-kinds') {
      const r = await hooks.resolve(spec, { parentURL: pathToFileURL(id).href }, null);
      await trace(r.url, (await hooks.load(r.url, {}, null)).source);
      continue;
    }
    const feature = kind === 'cjs' && id === nativeEntry ? engineOptionEdges.get(spec)
      : kind === 'cjs' && id === hostEntry && spec === 'node-web-audio-api' ? 'nodeAudio' : null;
    // Preserve the existing core PNG-only fallback. Non-PNG raw assets need the platform-specific Sharp package.
    if (kind === 'cjs' && spec === 'sharp' && (id === atNative('src/assets/legacy.js') || id === atNative('../tools/lib/image.mjs'))) continue;
    // The audio loader names every OS in its switch. Pick the shipping binary below.
    if (kind === 'cjs' && spec.endsWith('.node') && basename(id) === 'load-native.js' && basename(dirname(id)) === 'node-web-audio-api') continue;
    let target;
    if (kind === 'cjs') {
      try { target = createRequire(id).resolve(spec); }
      catch (error) {
        if (error.code !== 'MODULE_NOT_FOUND' && error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error;
        if (feature) {
          defer(feature, () => { throw new Error(`cannot resolve '${spec}' in ${where}`, { cause: error }); });
          continue;
        }
      }
    } else if (spec.startsWith('file:')) target = fileURLToPath(spec);
    else if (spec.startsWith('.') || isAbsolute(spec)) target = resolve(virtual ? '' : dirname(id), spec);
    else target = resolveBare(spec, id);
    if (!target) { console.warn(`  ! cannot resolve '${spec}' in ${where} (skipped)`); continue; }
    if (DEV_ONLY_SET.has(normPath(target))) continue;
    const follow = async () => {
      if (!virtual && (spec.startsWith('.') || isAbsolute(spec) || spec.startsWith('file:'))
          && inRuntime(id) !== inRuntime(target)) linked = true;
      if (existsSync(target) && statSync(target).isFile()) await trace(target);
      else if (feature) throw new Error(`missing ${relative(nativeRoot, target)} imported by ${where}`);
      else if (!(kind === 'url' && existsSync(target))) console.warn(`  ! missing ${relative(nativeRoot, target)} imported by ${where} (skipped)`);
    };
    if (feature) defer(feature, follow);
    // The page can render optional builtins used by the project. The rest of its browser graph is always required.
    else if (!html || kind !== 'dynamic' || selected.has('gameplay') || files.has(target)) await follow();
  }
}

await trace(entry);
await trace(launchEntry);
await trace(atNative('src/three-src-hooks.mjs'));
for (let changed = true; changed;) {
  changed = false;
  for (const edge of pending) {
    if (!edge.follow || !selected.has(edge.feature)) continue;
    const follow = edge.follow;
    edge.follow = null;
    await follow();
    changed = true;
  }
}
if (files.has(atNative('src/uiBridge.js'))) {
  await trace(uiEntry);
  await trace(atNative('src/uiThreeStub.js'));  // uiHost.html's browser import map
}

// Resolve vendor DLLs and optional @threedog/native-rt closure from explicit CLI flags or static graphics analysis.
const upscalerFlag = opt('--upscaler'); // off | fsr3 | dlss | all
if (upscalerFlag && !['off', 'fsr3', 'dlss', 'all'].includes(upscalerFlag)) {
  console.error(`unknown --upscaler '${upscalerFlag}' (expected off | fsr3 | dlss | all)`);
  process.exit(2);
}
const tracedNativeRt = [...files].some(f => /[\\/]native-rt[\\/]/.test(f) || /[\\/]wheels[\\/]rtGI\.js$/.test(f));
const wantRt = args.includes('--rt') || (!args.includes('--no-rt') && (tracedNativeRt || graphics.rt));
const wantFrameGen = args.includes('--framegen') || graphics.frameGen;
let wantDlss = upscalerFlag ? (upscalerFlag === 'dlss' || upscalerFlag === 'all') : (graphics.seen ? graphics.dlss : true);
let wantFsr3 = upscalerFlag ? (upscalerFlag === 'fsr3' || upscalerFlag === 'all') : (graphics.seen ? graphics.fsr3 : true);
if (wantRt || wantFrameGen) wantDlss = true;

// Include @threedog/native-rt only when heavy RT is requested or directly imported.
if (wantRt && !tracedNativeRt) {
  const rtEntry = resolve(nativeRoot, '../native-rt/index.js');
  if (existsSync(rtEntry)) await trace(rtEntry);
}

// the game's own folder is "assets": everything next to the entry (textures, html, wav...) ships, minus dev leftovers and the output folder itself
// (pack into <game>/dist and a second pack would otherwise take the first one's exe and app/ as assets)
function addDir(d, uvFiles = null) {
  const entries = readdirSync(d, { withFileTypes: true });
  const include = entries.some(e => e.name === 'manifest.json' && e.isFile()) ? lightmapFiles(d) : null;
  for (const e of entries) {
    if (['node_modules', 'out', '.threedog', '.git', '.vscode', '.idea'].includes(e.name)) continue;
    // These belong to the author's machine. In particular the generated jsconfig
    // maps bare imports to absolute SDK paths. Explicit imports are already traced.
    if (/^\.(?:env(?:\..*)?|npmrc|gitignore)$/i.test(e.name)) continue;
    if (d === gameDir && /^(?:(?:js|ts)config(?:\..*)?\.json|(?:AGENTS|HANDOFF|CLAUDE)\.md|package-lock\.json)$/i.test(e.name)) continue;
    const p = join(d, e.name);
    if (e.isDirectory()) { if (p.toLowerCase() !== destination.toLowerCase()) addDir(p, e.name === 'uv1' ? include : null); }   // Windows paths: case-insensitive
    else if (!bakedSources.has(p.toLowerCase()) && (!include || include(e.name)) && (!uvFiles || uvFiles('uv1/' + e.name))) files.add(p);   // a baked source stays out: the package has its baked copy
  }
}
// A raw copy reads the source even if another copy was baked. For a
// computed path, keep the source set rather than guessing from filenames.
if (rawModels.has(null)) {
  console.warn('[3Dog] Dynamic raw model path. Keeping original model files alongside baked assets.');
  bakedSources.clear();
}
for (const source of rawModels) if (source!==null) {
  const full=resolve(gameDir,source);
  if (!bakedSources.has(full.toLowerCase())) continue;
  if (!existsSync(full)) throw Error('Missing raw model source: '+source);
  bakedSources.delete(full.toLowerCase());
  files.add(full);
}
addDir(gameDir);

// Guard: devtools/semantic-how, src/dev/*, and all DEV_ONLY entries must never enter a packed game (case-insensitive on Windows).
for (const f of files) {
  if (/[\\/]devtools[\\/]semantic-how[\\/]/i.test(f)) {
    console.error(`✗ refusing to pack dev-only semantic retrieval file: ${f}`);
    process.exit(1);
  }
  if (/[\\/]native[\\/]src[\\/]dev[\\/]/i.test(f) || DEV_ONLY_SET.has(normPath(f))) {
    console.error(`✗ refusing to pack dev-only file: ${f}`);
    process.exit(1);
  }
}
// npm packages that compute the path of a platform prebuilt .node at run time: ship the .node of
// this platform only. Such packages carry one per platform side by side (node-web-audio-api: 7, 46 MB); the platform is in the file name (win32-x64-msvc).
for (const dir of new Set([...files].map(npmPackageDir).filter(Boolean))) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isFile() && e.name.endsWith('.node') && e.name.includes(`${process.platform}-${process.arch}`)) files.add(join(dir, e.name));
  }
}

// ---- 1b. select native runtime dlls accurately before collecting licences (1:1 DLL <-> license match) ---------------------------
const buildDir = join(nativeRoot, 'build');
// the data world's addon (loads the precompiled system dlls); getNativeAddon() requires it by a computed path, the tracer cannot see that
const dataAddon = join(nativeRoot, 'build-data/data_core_native.node');
const usesDataAddon = [...files].some(f => /native[\\/]src[\\/]data[\\/]nativeTarget\.js$/.test(f));
if (usesDataAddon) { if (!existsSync(dataAddon)) { console.error(`missing ${dataAddon}: run npm run build in packages/native first`); process.exit(1); } files.add(dataAddon); }
const nativeFiles = [
  'threedog_native.node',
  'dxcompiler.dll', 'dxil.dll',                       // DXC (addon/shader.cpp)
  'WebView2Loader.dll',                               // HTML UI (addon/webview.cpp), needs the Evergreen WebView2 Runtime on the machine
];
if (wantDlss) {
  nativeFiles.push('sl.interposer.dll', 'sl.common.dll', 'sl.dlss.dll', 'sl.pcl.dll', 'sl.reflex.dll', 'nvngx_dlss.dll');
}
if (wantFrameGen) {
  nativeFiles.push('sl.dlss_g.dll', 'nvngx_dlssg.dll');
}
if (wantRt) {
  for (const rr of ['sl.dlss_d.dll', 'nvngx_dlssd.dll']) {
    if (existsSync(join(buildDir, rr))) nativeFiles.push(rr);
  }
}
if (wantFsr3) {
  nativeFiles.push('amd_fidelityfx_dx12.dll');
}

// ---- 1c. third-party licences of everything that ships (npm packages from the traced files + the exact dlls selected above) -------
// Collected before anything is copied: a missing licence text stops the pack. `--check-licenses` stops here (native test: new dependency without licence fails).
let licenseSet;
try { licenseSet = collectLicenses({ files, nativeRoot, shippedDlls: nativeFiles }); } catch (e) { console.error(`✗ ${e.message}`); process.exit(1); }
if (args.includes('--check-licenses')) {
  for (const c of licenseSet) console.log(`  ${c.name} ${c.version} [${c.license}] ${c.texts.length} text(s)`);
  console.log(`✓ licences: ${licenseSet.length} components, all with original text`);
  process.exit(0);
}
for (const f of nativeFiles) {
  if (!existsSync(join(buildDir, f))) { console.error(`missing ${join(buildDir, f)}: run npm run build first`); process.exit(1); }
}

// ---- 3. lay out the folder -----------------------------------------------------------------------------------------------------
const all = new Set([...files, ...nativeFiles.map(f => join(buildDir, f))]);
// Include the nearest package.json before deciding which paths must stay together.
const { root } = releaseLayout([...all]);
for (const f of all) {
  for (let d = dirname(f); ; d = dirname(d)) {
    const pkg = join(d, 'package.json');
    if (existsSync(pkg)) { all.add(pkg); break; }
    if (d === root || dirname(d) === d) break;
  }
}
const { path: shipPath } = releaseLayout([...all], linked ? undefined : runtimeDir);
const release = stageRelease(destination, sources, join('app', shipPath(buildDir)));
const outDir = release.path;
const app = join(outDir, 'app');
const copy = (src, dst) => { mkdirSync(dirname(dst), { recursive: true }); copyFileSync(src, dst); };
for (const f of all) copy(f, join(app, shipPath(f)));
// baked copies: <game>/baked/index.json + the hash folders it lists (only this run's successful bakes)
if (files.has(atNative('src/assets/assets.js'))) {
  const devCache = join(gameDir, '.threedog/baked'), shipDir = join(app, shipPath(gameDir), 'baked');
  const entries = {};
  mkdirSync(shipDir, { recursive: true });
  const copyTree = (src, dst) => { for (const e of readdirSync(src, { withFileTypes: true })) e.isDirectory() ? copyTree(join(src, e.name), join(dst, e.name)) : copy(join(src, e.name), join(dst, e.name)); };
  for (const [key, hash] of baked) {
    entries[key] = { hash };  // bind the exact generation we copy, without dev paths or file timestamps
    if (!existsSync(join(shipDir, hash))) copyTree(join(devCache, hash), join(shipDir, hash));
  }
  writeFileSync(join(shipDir, 'index.json'), JSON.stringify({ version: 1, entries }, null, 1));
}
writeFileSync(join(app, 'entry.txt'), shipPath(entry).split(sep).join('/'));

// licences next to the binaries: licenses/<component>/<file> + THIRD-PARTY-LICENSES.txt, generated from licenseSet (tools/licenses.mjs).
// The NVIDIA RTX SDK terms require the notice to travel with nvngx_*.dll; the EULA template is what the game's own EULA has to carry (README "发布清单").
renderLicenses(licenseSet, (rel, text) => { const dst = join(outDir, rel); mkdirSync(dirname(dst), { recursive: true }); writeFileSync(dst, text); });
if (nativeFiles.some(f => f.startsWith('nvngx_'))) {
  copy(join(nativeRoot, 'thirdparty/licenses/EULA-NVIDIA-terms-template.txt'), join(outDir, 'licenses/EULA-NVIDIA-terms-template.txt'));
}

// ---- 4. launcher exe: Node SEA ---------------------------------------------------------------------------------------------------
// The injected script is CJS (SEA requirement). With the main-context dynamic import loader it imports src/launch.js from app/ and hands it the entry:
// the same native startup bin/run.mjs runs (resolve hook, native engine factory, then the game), so an ordinary `import { createEngine } from 'threedog'` game boots on native.
const gui = !args.includes('--console');   // release pack: GUI subsystem, patched into the exe after the prewarm run (4c)
const prewarmToken = randomBytes(16).toString('hex');
const tmp = join(outDir, '.sea');
mkdirSync(tmp, { recursive: true });
writeFileSync(join(tmp, 'launcher.cjs'), `
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), { pathToFileURL } = require('node:url');
const dir = path.dirname(process.execPath);
const entry = path.join(dir, 'app', fs.readFileSync(path.join(dir, 'app', 'entry.txt'), 'utf8').trim());
const launch = path.join(dir, 'app', ${JSON.stringify(shipPath(join(nativeRoot, 'src/launch.js')).split(sep).join('/'))});
process.argv[1] = entry;   // the game reads process.argv.slice(2)
process.chdir(dir);
// packed build: native data systems load the precompiled dlls in syscache/, never invoke MSVC (only internal build-time prewarm token may override)
const isPrewarm = process.env.THREEDOG_NATIVE_COLLECT === '1' && process.env.THREEDOG_PREWARM_TOKEN === ${JSON.stringify(prewarmToken)};
process.env.THREEDOG_PACKED = isPrewarm ? '0' : '1';
if (!isPrewarm) delete process.env.THREEDOG_NATIVE_COLLECT;
delete process.env.THREEDOG_PREWARM_TOKEN;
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
  const msvcEnv = usesDataAddon ? join(app, shipPath(join(nativeRoot, 'src/data/addon/msvc-env.cmd'))) : null;
  if (msvcEnv) copy(join(nativeRoot, 'src/data/addon/msvc-env.cmd'), msvcEnv);
  if (prewarmArgs.some(a => a === '--save-dir' || a.startsWith('--save-dir='))) throw Error('Prewarm uses a private save directory');
  const r = spawnSync(exe, [...prewarmArgs, '--save-dir', release.saves], { cwd: outDir, encoding: 'utf8', timeout: 300000,
    env: { ...process.env, THREEDOG_NO_LAUNCHER_LOG: '1', THREEDOG_PACKED: '0', THREEDOG_NATIVE_COLLECT: '1', THREEDOG_PREWARM_TOKEN: prewarmToken, THREEDOG_SYSCACHE: join(outDir, 'syscache') } });
  // a failed run means the packed game itself does not start (a file the trace missed, a crash): stop loudly instead of shipping it
  if (r.status !== 0) { console.error(`✗ prewarm run failed (exit ${r.status}): the packed game does not start; nothing precompiled. Its output:
${(r.stderr || r.stdout || '').slice(0, 2000)}`); process.exit(1); }
  rmSync(join(outDir, 'crash.log'), { force: true });
  // Remove hardware/driver-specific dev PSO cache produced during prewarm; keep portable DXIL shader-cache.
  rmSync(join(app, shipPath(join(buildDir, 'pso-cache'))), { recursive: true, force: true });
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

if (baked.size) console.log(`baked models shipped (source glb left out): ${[...baked.keys()].join(', ')}`);
if (bakeFailed.length) console.log(`! bake failed, source shipped as is: ${bakeFailed.join(', ')}`);
const nSys = existsSync(join(outDir, 'syscache')) ? readdirSync(join(outDir, 'syscache')).filter(f => f.endsWith('.dll')).length : 0;
release.commit();
console.log(`packed ${list.length} files plus release manifest, ${(total / 1048576).toFixed(1)} MB -> ${destination}`);
console.log(`prewarm: ${nSys} precompiled data world system dll(s) in syscache/ (the packed game never runs MSVC)`);
console.log(`run: ${join(destination, basename(exe))}   (${gui ? 'GUI subsystem, output in launcher.log; pack with --console for headless runs' : 'console subsystem; headless: ' + name + '.exe --headless --frames 60 --shot out.png'})`);
