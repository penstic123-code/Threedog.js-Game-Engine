// Bake: npm run bake [-- name …]
// Exports code-generated models (the bake list in this workspace's bake.js files) to this workspace's public/models/baked/<name>.glb and writes the manifest index.json.
// A built game reads these files directly (fast); in development engine.assets notices changed generator code and computes on the fly with a hint, so no need to bake every time.
// When you need to run it:
//   · before building for release (npm run build reports an error if a baked file is out of date)
//   · to take a generated model into Blender: after baking, write that entry in the bake list as { build, source: 'file' }, and the file is no longer overwritten
// Incremental: entries whose hash (generator source + parameters + contents of the file it lives in and the files it imports) did not change are not re-baked. Files for names removed from the list are deleted (except source: 'file' ones, which are kept).
//
//   npm run bake                 bake what changed
//   npm run bake -- city-block   bake only this one (several allowed)
//   npm run bake -- --force      re-bake everything
//   npm run bake -- --gen [--page /p/]  write gen/pack (public/gen/pack/*.pack + index.json) of the kinds that ship 'pack' or 'auto'; see gen-pack.mjs
//   npm run bake -- -w my-game  bake a game's (default: the workspace of the current directory, then the engine package)
import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync } from 'node:fs';
import { resolve, dirname, basename } from 'node:path';
import { keyMaker, staleBaked } from './vite/vite-threedog-cache.js';
import { cli, rel, TOOLS } from './paths.mjs';
import { kb } from './lib/text.mjs';
import { levelsFor } from './assets-lod.mjs';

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

const index = existsSync(INDEX) ? JSON.parse(readFileSync(INDEX, 'utf8')) : {};
// If nothing changed (manifest files and the files they import are identical, baked files are all there), no browser is needed
const keyOf = keyMaker(ROOT), SIG = resolve(ROOT, '.threedog/bake-sig');
const sig = keyOf.filesHash(keyOf.bakeLists()) + ':' + Object.keys(index).sort().join(',');
if (!force && !only.length && existsSync(SIG) && readFileSync(SIG, 'utf8') === sig && !staleBaked(ROOT, index, keyOf).length) {
  console.log(`Nothing changed, no re-bake needed (${Object.keys(index).length} total, took ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  process.exit(0);
}
const withExists = Object.fromEntries(Object.entries(index).map(([k, v]) => [k, { ...v, exists: (!force || v.source === 'file') && existsSync(resolve(DIR, v.file)) }]));

const { withBrowser, devServer } = await import('./browser.mjs');   // loaded only when there is something to bake
const errors = [];
let results = [];
await withBrowser(async ({ base, launch }) => {
  const page = await (await launch()).newPage();
  page.on('pageerror', e => errors.push(String(e)));
  // The first time vite meets a new dependency it re-optimizes and reloads the page, and a dynamic import may fail: retry
  for (let i = 0; i < 3 && !results.length; i++) {
    try {
      await page.goto(base + '/@fs' + TOOLS.replace(/\\/g, '/').replace(/^(?!\/)/, '/') + '/bake.html');   // a page in the tools package, opened through vite's /@fs/
      await page.waitForFunction(() => window.threedogBakeReady, null, { timeout: 60000 });
      results = await page.evaluate(a => window.threedogBake(a), { only, index: withExists });
      errors.length = 0;
    } catch (e) { errors.push(String(e).split('\n')[0]); }
  }
}, { exitOnFail: true, server: () => devServer(ROOT, { cacheDir: '.threedog/vite-bake' }) });   // its own dependency cache: no fight with a running npm run dev over node_modules/.vite
if (errors.length) { console.log('Bake page error:\n  ' + errors.join('\n  ')); process.exit(1); }

mkdirSync(DIR, { recursive: true });
const seen = new Set(results.map(r => r.name));
const unknown = only.filter(n => !seen.has(n));
if (unknown.length) { console.log(`✗ not in the bake list: ${unknown.join(', ')}`); process.exit(1); }
/** The model's file: letters of any script kept, and never one another model has (城门 and 宝塔 both came out as _.glb, Tree and tree are one file on Windows) */
function fileFor(name) {
  const stem = name.replace(/[^\p{L}\p{N}_.-]+/gu, '_'), used = new Set(Object.entries(index).filter(([n]) => n !== name).map(([, v]) => String(v.file).toLowerCase()));
  let file = `${stem}.glb`;
  for (let i = 2; used.has(file.toLowerCase()); i++) file = `${stem}-${i}.glb`;
  return file;
}
let baked = 0, bytes = 0;
for (const r of results) {
  if (r.status !== 'baked') {
    if (r.status === 'file') index[r.name].source = 'file';
    const why = { same: 'unchanged', file: 'file wins (source: file)', skip: '' }[r.status];
    if (why) console.log(`  ${why}  ${r.name}`);
    continue;
  }
  const buf = Buffer.from(r.data, 'base64'), file = fileFor(r.name);
  writeFileSync(resolve(DIR, file), buf);
  // level files beside the model (what a far stand-in picks from, assetLod.farParts); a model that gets none (small, skinned, animated) says why in the list
  let lods = null;
  try { lods = await levelsFor(resolve(DIR, file), DIR, file.replace(/\.glb$/, '')); } catch (err) { console.log(`  ! no levels for ${r.name} (${err.message})`); }
  index[r.name] = { file, key: r.key, src: r.src, params: r.params, from: r.from, bytes: buf.length, ...(lods?.files.length ? { lods: lods.files } : {}), ...(r.source === 'file' ? { source: 'file' } : {}) };
  baked++; bytes += buf.length;
  console.log(`✓ ${r.name}  ${kb(buf.length)} (generated in ${r.ms} ms, from ${r.from})`);
}
for (const name of Object.keys(index)) if (!seen.has(name)) {   // no longer in the list
  // file comes from the committed index.json: only delete plain file names inside baked/ (a hand-edited "../x" must not delete outside it)
  const f = index[name].file;
  // a source: 'file' model was hand-edited (Blender) and cannot be regenerated: keep its file, only forget the index line
  if (index[name].source === 'file') { console.log(`  kept     ${name} (no longer in the list; source: file, so ${f} is not deleted)`); delete index[name]; continue; }
  if (typeof f === 'string' && basename(f) === f && existsSync(resolve(DIR, f))) unlinkSync(resolve(DIR, f));
  for (const l of index[name].lods ?? []) if (basename(l) === l && existsSync(resolve(DIR, l))) unlinkSync(resolve(DIR, l));
  console.log(`  deleted  ${name} (no longer in the list)`);
  delete index[name];
}
writeFileSync(INDEX, JSON.stringify(index, null, 1));
// a run on named models skipped the others: only a whole run may say everything is baked
if (!only.length) { mkdirSync(dirname(SIG), { recursive: true }); writeFileSync(SIG, keyOf.filesHash(keyOf.bakeLists()) + ':' + Object.keys(index).sort().join(',')); }
console.log(`\n${rel(ROOT)}: baked ${baked} (${kb(bytes)}), ${Object.keys(index).length} total, took ${((Date.now() - t0) / 1000).toFixed(1)} s`);
process.exit(0);
