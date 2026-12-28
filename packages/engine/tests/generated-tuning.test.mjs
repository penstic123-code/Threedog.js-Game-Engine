import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import { cachedModel } from '../core/assets/namedModel.js';
import { reloadAssets } from '../core/assets/assetHot.js';
import { buildModel, unbuildModel } from '../modules/content/models.js';
import { fixture, firstMesh, tick } from './generated-fixture.mjs';

for (const direct of [true, false]) test('failed parameter edit retains working value and next edit recovers: ' + direct, async () => {
  const { a, e, handle, holder } = fixture(false);
  const params = { h: { type: 'number', default: 1 } };
  a.manifest({ name: 'tune', models: { tower: { cache: false, params, build: p => {
    if (p.h === 2) throw Error('invalid height');
    return new T.BoxGeometry(1, p.h, 1);
  } } } });
  const root = direct ? await a.model('tower') : await buildModel(e, holder, { ground: false, position: new T.Vector3() }, 'tower', {});
  e.scene.add(root);
  const height = () => firstMesh(root).geometry.parameters.height;
  assert.equal(height(), 1);
  await a.setParams('tower', { h: 2 }).catch(() => {});
  const state = [a.paramsOf('tower').values.h, height()];
  await a.setParams('tower', { h: 3 });
  assert.deepEqual([...state, a.paramsOf('tower').values.h, height()], [1, 1, 3, 3]);
  if (direct) { root.removeFromParent(); a.dropCopy(root); } else unbuildModel(e, root);
  handle.remove(); await tick(); a.dispose();
});

test('failed variant cancels the whole tuning change without a duplicate build', async () => {
  const { a, e, holder, handle } = fixture(false);
  const seen = [];
  const params = { h: { type: 'number', default: 1 }, w: { type: 'number', default: 1 } };
  a.manifest({ name: 'tune', models: { tower: { cache: false, params, build: p => {
    seen.push([p.w, p.h]);
    if (p.h === 2 && p.w === 10) throw Error('invalid pair');
    return new T.BoxGeometry(p.w, p.h, 1);
  } } } });
  const make = m => buildModel(e, holder, { ground: false, position: new T.Vector3() }, m, {});
  const one = await make('tower'), two = await make(['tower', { w: 10 }]);
  e.scene.add(one, two);
  const state = () => [a.paramsOf('tower').values.h, ...[one, two].map(o => firstMesh(o).geometry.parameters.height)];
  seen.length = 0;
  await a.setParams('tower', { h: 2 }).catch(() => {});
  const failed = state(), calls = seen.filter(([w]) => w === 10).length;
  seen.length = 0;
  await a.setParams('tower', { h: 3 });
  assert.deepEqual(failed, [1,1,1]);
  assert.equal(calls, 1);
  assert.deepEqual(state(), [3,3,3]);
  assert.equal(seen.length, 2);
  unbuildModel(e, one); unbuildModel(e, two); handle.remove(); await tick(); a.dispose();
  assert.equal(a._parts.activeOwnerCount(), 0);
});
test('pending tuning keeps published values and a later edit supersedes it', async () => {
  const { a, e, handle } = fixture(false);
  let finish, freed = 0;
  const params = { h: { type: 'number', default: 1 } };
  a.manifest({ name: 'tune', models: { tower: { cache: false, params, build: p => {
    const g = new T.BoxGeometry(1, p.h, 1);
    if (p.h !== 2) return g;
    g.addEventListener('dispose', () => freed++);
    return new Promise(resolve => { finish = () => resolve(g); });
  } } } });
  const root = await a.model('tower');
  e.scene.add(root);
  const pending = a.setParams('tower', { h: 2 });
  await tick();
  const before = a.paramsOf('tower').values.h;
  await a.setParams('tower', { h: 3 });
  finish(); await pending; await tick();
  assert.deepEqual([before, a.paramsOf('tower').values.h, firstMesh(root).geometry.parameters.height, freed], [1, 3, 3, 1]);
  root.removeFromParent(); a.dropCopy(root); handle.remove(); await tick(); a.dispose();
  assert.equal(a._parts.activeOwnerCount(), 0);
});

test('tuning splits a shared key without rebuilding the explicit target', async () => {
  const { a, e, holder, handle } = fixture(false);
  const params = { h: { type: 'number', default: 1 } }, calls = [];
  a.manifest({ name: 'tune', models: { tower: { cache: false, params, build: p => {
    calls.push(p.h);
    return new T.BoxGeometry(1, p.h, 1);
  } } } });
  const make = m => buildModel(e, holder, { ground: false, position: new T.Vector3() }, m, {});
  const one = await make('tower'), fixed = await make(['tower', { h: 1 }]);
  e.scene.add(one, fixed);
  const shared = firstMesh(one).geometry;
  assert.equal(shared === firstMesh(fixed).geometry, true);
  let ambiguous;
  a._swapHooks = new Set([({ geometry }) => { ambiguous = geometry.has(shared); }]);
  await a.setParams('tower', { h: 2 });
  assert.deepEqual(calls, [1, 2]);
  assert.equal(ambiguous, false);
  assert.equal(firstMesh(fixed).geometry === shared, true);
  assert.equal(firstMesh(one).geometry.parameters.height, 2);
  unbuildModel(e, one); unbuildModel(e, fixed); handle.remove(); await tick(); a.dispose();
  assert.equal(a._parts.activeOwnerCount(), 0);
});

test('overlapping parameter deltas preserve independent fields', async () => {
  const { a, e, handle } = fixture(false);
  let finish;
  const params = { h: { type: 'number', default: 1 }, w: { type: 'number', default: 1 } };
  a.manifest({ name: 'tune', models: { tower: { cache: false, params, build: p => {
    const g = new T.BoxGeometry(p.w, p.h, 1);
    return p.h === 2 && p.w === 1 ? new Promise(resolve => { finish = () => resolve(g); }) : g;
  } } } });
  const root = await a.model('tower');
  e.scene.add(root);
  const pending = a.setParams('tower', { h: 2 });
  await tick();
  await a.setParams('tower', { w: 3 });
  finish(); await pending; await tick();
  assert.deepEqual(a.paramsOf('tower').tuned, { h: 2, w: 3 });
  const p = firstMesh(root).geometry.parameters;
  assert.deepEqual([p.width, p.height], [3, 2]);
  root.removeFromParent(); a.dropCopy(root); handle.remove(); await tick(); a.dispose();
  assert.equal(a._parts.activeOwnerCount(), 0);
});

test('a new managed reader during tuning adds only its own candidate', async () => {
  const { a, e, handle, holder } = fixture(false);
  let finish, builds = 0;
  const params = { h: { type: 'number', default: 1 }, w: { type: 'number', default: 1 } };
  a.manifest({ name: 'tune', models: { tower: { cache: false, params, build: p => {
    const g = new T.BoxGeometry(p.w, p.h, 1);
    if (p.h === 2 && p.w === 1 && ++builds === 1) return new Promise(resolve => { finish = () => resolve(g); });
    return g;
  } } } });
  const make = m => buildModel(e, holder, { ground: false, position: new T.Vector3() }, m, {});
  const one = await make('tower');
  e.scene.add(one);
  const pending = a.setParams('tower', { h: 2 });
  await tick();
  const two = await make(['tower', { w: 10 }]);
  e.scene.add(two);
  finish(); await pending;
  assert.deepEqual([builds, firstMesh(one).geometry.parameters.height, firstMesh(two).geometry.parameters.height], [1, 2, 2]);
  unbuildModel(e, one); unbuildModel(e, two); handle.remove(); await tick(); a.dispose();
  assert.equal(a._parts.activeOwnerCount(), 0);
});

for (const fail of [true,false]) test('staged candidates clean up after ' + (fail ? 'failure' : 'dispose'), async () => {
  const { a, e, handle, holder } = fixture(false);
  let finish, freed = 0;
  const params = { h: { type: 'number', default: 1 }, w: { type: 'number', default: 1 } };
  a.manifest({ name: 'tune', models: { tower: { cache: false, params, build: p => {
    const g = new T.BoxGeometry(p.w, p.h, 1);
    if (p.h === 1) return g;
    g.addEventListener('dispose', () => freed++);
    if (p.w === 10) return new Promise((resolve, reject) => { finish = () => fail ? reject(Error('invalid')) : resolve(g); });
    return g;
  } } } });
  const make = m => buildModel(e, holder, { ground: false, position: new T.Vector3() }, m, {});
  const one = await make('tower'), two = await make(['tower', { w: 10 }]);
  const pending = a.setParams('tower', { h: 2 });
  await tick();
  if (fail) { finish(); await assert.rejects(pending); }
  unbuildModel(e, one); unbuildModel(e, two); handle.remove(); await tick(); a.dispose();
  if (!fail) finish();
  await tick(); await tick();
  assert.equal(freed, fail ? 1 : 2);
  assert.equal(a._parts.activeOwnerCount(), 0);
});

for (const hot of [true, false]) test('a new source cancels pending tuning: hot=' + hot, async () => {
  const { a, e, handle } = fixture(false);
  let finish, freed = 0;
  const params = { h: { type: 'number', default: 1 } };
  const pack = build => ({ name: 'tune', models: { tower: { cache: false, params, build } } });
  a.manifest(pack(p => {
    const g = new T.BoxGeometry(1, p.h, 1);
    if (p.h !== 2) return g;
    g.addEventListener('dispose', () => freed++);
    return new Promise(resolve => { finish = () => resolve(g); });
  }));
  const root = await a.model('tower');
  e.scene.add(root);
  let done = false;
  const pending = a.setParams('tower', { h: 2 }).then(() => { done = true; });
  await tick();
  const next = pack(() => new T.ConeGeometry());
  if (hot) await reloadAssets(e, next); else a.manifest(next);
  await tick();
  const state = [done, a._staged.size, firstMesh(root).geometry.type];
  finish(); await pending; await tick();
  assert.deepEqual(state, [true, 0, hot ? 'ConeGeometry' : 'BoxGeometry']);
  assert.equal(freed, 1);
  root.removeFromParent(); a.dropCopy(root); handle.remove(); await tick(); a.dispose();
  assert.equal(a._parts.activeOwnerCount(), 0);
});

test('a staged edit never republishes a retired direct cache entry', async () => {
  const { a, e, handle } = fixture(false);
  let pause = false, finishLoad, finishTune;
  const build = p => {
    const g = new T.BoxGeometry(1, p.h, 1);
    if (pause && p.h === 3 && !finishLoad) return new Promise(resolve => { finishLoad = () => resolve(g); });
    if (pause && p.h === 2 && !finishTune) return new Promise(resolve => { finishTune = () => resolve(g); });
    return g;
  };
  const pack = h => ({ name: 'tune', models: { tower: { cache: false, build, params: { h: { type: 'number', default: h } } } } });
  a.manifest(pack(1));
  const root = await a.model('tower'); e.scene.add(root);
  await cachedModel(e, 'tower');
  await a.cached('tower', build, { h: 2 });
  const key = a._cachedKey('tower', build, { h: 2 }), old = a.entries.get(key);
  pause = true;
  const reload = reloadAssets(e, pack(3)); await tick();
  const tune = a.setParams('tower', { h: 2 }); await tick();
  finishLoad(); await reload;
  assert.equal(a._retired.has(old.load), true);
  finishTune(); await tune;
  assert.equal(a.entries.get(key) === old, false);
  assert.equal(firstMesh(root).geometry.parameters.height, 2);
  root.removeFromParent(); a.dropCopy(root); handle.remove(); await tick(); a.dispose();
  assert.equal(a._parts.activeOwnerCount(), 0);
});

for (const direct of [true, false]) test('trim during parameter publication cannot evict a destination: direct=' + direct, async () => {
  const { a, e, handle, holder } = fixture(false);
  const params = { h: { type: 'number', default: 1 } };
  a.manifest({ name: 'tune', models: { tower: { cache: false, params, build: p => new T.BoxGeometry(1, p.h, 1) } } });
  const root = direct ? await a.model('tower') : await buildModel(e, holder, { ground: false, position: new T.Vector3() }, 'tower', {});
  e.scene.add(root);
  const p = a.setParams('tower', { h: 2 });
  for (let i = 0; i < 100 && a.paramsOf('tower').values.h !== 2; i++) await Promise.resolve();
  assert.equal(a.paramsOf('tower').values.h, 2);
  const freed = a.trim();
  await p;
  assert.equal(firstMesh(root).geometry.parameters.height, 2);
  assert.deepEqual(freed, []);
  if (direct) { root.removeFromParent(); a.dropCopy(root); } else unbuildModel(e, root);
  handle.remove(); await tick(); a.dispose();
  assert.equal(a._parts.activeOwnerCount(), 0);
});

test('tuning recovers a direct copy after a failed source edit', async () => {
  const { a, e, handle } = fixture(false);
  const params = { h: { type: 'number', default: 1 } };
  const pack = build => ({ name: 'tune', models: { tower: { cache: false, params, build } } });
  a.manifest(pack(p => new T.BoxGeometry(1, p.h, 1)));
  const root = await a.model('tower');
  e.scene.add(root);
  await reloadAssets(e, pack(p => {
    if (p.h === 1) throw Error('old height unsupported');
    return new T.BoxGeometry(1, p.h, 1);
  }));
  await a.setParams('tower', { h: 3 });
  assert.equal(firstMesh(root).geometry.parameters.height, 3);
  root.removeFromParent(); a.dropCopy(root); handle.remove(); await tick(); a.dispose();
  assert.equal(a._parts.activeOwnerCount(), 0);
});

test('only a successful tuning commit rebalances the cache budget', async () => {
  const { a, e, handle } = fixture(false);
  const params = { h: { type: 'number', default: 1 } };
  a.manifest({ name: 'tune', models: { tower: { cache: false, params, build: p => {
    if (p.h === 2) throw Error('invalid height');
    return new T.BoxGeometry(1, p.h, 1);
  } } } });
  const root = await a.model('tower'), idle = await a.model('block');
  e.scene.add(root);
  a.dropCopy(idle);
  const cached = a.entries.get('block');
  e.host.memoryGB = () => 0;
  await assert.rejects(a.setParams('tower', { h: 2 }));
  assert.ok(cached.load);
  await a.setParams('tower', { h: 3 });
  assert.equal(!!cached.load, false);
  assert.equal(firstMesh(root).geometry.parameters.height, 3);
  root.removeFromParent(); a.dropCopy(root); handle.remove(); await tick(); a.dispose();
  assert.equal(a._parts.activeOwnerCount(), 0);
});
