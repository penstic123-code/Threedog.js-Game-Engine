// node run9.mjs <nativeRoot> <outDir>: the 9 pictures, one process at a time
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
const [root, out] = process.argv.slice(2).map(p => resolve(p));
mkdirSync(out, { recursive: true });
const jobs = [
  ['materials-rt', 'materials-rt-raster', []], ['materials-rt', 'materials-rt-rt', ['--rt']],
  ...['low', 'medium', 'high'].map(q => ['bedroom', 'bedroom-' + q, ['--quality', q]]),
  ...['low', 'medium', 'high'].map(q => ['nightlights', 'nightlights-' + q, ['--quality', q]]),
  ['metal-gi', 'metal-gi-high', ['--quality', 'high']],
];
const staging = mkdtempSync(join(out, '.captures-'));
try {
  for (const [scene, name, extra] of jobs) {
    const path = join(staging, name + '.png');
    const args = [join(import.meta.dirname, 'seeded-shot.mjs'), root, scene, path, ...extra, '--exposure', '1'];
    const r = spawnSync(process.execPath, args, { encoding: 'utf8', cwd: root });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`${name}: ${r.stderr || r.signal || r.status}`);
    if (!readFileSync(path).length) throw new Error(`${name}: empty capture`);
    console.log(name, 'ok');
  }
  for (const [, name] of jobs) renameSync(join(staging, name + '.png'), join(out, name + '.png'));
} finally {
  rmSync(staging, { recursive: true, force: true });
}
