// Exercise Native service combinations before startup. No renderer or game files.
import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { createEngine, THREE } from 'threedog-native/core';
const { world, grids, colliders } = await import('threedog');
const { inventory } = await import('@threedog/kits/rpg');
const { createModularBuilding } = await import('@threedog/arch');
const { isolateTestSession, tempProject } = await import('./fixtures/tempProject.mjs');

isolateTestSession();
const root = tempProject('native-services-');
function setup(t, options) {
  const e = createEngine({ headless: true, width: 128, height: 128, saveDir: join(root, t.name), ...options });
  t.after(() => e.dispose());
  return e;
}

test('custom ground height is available without gameplay modules', t => {
  const e = setup(t, {});
  e.ground.set({ height: (x, z) => x - z });
  assert.equal(e.ground.height(4, 1), 3);
});

test('one game save part owns bound counts across a failed item use and a reload', async t => {
  const e = setup(t, { gameplay: true, state: true });
  const state = { bag: { herb: 3 }, rounds: 0 };
  e.saves.define('round', { state, atomic: true });
  e.use(inventory());
  const bag = e.inventory.of('player', { counts: () => state.bag });
  e.inventory.define('herb', { name: 'Herb', consume: true, use() {
    state.rounds++;
    return { ok: false, code: 'refused' };
  } });
  const initial = e.saves.collect();
  assert.deepEqual(initial.parts.inventory.items, []);
  assert.deepEqual(initial.parts.round.bag, { herb: 3 });
  const result = e.ops.run('inventory.use', { item: 'herb' });
  assert.equal(result.code, 'refused');
  assert.equal(state.rounds, 0);
  assert.equal(bag.count('herb'), 3);
  const chest = e.inventory.of('chest');
  assert.ok(e.ops.run('inventory.transfer', { from: 'player', to: 'chest', item: 'herb' }).ok);
  assert.equal(state.bag.herb, 2);
  assert.equal(chest.count('herb'), 1);
  assert.ok(await e.saves.apply(initial));
  assert.equal(chest.count('herb'), 0);
  assert.equal(state.bag.herb, 3);
  assert.equal(bag.count('herb'), 3);
});

test('streaming alone supports records and enforces record IDs', t => {
  const e = setup(t, { streaming: true });
  e.use(world());
  const item = { kind: 'box', id: 'box1', position: [1, 0, 1] };
  assert.equal(e.world.add(item).id, item.id);
  assert.throws(() => e.world.add(item), { code: 'world-id' });
  e.world.remove(item.id);
  assert.equal(e.world.add(item, { initial: true }).id, item.id);
});

for (const opts of [{ actions: true }, { actions: true, rays: true }, { gameplay: true, rays: false }, { gameplay: true }]) {
  test('grid services ' + Object.keys(opts).join('-') + '-' + String(opts.rays), t => {
    const e = setup(t, { streaming: true, ...opts });
    e.use(world(), grids());
    const g = e.grids.add('field', { cell: 1, size: [8, 8] });
    const soil = g.layer('soil', { tiles: false });
    e.ops.define('farm.till', { run: () => soil.set([1, 1], { tilled: true }) });
    assert.equal(e.ops.run('farm.till', {}).ok, true);
    e.grids.define('bench', { size: [2, 1] });
    const id = 'bench1';
    assert.equal(e.ops.run('grid.place', { grid: 'field', item: 'bench', id, cell: [1, 1] }).ok, true);
    assert.equal(e.ops.run('grid.move', { id, cell: [4, 4], rotation: 1 }).ok, true);
    assert.equal(g.at([4, 5]), id);
    assert.equal(e.ops.run('grid.remove', { id }).ok, true);
    assert.ok(!g.at([4, 5]));
  });
}

test('manual camera obstacles use their own vertical extent', t => {
  const e = setup(t, { gameplay: true });
  e.use(colliders());
  const c = e.colliders;
  for (const shape of ['box', 'circle']) for (const [height, y, expected] of [[0.5, 2, 10], [9, 6, 4], [3, 2, 4]]) {
    const h = c.add({ shape, position: [5, 0, 0], ...(shape === 'circle' ? { radius: 1, height } : { size: [2, height, 2] }) });
    const a = new THREE.Vector3(0, y, 0), b = new THREE.Vector3(10, y, 0);
    assert.equal(c.lineClear(a, b), expected === 10);
    assert.equal(c.cameraDistance(a, b, 10, 0), expected);
    h.remove();
  }
});

test('window count applies to the whole building', () => {
  for (const shape of ['rect', 'L']) for (const windowCount of [0, 1, 2]) {
    const house = createModularBuilding({ shape, width: 15, depth: 9, roof: 'none', floors: 1, windowCount });
    try {
      assert.equal(!!house.group.getObjectByName('glass')?.geometry.attributes.position.count, windowCount > 0);
    } finally { house.dispose(); }
  }
});

test('rigid xz mappings share cell walls, walkability and world-space ray hits', t => {
  const e = setup(t, { gameplay: true, streaming: true, state: true, rays: true });
  e.use(world(), colliders(), grids());
  for (const [name, yaw, depth, size = [30, 18]] of [
    ['axis', 0, 0.5], ['lodge', -0.126, 0.5], ['turn', Math.PI / 2, 1],
    ['row', 0.4, 1, [30, 1]], ['column', -0.4, 1, [1, 18]],
  ]) {
    const c = Math.cos(yaw), s = Math.sin(yaw), ox = -12, oz = -10;
    const mapping = {
      center: ([i, j]) => [ox + (i + 0.5) * 0.5 * c + (j + 0.5) * depth * s, oz - (i + 0.5) * 0.5 * s + (j + 0.5) * depth * c],
      toCell: (x, z) => [Math.floor(((x - ox) * c - (z - oz) * s) / 0.5), Math.floor(((x - ox) * s + (z - oz) * c) / depth)],
    };
    const g = e.grids.add(name, { size, origin: [ox, oz], cell: [0.5, depth], y: 0, mapping });
    const l = g.layer('wall', { solid: true, tiles: false }), cell = [Math.min(26, size[0] - 1), Math.min(13, size[1] - 1)];
    e.ops.define(name + '.paint', { run: () => l.set(cell, { occupied: true }) });
    assert.ok(e.ops.run(name + '.paint', {}).ok);
    const p = new THREE.Vector3().copy(g.toWorld(cell));
    const down = q => e.rays.cast(q.clone().setY(3), new THREE.Vector3(0, -1, 0), { targets: 'all', far: 5 });
    assert.equal(e.colliders.walkable(p, { radius: 0.08 }), false, name);
    assert.deepEqual(down(p)?.cell, cell);
    if (yaw) {
      const old = new THREE.Vector3(ox + (cell[0] + 0.5) * 0.5, 0, oz + (cell[1] + 0.5) * depth);
      assert.ok(e.colliders.walkable(old, { radius: 0.08 }));
      assert.ok(!down(old));
    }
    const axis = new THREE.Vector3(c, 0, -s);
    const from = p.clone().setY(0.25).addScaledVector(axis, -1);
    const hit = e.rays.cast(from, axis, { targets: 'all', far: 2 });
    assert.deepEqual(hit?.cell, cell);
    assert.ok(Math.abs(hit.distance - 0.75) < 1e-8 && hit.normal.dot(axis) < -0.999999);
    assert.ok(hit.point.distanceTo(from.addScaledVector(axis, 0.75)) < 1e-8);
    g.remove();
    assert.ok(e.colliders.walkable(p, { radius: 0.08 }) && !down(p));
  }
});
