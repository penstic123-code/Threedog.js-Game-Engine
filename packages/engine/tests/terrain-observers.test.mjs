import test from 'node:test';
import assert from 'node:assert/strict';
import { ChunkManager } from '../modules/terrain/ChunkManager.js';
import { Vegetation } from '../modules/vegetation/Vegetation.js';

test('a failed terrain replay does not keep calling the broken view', () => {
  const c = { state: 'ready' };
  const terrain = Object.assign(Object.create(ChunkManager.prototype), { views: new Set(), chunks: new Map([[1, c]]) });
  const add = () => { throw Error('refused'); };
  assert.throws(() => terrain.watch({ add }), /refused/);
  let seen = 0;
  terrain.watch({ add() { seen++; } });
  terrain._emit('add', {});
  assert.equal(seen, 2);
});

for (const Type of [ChunkManager, Vegetation]) {
  test(Type.name + ' ignores a stale release after re-registering the same view', () => {
    const owner = Object.assign(Object.create(Type.prototype), {
      views: new Set(), chunks: new Map(), host: { chunks: new Map() }, species: new Map(),
    });
    const v = {};
    const first = owner.watch(v);
    first.remove();
    const current = owner.watch(v);
    first.remove();
    assert.ok(owner.views.has(v));
    current.remove();
    assert.equal(owner.views.size, 0);
  });
}

test('a stale planter release cannot tear down a replacement installation', () => {
  const terrain = Object.assign(Object.create(ChunkManager.prototype), { chunks: new Map(), vgen: 0 });
  const a = { list: () => [] }, b = { list: () => [] };
  const first = terrain.setPlanter(a);
  terrain.setPlanter(b);
  const latest = terrain.setPlanter(a);
  first.remove();
  assert.equal(terrain.plants, a);
  assert.equal(terrain.vgen, 0);
  latest.remove();
  assert.equal(terrain.vgen, 1);
});
