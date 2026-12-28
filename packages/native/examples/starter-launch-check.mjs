// Run the unmodified starter through both public entry paths outside the repository.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tempProject } from './fixtures/tempProject.mjs';
import { join, resolve } from 'node:path';

const cwd = tempProject('3dog-launch-');
console.log('Project:', cwd);
const run = (bin, ...args) => {
  const file = resolve(import.meta.dirname, '../bin', bin + '.mjs');
  const r = spawnSync(process.execPath, [file, ...args], { cwd, timeout: 60000, encoding: 'utf8', windowsHide: true });
  if (r.error) throw r.error;
  assert.equal(r.status, 0, r.stdout + r.stderr);
  console.log(bin, args.join(' '), 'exit', r.status);
};
const size = name => {
  const png = readFileSync(join(cwd, name));
  assert.equal(png.toString('ascii', 1, 4), 'PNG');
  return [png.readUInt32BE(16), png.readUInt32BE(20)];
};
run('threedog-native', '--init', '.');
run('run', 'main.mjs', '--headless', '--frames', '2', '--width', '96', '--height', '64', '--no-rt', '--shot', 'requested.png');
assert.deepEqual(size('requested.png'), [96, 64]);
assert.ok(!existsSync(join(cwd, 'frame.png')));
run('run', 'main.mjs', '--headless', '--frames', '30');
assert.ok(!existsSync(join(cwd, 'frame.png')));
run('threedog-native', 'main.mjs', '--shot', '--width', '120', '--height', '80');
assert.deepEqual(size('frame.png'), [120, 80]);
run('run', 'main.mjs', '--width', '100', '--height', '60', '--shot', 'auto.png');
assert.deepEqual(size('auto.png'), [100, 60]);
writeFileSync(join(cwd, 'headless.mjs'), `import { runGame } from 'threedog-native/core';
await runGame({headless:true, width:96, height:64, saveDir:'./saves'}, () => {});`);
run('run', 'headless.mjs');
console.log('PASS launcher shot, bounded prewarm arguments and direct starter shot');

