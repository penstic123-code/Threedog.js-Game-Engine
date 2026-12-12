// node run9.mjs <nativeRoot> <outDir>: the 9 pictures, one process at a time
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
const [root, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const jobs = [
  ['materials-rt', 'materials-rt-raster', []], ['materials-rt', 'materials-rt-rt', ['--rt']],
  ...['low', 'medium', 'high'].map(q => ['bedroom', 'bedroom-' + q, ['--quality', q]]),
  ...['low', 'medium', 'high'].map(q => ['nightlights', 'nightlights-' + q, ['--quality', q]]),
  ['metal-gi', 'metal-gi-high', ['--quality', 'high']],
];
for (const [scene, name, extra] of jobs) {
  const args = [import.meta.dirname + '/seeded-shot.mjs', root, scene, `${out}/${name}.png`, ...extra, '--exposure', '1'];
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', cwd: root });
  console.log(name, r.status, (r.stderr || '').split('\n').filter(l => /error|fail/i.test(l)).slice(0, 2).join(' | '));
}
