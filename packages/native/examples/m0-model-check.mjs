// Same path, two providers. Only native copies own their static registrations.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createEngine, THREE as T } from 'threedog-native/core';

const saveDir = mkdtempSync(join(tmpdir(), 'native-model-')), path = join(saveDir, 'tile.obj');
const e = createEngine({ rays: true, headless: true, saveDir, width: 96, height: 64, assets: { bake: false },
  renderProfile: 'unlit-flat', quality: { rt: false, upscaler: 'off', log: false } });
const write = x => writeFileSync(path, `v ${x} 0 0\nv ${x+1} 0 0\nv ${x} 1 0\nf 1 2 3\n`);
const hit = x => e.rays.cast(new T.Vector3(x + 0.2, 0.2, 1), new T.Vector3(0, 0, -1), { targets: 'static' })?.object;
const load = () => e.assets.model(path, { raw: true, static: true, batch: false });
try {
  await e.start();
  write(0);
  e.assets.manifest({ models: { [path]: () => new T.Group() } });
  let count = 0, fail = false;
  e.assets.onModel(() => { if (fail) throw new Error('setup refused'); count++; });
  const named = await e.assets.model(path), a = await load(), b = await load();
  assert.equal(named.children.length, 0);
  assert.equal(count, 3);
  e.scene.add(a, b);
  assert.ok(hit(0));
  e.assets.release(path);
  assert.ok(hit(0));
  write(3);
  await e.assets.reload(path);
  const mesh = a.getObjectByProperty('isMesh', true);
  const result = { replaced: !hit(0) && !!hit(3), registered: e.rays.statics.has(mesh) };
  const borrowed = e.rays.addStatic(a);
  assert.equal(e.assets.release(a), true);
  e.assets.release(a);
  result.borrowed = e.rays.statics.has(mesh);
  borrowed.remove();
  assert.equal(e.rays.statics.has(mesh), false);
  assert.ok(hit(3));
  e.assets.release(b);
  result.left = e.rays.statics.size;
  console.log(result);
  assert.deepEqual(result, { replaced: true, registered: true, borrowed: true, left: 0 });
  fail = true;
  await assert.rejects(load(), /setup refused/);
  assert.equal(e.rays.statics.size, 0);
  assert.equal(e.assets.recordOf(path) == null, true);
} finally { await e.dispose(); }
