import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { sourceStatus, trackSources } from '../src/control/devSources.js';
import { importHotSource } from '../src/host/devBridge.js';
import { tempProject } from './fixtures/tempProject.mjs';

test('the CLI dev root covers shared modules even when launched from another directory', () => {
  const cwd = tempProject('native-explicit-root-'), root = join(cwd, 'game');
  const cli = join(import.meta.dirname, '../bin/threedog-native.mjs');
  const entry = join(root, 'level', 'main.mjs');
  const src = new URL('../src/control/devSources.js', import.meta.url).href;
  mkdirSync(join(root, 'level'), { recursive: true });
  writeFileSync(join(root, 'shared.mjs'), 'export const tile = 2');
  writeFileSync(entry, `import '../shared.mjs';
    import { sourceStatus } from ${JSON.stringify(src)};
    console.log(JSON.stringify(sourceStatus(null, ${JSON.stringify(root)}).plan.restartOnly));`);
  const env = { ...process.env, THREEDOG_NATIVE_GUIDE: '0' };
  delete env.THREEDOG_DEV_ROOT;
  delete env.THREEDOG_OBSERVE_REVISION;
  for (const args of [['--dev-root', root], ['--dev-root=game']]) {
    const output = execFileSync(process.execPath, [cli, entry, '--dev', ...args], { env, cwd, encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert.deepEqual(JSON.parse(output), ['level/main.mjs', 'shared.mjs']);
  }
});

test('live source plans cover sibling project modules without treating dependencies as swappable', async t => {
  const dir = tempProject('native-live-plan-'), root = join(dir, 'game');
  const path = file => join(root, file);
  const write = (file, text) => writeFileSync(path(file), text);
  mkdirSync(path('level'), { recursive: true });
  mkdirSync(path('node_modules'));
  write('level/main.mjs', "import '../config.mjs'; import '../../outside.mjs'; import '../node_modules/lib.mjs';");
  write('config.mjs', 'export const size = 1');
  write('../outside.mjs', 'export const outside = 1');
  write('node_modules/lib.mjs', 'export const lib = 1');
  write('look.mjs', "import './config.mjs'; export const hue = 1");
  const prev = process.env.THREEDOG_DEV_ROOT;
  t.after(() => { if (prev === undefined) delete process.env.THREEDOG_DEV_ROOT; else process.env.THREEDOG_DEV_ROOT = prev; });
  process.env.THREEDOG_DEV_ROOT = root;
  const entry = path('level/main.mjs');
  trackSources(entry);
  await import(pathToFileURL(entry));
  const { source } = await importHotSource(pathToFileURL(path('look.mjs')).href + '?v=1');
  const hot = { _materials: new Map([[path('look.mjs'), { source, version: 1 }]]) };
  const status = () => sourceStatus(hot, root);
  assert.equal(status().checked, 3);
  assert.deepEqual(status().plan.restartOnly, ['config.mjs', 'level/main.mjs']);
  assert.equal(status().plan.action, 'none');
  write('look.mjs', 'export const hue = 2');
  write('../outside.mjs', 'export const outside = 2');
  write('node_modules/lib.mjs', 'export const lib = 2');
  assert.equal(status().plan.action, 'reload');
  assert.deepEqual(status().plan.reload, [{ kind: 'material', path: 'look.mjs' }]);
  write('config.mjs', 'export const size = 2');
  assert.equal(status().plan.action, 'restart');
  assert.deepEqual(status().plan.reload, []);
  assert.equal(status().differences.length, 2);
  write('config.mjs', 'export const size = 1');
  await import(pathToFileURL(path('look.mjs')));
  assert.equal(status().plan.action, 'restart', 'mixed hot and plain imports cannot all be updated');
  assert.deepEqual(status().plan.reload, []);
});
