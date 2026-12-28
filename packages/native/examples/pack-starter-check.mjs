// Build and run external starter and explicitly extended projects from their offline packs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tempProject } from './fixtures/tempProject.mjs';

const native = resolve(import.meta.dirname, '..');
const root = tempProject('3dog-pack-');
const game = join(root, 'game'), out = join(root, 'out');
console.log(root);

function run(exe, args, cwd) {
  // The release must still ignore an inherited development setting.
  const env = { ...process.env, THREEDOG_DEV: '1', THREEDOG_DEV_ROOT: root, THREEDOG_PACKED: '0', THREEDOG_SAVE_DIR: join(root, 'saves') };
  delete env.THREEDOG_NATIVE_COLLECT;
  delete env.NODE_PATH;
  delete env.NODE_OPTIONS;
  const r = spawnSync(exe, args, { cwd, env, encoding: 'utf8', timeout: 360000, windowsHide: true });
  console.log(r.stdout, r.stderr);
  if (r.error) throw r.error;
  assert.equal(r.status, 0);
  return r.stdout;
}

function pack(entry, dest, name, ...args) {
  assert.ok(!existsSync(dest));
  run(process.execPath, [join(native, 'tools/pack.mjs'), entry, '--out', dest, '--name', name, '--console', ...args], root);
  return readdirSync(join(dest, 'app'), { recursive: true }).map(f => f.replaceAll('\\', '/'));
}

run(process.execPath, [join(native, 'bin/threedog-native.mjs'), '--init', game], root);
// Outside gameDir so the asset copy cannot satisfy the nested dependency.
const fixture = join(root, 'fixture');
mkdirSync(join(fixture, 'nested'), { recursive: true });
writeFileSync(join(fixture, 'package.json'), '{"type":"commonjs"}');
writeFileSync(join(fixture, 'index.cjs'), "module.exports = () => require('./nested');");
writeFileSync(join(fixture, 'nested/index.js'), "module.exports = require('./value');");
writeFileSync(join(fixture, 'nested/value.js'), 'module.exports = 42;');
const entry = join(game, 'main.mjs');
writeFileSync(join(game, '.env.local'), 'PACK_TEST=local-only');
mkdirSync(join(game, 'notes'));
writeFileSync(join(game, 'notes/AGENTS.md'), 'in-game artifact');
appendFileSync(entry, `
import probe from '../fixture/index.cjs';
import { THREE as rootThree, runGame as rootRun } from 'threedog-native';
import { THREE as coreThree, runGame as coreRun } from 'threedog-native/core';
import { Vector3 } from 'three';
if (rootRun !== coreRun || rootThree !== coreThree || rootThree.Vector3 !== Vector3) throw Error('duplicate runtime');
if (probe() !== 42) throw Error('missing CommonJS dependency');
if (process.env.THREEDOG_NATIVE_COLLECT !== '1' && process.env.THREEDOG_PACKED !== '1') throw Error('not the release launcher');
`);

const files = pack(entry, out, 'Starter');
assert.ok(files.includes('project/game/notes/AGENTS.md'), 'nested game content should remain');
assert.ok(!files.some(f => /(?:^|\/)game\/(?:jsconfig\.json|AGENTS\.md|\.gitignore|\.env\.local)$/i.test(f)));
assert.equal(readFileSync(join(out, 'app/entry.txt'), 'utf8'), 'project/game/main.mjs');
for (const module of ['/src/uiHost.html', '/src/uiThreeStub.js', '/baked/index.json', '/fixture/nested/value.js'])
  assert.ok(files.some(f => f.endsWith(module)), module);
for (const module of [
  /\/core\/data\//, /\/src\/data\//, /\/node_modules\/node-web-audio-api\//, /data_core_native\.node$/,
  /\/modules\/gameplay\//, /\/core\/audio\/Audio\.js$/, /\/engine\/(?:game|state|world|audio|tool)Services\.js$/,
  /\/src\/control\/(?:observe|pixel|client)\.js$/, /\/src\/(?:rayApi|devBridge|hot)\.js$/, /\/node_modules\/(?:sharp|vite|playwright)\//,
]) assert.ok(!files.some(f => module.test(f)), String(module));

const shot = ['--frames', '4', '--width', '192', '--height', '108', '--shot', 'test.png'];
run(join(out, 'Starter.exe'), ['--headless', ...shot], out);
if (process.argv.includes('--window')) run(join(out, 'Starter.exe'), shot, out);
const png = readFileSync(join(out, 'test.png'));
assert.equal(png.toString('ascii', 1, 4), 'PNG');
assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [192, 108]);

const extended = join(root, 'extended');
mkdirSync(extended);
const extEntry = join(extended, 'main.mjs');
writeFileSync(extEntry, `
import { runGame, THREE } from 'threedog-native';
import { FsSaveStore } from 'threedog-native/host';
import { NativeClient } from 'threedog-native/client';
import { syncRayMaterial } from 'threedog-native/raytracing';
if ([FsSaveStore, NativeClient, syncRayMaterial].some(v => typeof v !== 'function')) throw Error('missing extension entry');
const options = JSON.parse('{"data":true,"state":{"files":false},"streaming":true,"target":"js","quality":{"rt":false,"upscaler":"off"}}');
await runGame(options, engine => {
  if (!engine.saves || !engine.stream || !engine.data) throw Error('missing configured service');
  const world = engine.data;
  world.define.component('P', { x: 'f32' });
  world.system('move', { writes: ['P'] }, p => { p.x += 1; });
  world.spawn({ P: { x: 1 } });
  engine.scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ color: 0x549ad5 })));
  engine.camera.position.z = 4;
  engine.onFixed(() => {
    if (world.columns.P.x[0] > 1) console.log('compiled packed system stepped');
  });
});
`);
const extOut = join(root, 'extOut');
const ext = pack(extEntry, extOut, 'Expanded', '--no-prewarm');
for (const module of ['/core/data/compile.js', '/src/data/nativeTarget.js', '/build-data/data_core_native.node',
  '/src/control/client.js', '/src/rayApi.js', '/core/engine/audioService.js', '/core/engine/gameServices.js'])
  assert.ok(ext.some(f => f.endsWith(module)), module);
assert.equal(ext.filter(f => f.includes('/node-web-audio-api/') && f.endsWith('.node')).length, 1);
assert.match(run(join(extOut, 'Expanded.exe'), ['--headless', '--frames', '4', '--width', '192', '--height', '108'], extOut), /compiled packed system stepped/);
console.log('PASS minimal prewarm and capture, external CommonJS closure, shared Three, and dynamic extension pack');
