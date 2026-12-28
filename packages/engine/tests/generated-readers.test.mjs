import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import { reloadAssets } from '../core/assets/assetHot.js';
import { holdProtos, protoOf, cachedModel } from '../core/assets/namedModel.js';
import { buildModel, unbuildModel } from '../modules/content/models.js';
import { fixture, firstMesh, tick } from './generated-fixture.mjs';

test('a hot edit redirects pending prototype readers without waiting for an obsolete generator', async () => {
  const { a, e, holder, pack, handle } = fixture(false);
  let oldCalls = 0, newCalls = 0, finish, freed = 0;
  await reloadAssets(e, pack(() => {
    oldCalls++;
    return new Promise(resolve => { finish = resolve; });
  }));
  const waiting = protoOf(e, holder, 'block');
  await tick();
  let complete = false;
  const swap = reloadAssets(e, pack(() => { newCalls++; return new T.ConeGeometry(); })).then(() => { complete = true; });
  await tick();
  const obsolete = new T.BoxGeometry();
  obsolete.addEventListener('dispose', () => freed++);
  finish(obsolete);
  assert.equal(complete, true);
  const result = await waiting;
  await swap; await tick();
  assert.equal(result === await protoOf(e, holder, 'block'), true);
  assert.equal(result.obj.geometry.type, 'ConeGeometry');
  assert.deepEqual([oldCalls, newCalls, freed], [1, 1, 1]);
  handle.remove(); await tick(); a.dispose(); await tick();
  assert.equal(a._parts.activeOwnerCount(), 0);
});

test('a settled cache hit retired before its reader resumes follows the current key', async () => {
  const { a, e, pack, handle } = fixture(false);
  let first = 0, next = 0;
  await reloadAssets(e, pack(() => { first++; return new T.BoxGeometry(); }));
  await cachedModel(e, 'block');
  const waiting = cachedModel(e, 'block');
  await reloadAssets(e, pack(() => { next++; return new T.SphereGeometry(); }));
  assert.equal((await waiting).type, 'SphereGeometry');
  assert.deepEqual([first, next], [1, 1]);
  handle.remove(); await tick(); a.dispose();
  assert.equal(a._parts.activeOwnerCount(), 0);
});

test('direct and managed readers of one pending cache key keep their distinct contracts', async () => {
  const { a, e, pack, handle } = fixture(false);
  let finish, calls = 0;
  const build = () => { calls++; return calls === 1 ? new Promise(resolve => { finish = resolve; }) : new T.BoxGeometry(); };
  await reloadAssets(e, pack(build));
  const direct = a.cached('block', build), managed = cachedModel(e, 'block');
  await tick();
  await reloadAssets(e, pack(() => new T.SphereGeometry()));
  const original = new T.BoxGeometry();
  finish(original);
  assert.equal(await direct === original, true);
  assert.equal((await managed).type, 'SphereGeometry');
  assert.equal(calls, 1);
  handle.remove(); await tick(); a.dispose();
  assert.equal(a._parts.activeOwnerCount(), 0);
});

test('closing a holder during a replacement does not stall the swap or deliver a retired prototype', async () => {
  const { a, e, holder, pack, handle } = fixture(true);
  await protoOf(e, holder, 'block');
  let finish, complete = false;
  const swap = reloadAssets(e, pack(() => new Promise(resolve => { finish = resolve; }))).then(() => { complete = true; });
  await tick();
  handle.remove();
  finish(new T.ConeGeometry());
  await tick();
  assert.equal(complete, true);
  await swap;
  a.dispose();
  assert.equal(a._parts.activeOwnerCount(), 0);
});

test('closing then reopening the same holder invalidates its old wait and remove handle', async () => {
  const { a, e, holder, pack, handle } = fixture(true);
  let finish, stale = false;
  await reloadAssets(e, pack(() => new Promise(resolve => { finish = resolve; })));
  protoOf(e, holder, 'block').then(() => { stale = true; });
  await tick();
  handle.remove();
  const active = holdProtos(e, holder);
  const next = protoOf(e, holder, 'block');
  finish(new T.ConeGeometry());
  const proto = await next;
  let freed = 0;
  proto.obj.material.addEventListener('dispose', () => freed++);
  handle.remove();
  await tick();
  assert.deepEqual([stale, freed], [false, 0]);
  active.remove(); await tick();
  assert.equal(freed, 1);
  a.dispose();
});

for (const shared of [false, true]) test('aborting after a load restart respects the remaining readers: ' + shared, async () => {
  const { a, handle } = fixture(false);
  const builds = [];
  a.manifest({ name: 'restart', models: { restart: () => new Promise(resolve => builds.push(resolve)) } });
  const controller = new AbortController();
  const waiting = a.wholeModel('restart', controller.signal);
  const other = shared ? a.model('restart') : null;
  await tick();
  a.release('restart');
  builds[0](new T.BoxGeometry());
  await tick();
  assert.equal(builds.length, 2);
  const active = a.entries.get('restart').load;
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  builds[1](new T.ConeGeometry());
  await tick();
  assert.equal(active.stop.signal.aborted, !shared);
  if (other) {
    const root = await other;
    assert.equal(firstMesh(root).geometry.type, 'ConeGeometry');
    a.dropCopy(root);
  }
  handle.remove(); await tick(); a.dispose();
  assert.equal(a._parts.activeOwnerCount(), 0);
});

test('shutdown cancels a detached direct build and frees a late result once', async () => {
  const { a, e, pack, handle } = fixture(false);
  let finish, delivered = false, freed = 0;
  const build = () => new Promise(resolve => { finish = resolve; });
  await reloadAssets(e, pack(build));
  a.cached('block', build).then(() => { delivered = true; });
  await tick();
  const entry = [...a.entries].find(([key]) => key.startsWith('cached:block:'))[1];
  const signal = entry.load.stop.signal;
  await reloadAssets(e, pack(() => new T.SphereGeometry()));
  assert.equal(signal.aborted, false);
  handle.remove(); a.dispose();
  const late = new T.BoxGeometry();
  late.addEventListener('dispose', () => freed++);
  finish(late); await tick();
  assert.deepEqual([signal.aborted, delivered, freed], [true, false, 1]);
  assert.equal(a._parts.activeOwnerCount(), 0);
});

test('an escaped pending build is counted only when it has bytes and a rejected one leaves no owner', async () => {
  const { a, e, pack, handle } = fixture(false);
  let finish, fail;
  const build = id => new Promise((resolve, reject) => { if (id === 1) finish = resolve; else fail = reject; });
  await reloadAssets(e, pack(build));
  const waiting = a.cached('block', build, 1), failure = a.cached('block', build, 2);
  await tick();
  await reloadAssets(e, pack(() => new T.SphereGeometry()));
  const before = a._holders().cache.bytes;
  finish(new T.BoxGeometry());
  fail(new Error('deliberate rejection'));
  await assert.rejects(failure, /deliberate rejection/);
  await waiting;
  assert.deepEqual([a._holders().cache.bytes > before, a._retired.size], [true, 1]);
  handle.remove(); await tick(); a.dispose();
});

test('a previously settled prototype read cannot hand out a slot retired in the same turn', async () => {
  const { a, e, pack, handle, holder } = fixture(true);
  await protoOf(e, holder, 'block');
  const waiting = protoOf(e, holder, 'block');
  await reloadAssets(e, pack(() => new T.ConeGeometry()));
  assert.equal((await waiting).obj.geometry.type, 'ConeGeometry');
  handle.remove(); await tick(); a.dispose();
});

test('two overlapping generator edits cannot publish a stale in-flight model', async () => {
  const { a, e, pack, handle, holder, make } = fixture(true);
  const root = await make();
  e.scene.add(root);
  let finish;
  const first = reloadAssets(e, pack(() => new Promise(resolve => { finish = resolve; })));
  await tick();
  const waiting = protoOf(e, holder, 'block');
  const second = reloadAssets(e, pack(() => new T.ConeGeometry()));
  await tick();
  finish(new T.SphereGeometry());
  await Promise.all([first, second]);
  assert.equal(firstMesh(root).geometry.type, 'ConeGeometry');
  assert.equal((await waiting) === root.userData.proto, true);
  unbuildModel(e, root); handle.remove(); await tick(); a.dispose();
  assert.equal(a._parts.activeOwnerCount(), 0);
});

test('a failed direct request cannot pin a later managed retry of that key', async () => {
  const { a, e, pack, handle, make } = fixture(true);
  let attempts = 0, frees = 0;
  const build = () => {
    if (++attempts === 1) throw new Error('failed direct request');
    return new T.BoxGeometry();
  };
  await reloadAssets(e, pack(build));
  await assert.rejects(a.cached('block', build), /failed direct request/);
  const root = await make();
  firstMesh(root).geometry.addEventListener('dispose', () => frees++);
  e.scene.add(root);
  await reloadAssets(e, pack(() => new T.ConeGeometry()));
  await tick();
  assert.equal(frees, 1);
  unbuildModel(e, root); handle.remove(); await tick(); a.dispose();
  assert.equal(frees, 1);
});

for (const direct of [false, true]) test('a slow sibling cannot republish a superseded model: direct=' + direct, async () => {
  const { a, e, holder, handle } = fixture(true);
  const pack = (one, two) => ({ name: 'edits', models: { one, two } });
  const build = name => buildModel(e, holder, { ground: false, position: new T.Vector3() }, name, {});
  a.manifest(pack(() => new T.BoxGeometry(), () => new T.BoxGeometry()));
  const root = await build('one'), other = await build('two');
  const copy = direct ? await a.model('one') : null;
  e.scene.add(root, other);
  if (copy) e.scene.add(copy);
  let finish;
  const slow = () => new Promise(resolve => { finish = resolve; });
  const first = reloadAssets(e, pack(() => new T.SphereGeometry(), slow));
  await tick();
  assert.equal(typeof finish, 'function');
  await reloadAssets(e, pack(() => new T.ConeGeometry(), slow));
  const current = root.userData.proto;
  assert.equal(firstMesh(root).geometry.type, 'ConeGeometry');
  finish(new T.TorusGeometry());
  await first;
  assert.equal(firstMesh(other).geometry.type, 'TorusGeometry');
  assert.equal(firstMesh(root).geometry.type, 'ConeGeometry');
  assert.equal(root.userData.proto === current, true);
  if (copy) {
    assert.equal(firstMesh(copy).geometry.type, 'ConeGeometry');
    copy.removeFromParent(); a.dropCopy(copy);
  }
  unbuildModel(e, root); unbuildModel(e, other); handle.remove(); await tick(); a.dispose();
  assert.equal(a._parts.activeOwnerCount(), 0);
});

test('overlapping direct edits still migrate an active copy', async () => {
  const { a, e, pack, handle } = fixture(true);
  const root = await a.model('block');
  e.scene.add(root);
  let finish;
  const pending = reloadAssets(e, pack(() => new Promise(resolve => { finish = resolve; })));
  await tick();
  await reloadAssets(e, pack(() => new T.ConeGeometry()));
  finish(new T.SphereGeometry()); await pending; await tick();
  assert.equal(firstMesh(root).geometry.type, 'ConeGeometry');
  root.removeFromParent(); a.dropCopy(root); handle.remove(); await tick(); a.dispose();
  assert.equal(a._parts.activeOwnerCount(), 0);
});

for (const managed of [false, true]) test('a direct cache read survives release and retirement without an orphan restart: managed=' + managed, async () => {
  const { a, e, pack, handle } = fixture(false);
  const pending = Promise.withResolvers();
  let calls = 0, frees = 0;
  const build = () => {
    if (++calls === 1) return pending.promise;
    return new T.BoxGeometry();
  };
  await reloadAssets(e, pack(build));
  const direct = a.cached('block', build);
  await tick();
  a.release(a._cachedKey('block', build));
  const other = managed && cachedModel(e, 'block');
  await reloadAssets(e, pack(() => new T.SphereGeometry()));
  const original = new T.ConeGeometry();
  original.addEventListener('dispose', () => frees++);
  pending.resolve(original);
  const received = await direct;
  if (managed) assert.equal((await other).type, 'SphereGeometry');
  handle.remove(); await tick(); a.dispose();
  assert.deepEqual([calls, received === original, frees, a._parts.activeOwnerCount()], [1, true, 1, 0]);
});

for (const action of ['read', 'idle', 'pending', 'release']) test('fallback publication with pinned geometry: ' + action, async () => {
  const { a, e, handle } = fixture(true);
  e.host.fetch = () => new Promise(() => {});
  a._baked = Promise.resolve({});
  const failNext = () => {
    const limit = e.loading._limit.bind(e.loading);
    e.loading._limit = (work, last, fail) => {
      e.loading._limit = limit;
      if (action === 'pending' && finish) return tick().then(() => { throw fail(); });
      return Promise.reject(fail());
    };
  };
  const pack = models => ({ name: 'edits', models });
  a.manifest(pack({ source: () => new T.BoxGeometry(), backup: () => new T.SphereGeometry(), other: () => new T.BoxGeometry() }));
  const root = new T.Mesh(await a.geometry('source'), new T.MeshBasicMaterial());
  const other = await a.model('other');
  e.scene.add(root, other);
  let finish;
  const slow = () => new Promise(resolve => { finish = resolve; });
  failNext();
  const first = reloadAssets(e, pack({ source: { url: '/missing.glb', fallback: 'backup' }, other: slow }));
  await tick();
  assert.equal(typeof finish, 'function');
  if (action === 'release') a.release('backup');
  else {
    await reloadAssets(e, pack({ backup: () => new T.ConeGeometry() }));
    failNext();
  }
  const pending = action === 'pending' ? a.model('source') : null;
  const copy = action === 'read' ? await a.model('source') : null;
  finish(new T.TorusGeometry());
  await first;
  if (pending) a.dropCopy(await pending);
  assert.equal(root.geometry.type, action === 'release' ? 'BoxGeometry' : 'ConeGeometry');
  if (copy) assert.ok(root.geometry === firstMesh(copy).geometry);
  if (action === 'release') assert.ok(!a.entries.get('backup').load);
  else assert.equal(a.entries.get('backup').load.pinned, true);
  if (copy) a.dropCopy(copy);
  other.removeFromParent(); a.dropCopy(other);
  root.removeFromParent(); root.material.dispose(); handle.remove(); await tick(); a.dispose();
});

for (const base of [false, true]) test('file variants converge on one generated texture after reload: base=' + base, async () => {
  const { a, e, handle } = fixture(true);
  e.renderer = { initialized: false, getMaxAnisotropy: () => 1 };
  a.tex.loadAsync = async () => new T.Texture();
  const pack = texture => ({ name: 'tiles', textures: { stone: texture } });
  a.manifest(pack('/stone.png'));
  const old = await a.texture('stone', { color: false });
  const other = await a.texture('stone', base ? {} : { repeat: [2, 2] });
  assert.notEqual(old, other);
  assert.equal(old.userData.url, '/stone.png');
  const material = new T.MeshBasicMaterial({ map: old, alphaMap: other });
  const mesh = new T.Mesh(new T.BoxGeometry(), material);
  e.scene.add(mesh);
  let builds = 0, freed = 0;
  await reloadAssets(e, pack(() => {
    builds++;
    const t = new T.Texture();
    t.addEventListener('dispose', () => freed++);
    return t;
  }));
  const current = await a.texture('stone');
  assert.equal(builds, 1);
  assert.ok(material.map === current && material.alphaMap === current);
  assert.ok(await a.texture('stone', { color: false }) === current);
  mesh.removeFromParent(); mesh.geometry.dispose(); material.dispose();
  a.release('stone');
  assert.equal(freed, 1);
  handle.remove(); await tick(); a.dispose();
  assert.equal(freed, 1);
});

test('a waiting file variant restarts against the generated registration', async () => {
  const { a, e, handle } = fixture(true);
  e.renderer = { initialized: false };
  let finish, builds = 0, freed = 0;
  a.tex.loadAsync = () => new Promise(resolve => { finish = resolve; });
  const pack = texture => ({ name: 'tiles', textures: { stone: texture } });
  a.manifest(pack('/stone.png'));
  const waiting = a.texture('stone', { color: false });
  await tick();
  const change = reloadAssets(e, pack(() => { builds++; return new T.Texture(); }));
  const old = new T.Texture();
  old.addEventListener('dispose', () => freed++);
  finish(old);
  const [variant, base] = await Promise.all([waiting, a.texture('stone'), change]);
  assert.ok(variant === base);
  assert.equal(builds, 1);
  await tick();
  assert.equal(freed, 1);
  handle.remove(); a.dispose();
});

for (const type of ['texture', 'model']) test('editing only the fallback retargets the alias while preserving the provider: ' + type, async () => {
  const { a, e, handle } = fixture(true);
  e.renderer = { initialized: false };
  a.tex.loadAsync = async () => { throw new Error('missing'); };
  const model = type === 'model';
  const pack = (fallback, extra = {}) => ({ name: 'providers', [type + 's']: {
    alias: { url: model ? '/missing.glb' : '/missing.png', fallback }, ...extra,
  } });
  const failNext = () => {
    if (!model) return;
    e.host.fetch = () => new Promise(() => {});
    const limit = e.loading._limit.bind(e.loading);
    e.loading._limit = (work, last, fail) => {
      e.loading._limit = limit;
      return Promise.reject(fail());
    };
  };
  a.manifest(pack('left', {
    left: () => model ? new T.BoxGeometry() : new T.Texture(),
    right: () => model ? new T.ConeGeometry() : new T.Texture(),
  }));
  const provider = await a[type]('left'), right = await a[type]('right');
  failNext();
  const alias = await a[type]('alias');
  if (model) e.scene.add(provider, alias);
  const value = o => model ? firstMesh(o).geometry : o;
  assert.ok(value(provider) === value(alias));
  failNext();
  await reloadAssets(e, pack('right'));
  const fresh = await a[type]('alias');
  assert.ok(value(fresh) === value(right), 'new reads use the current fallback');
  assert.ok(value(provider) !== value(right));
  if (model) {
    assert.ok(value(alias) === value(right));
    for (const o of [provider, alias, fresh, right]) { o.removeFromParent(); a.dropCopy(o); }
  }
  handle.remove(); await tick(); a.dispose();
});

test('changing a failed texture to critical stops serving its previous fallback', async () => {
  const { a, e, handle } = fixture(true);
  a.tex.loadAsync = async () => { throw new Error('missing'); };
  const pack = critical => ({ name: 'critical', textures: { tile: { url: '/missing.png', critical } } });
  a.manifest(pack(false));
  await a.texture('tile');
  await reloadAssets(e, pack(true));
  await assert.rejects(a.texture('tile'), { code: 'asset-load' });
  handle.remove(); await tick(); a.dispose();
});

test('a hot edit making a variant the default does not retain a second owner', async () => {
  const { a, e, handle } = fixture(true);
  e.renderer = { initialized: false };
  let loads = 0;
  a.tex.loadAsync = async () => { loads++; return new T.Texture(); };
  const pack = color => ({ name: 'maps', textures: { file: { url: '/a.png', color } } });
  a.manifest(pack(true));
  const before = await a.texture('file', { color: false });
  const material = new T.MeshBasicMaterial({ map: before });
  const mesh = new T.Mesh(new T.PlaneGeometry(), material);
  e.scene.add(mesh);
  await reloadAssets(e, pack(false));
  const after = await a.texture('file');
  assert.ok(material.map === after);
  assert.equal(loads, 2);
  assert.ok(await a.texture('file', { color: true }) !== after);
  mesh.removeFromParent(); mesh.geometry.dispose(); material.dispose();
  handle.remove(); a.dispose();
});

test('marked preload follows the file and existing variants across policy edits', async () => {
  const { a, e, handle } = fixture(true);
  e.renderer = { initialized: false };
  let loads = 0;
  a.tex.loadAsync = async () => { loads++; return new T.Texture(); };
  const pack = preload => ({ name: 'maps', textures: { file: { url: '/a.png', preload } } });
  const marked = async () => (await a.preload(undefined, { onlyMarked: true })).loaded;
  a.manifest(pack(false));
  const variant = await a.texture('file', { color: false });
  const initial = await marked();
  await reloadAssets(e, pack(true));
  assert.equal(await marked(), initial + 2);
  await reloadAssets(e, pack(false));
  assert.equal(await marked(), initial);
  assert.ok(await a.texture('file', { color: false }) === variant);
  assert.equal(loads, 2);
  handle.remove(); a.dispose();
});

for (const type of ['texture', 'model']) test('changing an intermediate fallback updates its readers only: ' + type, async () => {
  const { a, e, handle } = fixture(true);
  e.renderer = { initialized: false };
  a.tex.loadAsync = async () => { throw new Error('missing'); };
  const model = type === 'model';
  const missing = fallback => ({ url: model ? '/missing.glb' : '/missing.png', fallback });
  const pack = (fallback, extra = {}) => ({ name: 'chain', [type + 's']: {
    middle: missing(fallback), ...extra,
  } });
  a.manifest(pack('left', {
    alias: missing('middle'), sibling: missing('left'),
    left: () => model ? new T.BoxGeometry() : new T.Texture(),
    right: () => model ? new T.ConeGeometry() : new T.Texture(),
  }));
  const left = await a[type]('left'), right = await a[type]('right');
  if (model) {
    e.host.fetch = () => new Promise(() => {});
    e.loading._limit = (work, last, fail) => Promise.reject(fail());
  }
  const alias = await a[type]('alias'), sibling = await a[type]('sibling');
  if (model) e.scene.add(alias, sibling);
  const value = o => model ? firstMesh(o).geometry : o;
  assert.ok(value(alias) === value(left));
  await reloadAssets(e, pack('right'));
  const fresh = await a[type]('alias');
  assert.ok(value(fresh) === value(right), 'alias resolves the new provider');
  assert.ok(value(sibling) === value(left));
  if (model) {
    assert.ok(value(alias) === value(right), 'existing copy migrates');
    for (const o of [left, right, alias, sibling, fresh]) { o.removeFromParent(); a.dropCopy(o); }
  }
  handle.remove(); await tick(); a.dispose();
});
