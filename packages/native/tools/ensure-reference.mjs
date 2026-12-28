// npm test compares textured on Native with a real Chrome WebGPU reference.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NATIVE_TONE } from '../src/picturePolicy.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const png = join(root, 'out/ref-textured.png'), stamp = png + '.json';
const threeDir = dirname(dirname(createRequire(import.meta.url).resolve('three')));
const three = JSON.parse(readFileSync(join(threeDir, 'package.json'), 'utf8')).version;
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const key = { three, tone: NATIVE_TONE, scene: digest(join(root, 'scene/textured.js')), renderer: digest(join(root, 'bin/reference.mjs')) };
const receipt = () => JSON.stringify({ ...key, png: digest(png) });
if (!existsSync(png) || !existsSync(stamp) || readFileSync(stamp, 'utf8') !== receipt()) {
  console.log('out/ref-textured.png missing or stale: generating it');
  const r = spawnSync(process.execPath, ['bin/reference.mjs', 'textured', 'out/ref-textured.png'], { cwd: root, stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
  writeFileSync(stamp, receipt());
}
