// Build a single-file ESM bundle of Three.js WebGPU/TSL + internal three/src/* modules
// used by threedog-native so Node cold-start loads 1 bundled file (~120 ms) instead of ~750 loose NTFS files (~1,550 ms).
// Every bundled specifier re-exports from this single module instance, preserving singleThreeGuard.
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const NATIVE_ROOT = resolve(HERE, '..');
const REPO_ROOT = resolve(NATIVE_ROOT, '../..');
const OUT_DIR = join(NATIVE_ROOT, 'build');
const BUNDLE_FILE = join(OUT_DIR, 'three-src-bundle.mjs');
const SHIMS_DIR = join(OUT_DIR, 'three-shims');
const META_FILE = join(OUT_DIR, 'three-src-bundle.json');

const req = createRequire(join(NATIVE_ROOT, 'src/three-src-hooks.mjs'));
const threeWebGpuPath = req.resolve('three/src/Three.WebGPU.js');
const threeRoot = resolve(dirname(threeWebGpuPath), '..');
const threePkg = JSON.parse(readFileSync(join(threeRoot, 'package.json'), 'utf8'));

function collectThreeSrcSpecifiers() {
  const specs = new Set(['three/src/Three.WebGPU.js', 'three/src/Three.TSL.js']);
  const re = /['"](three\/src\/[^'"]+\.js)['"]/g;
  const skip = new Set(['node_modules', 'out', 'build', 'build-bc', 'build-data', '.git', 'thirdparty', '.threedog']);
  const walk = dir => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(ent.name)) continue;
      const p = join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.[cm]?js$/.test(ent.name)) {
        const txt = readFileSync(p, 'utf8');
        for (const m of txt.matchAll(re)) specs.add(m[1]);
      }
    }
  };
  walk(join(REPO_ROOT, 'packages'));
  return [...specs].filter(s => existsSync(join(threeRoot, s.slice('three/'.length)))).sort();
}

async function main() {
  const t0 = performance.now();
  const specs = collectThreeSrcSpecifiers();
  const lines = [];
  for (let i = 0; i < specs.length; i++) {
    const abs = join(threeRoot, specs[i].slice('three/'.length)).replaceAll('\\', '/');
    lines.push(`import * as _m${i} from ${JSON.stringify(abs)};`);
  }
  lines.push(`export const _m = [${specs.map((_, i) => `_m${i}`).join(',')}];`);

  const rolldown = await import('rolldown');
  mkdirSync(OUT_DIR, { recursive: true });
  const virtualId = '\0threedog-three-bundle-entry.mjs';
  const bundle = await rolldown.rolldown({
    input: virtualId,
    plugins: [{
      name: 'threedog-three-virtual-entry',
      resolveId(id) { if (id === virtualId) return id; return null; },
      load(id) { if (id === virtualId) return lines.join('\n'); return null; },
    }],
    onwarn(w, warn) {
      if (w.code === 'CIRCULAR_DEPENDENCY' || w.code === 'EVAL') return;
      warn(w);
    },
  });
  await bundle.write({
    file: BUNDLE_FILE,
    format: 'es',
    sourcemap: false,
    minify: false,
  });
  await bundle.close();

  // Emit real file:// .mjs shim files so both async import() and sync createRequire() resolve standard file URLs (avoids Node 22 virtual-scheme status bug).
  rmSync(SHIMS_DIR, { recursive: true, force: true });
  mkdirSync(SHIMS_DIR, { recursive: true });
  const mod = await import(`file:///${BUNDLE_FILE.replaceAll('\\', '/')}?t=${Date.now()}`);
  const entries = {};
  for (let i = 0; i < specs.length; i++) {
    const ns = mod._m[i];
    const keys = Object.keys(ns).filter(k => k !== '__esModule');
    const hasDef = keys.includes('default');
    const names = keys.filter(k => k !== 'default');
    const shimFile = `m${i}.mjs`;
    const shimLines = [`import { _m } from '../three-src-bundle.mjs';`, `const _ns = _m[${i}];`];
    if (hasDef) shimLines.push('export default _ns.default;');
    if (names.length) shimLines.push('export const ' + names.map(n => `${n} = _ns.${n}`).join(', ') + ';');
    writeFileSync(join(SHIMS_DIR, shimFile), shimLines.join('\n') + '\n');
    entries[specs[i]] = shimFile;
  }
  writeFileSync(META_FILE, JSON.stringify({
    version: threePkg.version,
    count: specs.length,
    entries,
  }) + '\n');
  const dt = (performance.now() - t0).toFixed(0);
  console.log(`[three-bundle] built ${specs.length} three/src modules (three ${threePkg.version}) in ${dt} ms -> ${BUNDLE_FILE}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
