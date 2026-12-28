// Bake: npm run bake [-- name …]
// Exports code-generated models (the bake list in this workspace's bake.js files) to this workspace's public/models/baked/<name>.glb and writes the manifest index.json.
// A built game reads these files directly (fast); in development engine.assets notices changed generator code and computes on the fly with a hint, so no need to bake every time.
// When you need to run it:
//   · before building for release (npm run build reports an error if a baked file is out of date)
//   · to take a generated model into Blender: after baking, write that entry in the bake list as { build, source: 'file' }, and the file is no longer overwritten
// Incremental: entries whose hash (generator source + parameters + contents of the file it lives in and the files it imports) did not change are not re-baked. Only unmodified generated files are removed when a name leaves the list.
//
//   npm run bake                 bake what changed
//   npm run bake -- city-block   bake only this one (several allowed)
//   npm run bake -- --force      re-bake everything
//   npm run bake -- --gen [--page /p/]  write gen/pack (public/gen/pack/*.pack + index.json) of the kinds that ship 'pack' or 'auto'; see gen-pack.mjs
//   npm run bake -- -w my-game  bake a game's (default: the workspace of the current directory, then the engine package)
import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { keyMaker, staleBaked } from './vite/vite-threedog-cache.js';
import { cli, rel, TOOLS } from './paths.mjs';
import { kb } from './lib/text.mjs';
import { checkModelOutputs, dropLevels, editedOutput, levelsFor, modelDraft } from './assets-lod.mjs';
import { bakeFiles } from './bake-names.js';
import { writeAtomic } from './lib/atomic.mjs';

// One parse of the line for every form: `bake lightmap …` hands the rest of its line (options of the native baker, unknown here) on, `--gen` writes the gen pack
const lightmap = process.argv[2] === 'lightmap';
const { dir: ROOT, opt, rest: only } = cli(process.argv.slice(lightmap ? 3 : 2), { flags: ['force', 'gpu', 'software', 'gen'], values: ['page'], positional: true, passthrough: lightmap });   // ROOT = the workspace to bake
// `threedog bake lightmap`: the lightmap baker runs on the native runtime (DX12 ray tracing), not in this browser pipeline
if (lightmap) {
  const { spawnSync } = await import('node:child_process');
  const script = resolve(TOOLS, '../native/bin/bakeLightmap.mjs');
  if (!existsSync(script)) { console.error('✗ lightmap-bake-needs-native: `threedog bake lightmap` runs on the native runtime (packages/native), which is not part of this install'); process.exit(1); }
  process.exit(spawnSync(process.execPath, [script, ROOT, ...only], { stdio: 'inherit' }).status ?? 1);
}
// `threedog bake --gen`: the pack of generated outputs (gen-pack.mjs), not the model bake
if (opt.gen) { const { genPack } = await import('./gen-pack.mjs'); await genPack(ROOT, opt.page ?? '/'); process.exit(process.exitCode ?? 0); }
const t0 = Date.now();
const DIR = resolve(ROOT, 'public/models/baked'), INDEX = resolve(DIR, 'index.json');
const force = !!opt.force;

const index = Object.assign(Object.create(null), existsSync(INDEX) ? JSON.parse(readFileSync(INDEX, 'utf8')) : {});
try { checkModelOutputs(DIR, Object.entries(index), []); }
catch (e) { console.error('✗ bake: ' + e.message); process.exit(1); }
// If nothing changed (manifest files and the files they import are identical, baked files are all there), no browser is needed
const withExists = Object.fromEntries(Object.entries(index).map(([k, v]) => [k, {
  ...v, exists: existsSync(resolve(DIR, v.file)), missingLevel: v.lods?.some(f => !existsSync(resolve(DIR, f))),
}]));
const keyOf = keyMaker(ROOT), SIG = resolve(ROOT, '.threedog/bake-sig');
const sig = keyOf.filesHash(keyOf.bakeLists()) + ':' + Object.keys(index).sort().join(',');
if (!force && !only.length && existsSync(SIG) && readFileSync(SIG, 'utf8') === sig
  && !Object.values(withExists).some(v => v.missingLevel && v.source !== 'file') && !staleBaked(ROOT, index, keyOf).length) {
  console.log(`Nothing changed, no re-bake needed (${Object.keys(index).length} total, took ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  process.exit(0);
}

const { withBrowser, devServer } = await import('./browser.mjs');   // loaded only when there is something to bake
const errors = [];
let results = [];
await withBrowser(async ({ base, launch }) => {
  const page = await (await launch()).newPage();
  page.on('pageerror', e => errors.push(String(e)));
  // The first time vite meets a new dependency it re-optimizes and reloads the page, and a dynamic import may fail: retry
  for (let i = 0; i < 3; i++) {
    try {
      await page.goto(base + '/@fs' + TOOLS.replace(/\\/g, '/').replace(/^(?!\/)/, '/') + '/bake.html');   // a page in the tools package, opened through vite's /@fs/
      await page.waitForFunction(() => window.threedogBakeReady, null, { timeout: 60000 });
      results = await page.evaluate(a => window.threedogBake(a), { only, index: withExists, force });
      errors.length = 0;
      break;
    } catch (e) { errors.push(String(e).split('\n')[0]); }
  }
}, { exitOnFail: true, server: () => devServer(ROOT, { cacheDir: '.threedog/vite-bake' }) });   // its own dependency cache: no fight with a running npm run dev over node_modules/.vite
if (errors.length) { console.log('Bake page error:\n  ' + errors.join('\n  ')); process.exit(1); }

mkdirSync(DIR, { recursive: true });
const seen = new Set(results.map(r => r.name));
const unknown = only.filter(n => !seen.has(n));
if (unknown.length) { console.log(`✗ not in the bake list: ${unknown.join(', ')}`); process.exit(1); }
const planned = bakeFiles(index, results);
try { checkModelOutputs(DIR, Object.entries(index), planned); }
catch (e) { console.error('✗ bake: ' + e.message); process.exit(1); }
const drafts = new Map();
let bytes = 0;
async function prepare(r) {
  if (r.status !== 'baked') {
    if (r.status === 'file') index[r.name].source = 'file';
    const why = { same: 'unchanged', file: 'file wins (source: file)', skip: '' }[r.status];
    if (why) console.log(`  ${why}  ${r.name}`);
    return;
  }
  const buf = Buffer.from(r.data, 'base64'), { file } = planned.get(r.name);
  const draft = modelDraft(DIR, file, index[r.name]);
  drafts.set(r.name, draft);
  writeFileSync(draft.path, buf);
  let lods;
  try { lods = (await levelsFor(draft.path, draft.dir, file.slice(0, -4))).files; }
  catch (err) { console.log(`  ! no levels for ${r.name} (${err.message})`); }
  index[r.name] = { file, key: r.key, src: r.src, params: r.params, from: r.from, bytes: buf.length,
    ...(lods?.length ? { lods } : {}), ...(r.source === 'file' ? { source: 'file' } : {}) };
  bytes += buf.length;
}
// An edited file late in the list must not leave earlier models published without an index entry.
try {
  for (const r of results) await prepare(r);
  for (const [name, draft] of drafts) index[name].hashes = draft.prepare(index[name].lods);
  for (const draft of drafts.values()) draft.publish();
} catch (e) { console.error('✗ bake: ' + e.message); process.exitCode = 1; }
finally { for (const draft of drafts.values()) draft.close(); }
if (process.exitCode) process.exit(1);
for (const r of results) if (r.status === 'baked') {
  console.log(`✓ ${r.name}  ${kb(index[r.name].bytes)} (generated in ${r.ms} ms, from ${r.from})`);
}
for (const [name, it] of Object.entries(index)) if (!only.length && !seen.has(name)) {
  const path = resolve(DIR, it.file);
  if (it.source !== 'file' && !editedOutput(DIR, it)) {
    if (existsSync(path)) unlinkSync(path);
    dropLevels(DIR, it.file.slice(0, -4), it.lods);
    console.log(`  deleted  ${name} (no longer in the list)`);
  } else console.log(`  kept     ${name} (no longer in the list, kept ${it.file} and its levels)`);
  delete index[name];
}
writeAtomic(INDEX, JSON.stringify(index, null, 1));
// a run on named models skipped the others: only a whole run may say everything is baked
if (!only.length) { mkdirSync(dirname(SIG), { recursive: true }); writeAtomic(SIG, keyOf.filesHash(keyOf.bakeLists()) + ':' + Object.keys(index).sort().join(',')); }
console.log(`\n${rel(ROOT)}: baked ${drafts.size} (${kb(bytes)}), ${Object.keys(index).length} total, took ${((Date.now() - t0) / 1000).toFixed(1)} s`);
process.exit(0);
