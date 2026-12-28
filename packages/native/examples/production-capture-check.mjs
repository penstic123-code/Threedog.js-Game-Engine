// Compare one real game frame with its synchronous tool readback. A pending
// photo cannot borrow an unsubmitted surface, the next scene, or a closed device.
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { THREE as T, createEngine, runFrames } from 'threedog-native/core';
import { decodeImage } from '../../tools/lib/image.mjs';

const dir = resolve('out/R13/photos');
await mkdir(dir, { recursive: true });
const width = 320, height = 180;
const e = createEngine({ headless: true, width, height, warp: process.argv.includes('--warp'),
  renderProfile: 'unlit-flat', quality: { rt: false, upscaler: 'off', ddgi: false, log: false } });
const file = name => resolve(dir, name + '.png');
const photo = name => e.capturePng(file(name), { withUI: false });
const draw = () => runFrames(e, 1);
try {
  const workers = () => e.describe('workerPools').workerPools;
  const cores = e.host.cores();
  const idle = { workers: 0, queued: 0, inFlight: 0, completedWaiting: 0 };
  assert.deepEqual(workers(), { cores, lanes: null, assets: 0, png: 0, data: null, pipelines: idle });
  await assert.rejects(photo('too-soon'), { code: 'native-before-first-render' });
  e.scene.background = new T.Color(0x13293d);
  const box = new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial({ color: 0xfe3040 }));
  e.scene.add(box);
  e.camera.position.set(1, 1, 4); e.camera.lookAt(0, 0, 0);
  await e.start();
  await draw();
  let request;
  const hook = e.onFrame(() => { request = photo('first'); });
  const base = e.renderCount;
  await draw();
  hook.remove();
  assert.equal(e.renderCount, base + 1);
  await assert.rejects(photo('busy'), { code: 'native-capture-busy' });
  const meta = await request;
  const { pipelines, ...rest } = workers();
  assert.deepEqual(rest, { cores, lanes: null, assets: 0, png: 1, data: null });
  assert.ok(pipelines.workers >= 0 && pipelines.workers <= 8);
  assert.deepEqual(meta, { frame: base + 1, path: file('first'), width, height });
  const expected = Buffer.from(e.renderer.readPixels());
  const first = await decodeImage(await readFile(meta.path));
  assert.equal(Buffer.compare(expected, Buffer.from(first.data)), 0, 'async PNG pixels match the selected frame');
  box.material.color.setHex(0x12c739);
  const next = e.capturePng(file('second'));
  await draw();
  const second = Buffer.from(e.renderer.readPixels());
  box.material.color.setHex(0xffffff);
  await draw();
  assert.notEqual(Buffer.compare(expected, second), 0);
  assert.equal(Buffer.compare(second, Buffer.from((await decodeImage(await readFile((await next).path))).data)), 0, 'subsequent draws do not change an earlier photo');
  const bad = assert.rejects(e.capturePng(file('second') + '/blocked.png'), /EEXIST|ENOTDIR|invalid/i);
  await draw(); await bad;
  const stale = assert.rejects(photo('stale'), { code: 'native-readback-disposed' });
  e.scene = new T.Scene();
  await draw(); await stale;
  const blank = assert.rejects(photo('blank'), { code: 'picture-blank' });
  await draw(); await blank;
  const last = e.capturePng(file('last'), { allowBlank: true });
  await draw();
  await e.dispose();
  assert.equal((await last).path, file('last'));
  await assert.rejects(photo('closed'), { code: 'native-readback-disposed' });
} finally { await e.dispose(); }
const e2 = createEngine({ headless: true, width, height, warp: process.argv.includes('--warp'), quality: { preset: 'low', rt: false, upscaler: 'off', log: false } });
try {
  await e2.start();
  const cancel = assert.rejects(e2.capturePng(file('pending')), { code: 'native-readback-disposed' });
  await e2.dispose();
  await cancel;
} finally { await e2.dispose(); }
console.log('PASS ordinary draw, pixel equality, one photo, worker recovery, blank, scene switch and shutdown');
