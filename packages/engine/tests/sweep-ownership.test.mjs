import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Group, Mesh, Scene } from 'three/webgpu';
import { recordSweep } from '../render/recordSweep.js';

function fixture(n) {
  const scene = new Scene(), meshes = Array.from({ length: n }, () => new Mesh());
  scene.add(new Group(), ...meshes);
  const records = new Set(meshes.map(object => ({ scene, object, bundle: null })));
  const sweep = recordSweep({ _objects: { _renderObjects: records } });
  const dropped = new Set();
  for (const m of meshes) m.addEventListener('dispose', () => dropped.add(m));
  return { scene, meshes, records, sweep, dropped };
}

test('a rendered scene under a non-scene ancestor is still live', () => {
  const { scene, meshes, sweep, dropped } = fixture(2);
  new Group().add(scene);
  scene.remove(meshes[0]);
  sweep.sweepNow();
  sweep.sweepNow();
  assert.deepEqual([...dropped], [meshes[0]]);
});

test('queued releases respect a returning bundle and records removed between slices', () => {
  const { scene, meshes, sweep, records, dropped } = fixture(4);
  scene.remove(...meshes);
  const [stale, live] = records;
  live.bundle = new Group();
  sweep.sweepNow();
  sweep.step(5); // begin next sweep
  sweep.step(0); // collect candidates
  records.delete(stale);
  scene.add(live.bundle, meshes[2]);
  sweep.step(0);
  assert.deepEqual([...dropped], [meshes[3]]);
});
