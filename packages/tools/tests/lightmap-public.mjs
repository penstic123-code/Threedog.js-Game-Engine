import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ENGINE, ROOT, viteOptions } from '../paths.mjs';

export const name = 'lightmap public: browser builds keep the published atlas and custom files only';

export async function run({ check }) {
  const { build } = await import('vite');
  const root = mkdtempSync(join(ROOT, '.threedog', 'zz-lightmap-'));
  try {
    const source = join(root, 'static'), light = join(source, 'light/main');
    cpSync(join(ENGINE, 'public/fixtures/lightmap/quads'), light, { recursive: true });
    writeFileSync(join(root, 'index.html'), '<title>lightmap</title>');
    const extra = ['p0_0_0_b.sun.k0.ktx2', 'p0_0_0.sig', 'uv1/01234567_12345678_' + '0'.repeat(64) + '.bin'];
    for (const file of [...extra, 'custom.ktx2', 'uv1/custom.bin']) writeFileSync(join(light, file), 'fixture');
    writeFileSync(join(source, 'manifest.json'), '{}');
    writeFileSync(join(source, 'p0_0_0.sig'), 'unrelated');
    const compile = async options => build(await viteOptions(root, { publicDir: 'static', logLevel: 'error', build: options }));
    await compile({ outDir: 'release' });
    const out = join(root, 'release/light/main');
    check('the active atlas, custom files and unrelated manifest directory survive',
      ['p0_0_0.sun.k0.ktx2', 'manifest.json', 'custom.ktx2', 'uv1/custom.bin'].every(f => existsSync(join(out, f))) &&
      existsSync(join(root, 'release/p0_0_0.sig')));
    check('the inactive slot, marker and old layout remain only in the source',
      extra.every(f => existsSync(join(light, f)) && !existsSync(join(out, f))));
    // Reuse the very same plugin objects, as a programmatic builder does.
    const shared = await viteOptions(root, { publicDir: 'static', logLevel: 'error' });
    const compileShared = (outDir, options = {}) => build({ ...shared, build: { ...shared.build, outDir, ...options } });
    await compileShared('initial');
    await compileShared('disabled', { copyPublicDir: false });
    check('a previously filtered build cannot enable a disabled public copy',
      !existsSync(join(root, 'disabled/light')));
    await build({ ...shared, publicDir: false, build: { ...shared.build, outDir: 'none' } });
    check('a build without a public directory never inherits files from a previous build',
      !existsSync(join(root, 'none/light')));
    const outputs = ['one', 'two'].map(name => ({ dir: join(root, name) }));
    await compileShared('multi', { rolldownOptions: { output: outputs } });
    check('every output receives the same filtered lightmap',
      outputs.every(({ dir }) => existsSync(join(dir, 'light/main/manifest.json')) && !existsSync(join(dir, 'light/main/p0_0_0.sig'))));
    await compile({ outDir: 'off', copyPublicDir: false });
    await compile({ outDir: 'memory', write: false });
    check('disabled and memory-only builds do not copy public files',
      !existsSync(join(root, 'off/light')) && !existsSync(join(root, 'memory')));
  } finally { rmSync(root, { recursive: true, force: true }); }
}
