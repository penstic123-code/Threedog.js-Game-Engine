// node bin/bake.mjs <model.glb|.gltf|.fbx|.obj | game dir> [--out dir] [--root gameDir] [--skip dir] [--force]
// Bakes models into the content-hash cache (see src/assets/bake.mjs): prints what was done, texture memory before and after, time.
// A game dir bakes every .glb/.gltf/.fbx/.obj under assets/ and art/models/ (the whole dir when it has no assets/) into <dir>/.threedog/baked/ (pack calls it that way); a single file defaults to out/baked.
// Dev leftovers (node_modules, out, .threedog, .git) and --skip (pack's output folder when it lies inside the game) are not walked.
import { readdirSync, statSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';

const args = process.argv.slice(2), opt = {}, pos = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--force') opt.force = true;
  else if (args[i].startsWith('--')) opt[args[i].slice(2)] = args[++i];
  else pos.push(args[i]);
}
const target = resolve(opt.file ?? pos[0] ?? '');
if (!(opt.file ?? pos[0]) || !existsSync(target)) { console.error('usage: node bin/bake.mjs <model.glb|.gltf|.fbx|.obj | game dir> [--out dir] [--root gameDir] [--skip dir] [--force]'); process.exit(1); }

const isDir = statSync(target).isDirectory();
const skip = opt.skip ? resolve(opt.skip).toLowerCase() : null;   // Windows paths: case-insensitive
const walk = d => readdirSync(d, { withFileTypes: true }).flatMap(x => x.isDirectory()
  ? (['node_modules', 'out', '.threedog', '.git'].includes(x.name) || join(d, x.name).toLowerCase() === skip ? [] : walk(join(d, x.name)))
  : /\.(glb|gltf|fbx|obj)$/i.test(x.name) ? [join(d, x.name)] : []);
const roots = isDir && existsSync(join(target, 'assets'))
  ? [join(target, 'assets'), join(target, 'art/models')].filter(d => existsSync(d) && statSync(d).isDirectory())
  : [target];
const files = isDir ? roots.filter(d => d.toLowerCase() !== skip).flatMap(walk) : [target];
const root = resolve(opt.root ?? (isDir ? target : resolve(target, '..')));
const outDir = resolve(opt.out ?? (isDir ? join(target, '.threedog/baked') : 'out/baked'));

// Asset-free games do not need the offline model compiler or its dependencies.
const { bakeAsset, MB } = files.length ? await import('../src/assets/bake.mjs') : {};
let failed = 0;
for (const f of files) {
  try {
    const r = await bakeAsset(f, { outDir, root, force: !!opt.force });
    const rep = r.report;
    console.log(`${r.hit ? 'cache hit' : 'baked'}  ${r.key}  ->  ${r.hash}  (${r.ms} ms${r.hit ? '' : `, bake ${rep.ms} ms`})`);
    console.log(`  texture memory: ${MB(rep.vram.before)} -> ${MB(rep.vram.after)} (${rep.textures.length} texture(s))`);
    for (const d of rep.did) console.log(`  did  ${d.code}: ${d.what}  [${d.why}]`);
    for (const p of rep.problems) console.log(`  !    ${p.code}: ${p.msg}`);
  } catch (e) { failed++; console.error(`failed  ${f}\n  ${e.message}`); }
}
console.log(`${files.length - failed}/${files.length} model(s) ready in ${outDir}`);
process.exit(failed ? 1 : 0);
