import test from 'node:test';
import assert from 'node:assert/strict';
import { Scene, BoxGeometry, Group, Mesh, MeshBasicMaterial } from 'three/webgpu';
import { Batching } from '../core/stream/Batching.js';

test('the dev opt-in hint leaves shadow getters alone, separates shadow flags and forgets a removed root', () => {
  const b = new Batching({ scene: new Scene() }, { minCount: 2 });
  const g = new BoxGeometry(), m = new MeshBasicMaterial(), root = new Group();
  let reads = 0;
  for (const key of ['castShadow', 'receiveShadow']) {
    const item = new Mesh(g, m);
    Object.defineProperty(item, key, { get() { reads++; return false; } });
    root.add(item);
  }
  const caster = new Mesh(g, m);
  caster.castShadow = true;
  root.add(caster, new Mesh(g, m), new Mesh(g, m));
  b._plain(root, true);
  assert.equal(reads, 0);
  assert.match(b.stats.hint ?? '', /^2 copies/);
  assert.equal(b.plain.size, 2);
  b._uncount(root);
  assert.equal(b.plain.size, 0);
  assert.equal(b.stats.hint, undefined);
  b.dispose();
});

test('the opt-in sample is bounded even when every candidate is ineligible, clone repair still reaches the tail', () => {
  const b = new Batching({ scene: new Scene() }), root = new Group();
  const g = new BoxGeometry(), m = new MeshBasicMaterial();
  for (let i = 0; i < 2048; i++) root.add(new Mesh(g, m));
  const last = root.children.at(-1);
  last.layers.set(31);
  last.userData.batched = true;
  let checks = 0;
  b._eligible = () => { checks++; return false; };
  b._plain(root, true);
  assert.ok(checks > 0 && checks < root.children.length / 4, String(checks));
  assert.equal(last.layers.mask, 1);
  assert.equal(last.userData.batched, undefined);
  assert.equal(b.plain.size, 0);
  b.dispose();
});
