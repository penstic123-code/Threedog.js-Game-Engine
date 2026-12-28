import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three';
import { Assets } from '../core/assets/Assets.js';
import { hold, loadTexture, loadGltf } from '../core/assets/assetLoad.js';
import { wrapLod, farParts } from '../core/assets/assetLod.js';

function fixture(start = async () => {}) {
  const events = [];
  const assets = new Assets({
    renderer: { isWebGPURenderer: true, hasFeature: () => false },
    _startRenderer: start,
    threads: {
      decoder(kind) { events.push('take ' + kind); return 1; },
      release(kind) { events.push('give ' + kind); },
    },
  });
  assets.engine.assets = assets;
  return { assets, events };
}

test('decoders keep the minimum worker limit without the optional thread service', async () => {
  const { assets, events } = fixture();
  delete assets.engine.threads;
  const a = await hold(assets, 'ktx2'), b = await hold(assets, 'draco');
  assert.equal(a.loader.workerPool.pool, 1);
  assert.equal(b.loader.workerLimit, 1);
  assets.dispose();
  a.release(); b.release();
  assert.equal(assets.ktx2, null);
  assert.equal(assets.draco, null);
  assert.deepEqual(events, []);
});

test('dispose while two KTX2 requests share renderer startup', async () => {
  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  const { assets, events } = fixture(() => { started.resolve(); return gate.promise; });
  const pending = Promise.allSettled([hold(assets, 'ktx2'), hold(assets, 'ktx2')]);
  await started.promise;
  assets.dispose();
  gate.resolve();
  const results = await pending;
  for (const r of results) r.value?.release();
  assert.deepEqual(events, []);
  assert.equal(assets.ktx2, null);
  assert.ok(!assets._dec.ktx2?.timer);
  assert.ok(results.every(r => r.status === 'rejected'));
});

test('failed renderer startup can retry with a fresh decoder', async () => {
  let calls = 0;
  const { assets, events } = fixture(async () => { if (!calls++) throw Error('adapter'); });
  await assert.rejects(hold(assets, 'ktx2'), /adapter/);
  const d = await hold(assets, 'ktx2');
  d.release();
  assets.dispose();
  assert.deepEqual(events, ['take ktx2', 'give ktx2']);
});

test('late release cannot rearm idle timers or release the same budget twice', async () => {
  const { assets, events } = fixture();
  const a = await hold(assets, 'draco'), b = await hold(assets, 'draco');
  assert.equal(a.loader, b.loader);
  a.release();
  a.release();
  assert.ok(!assets._dec.draco.timer);
  assets.dispose();
  b.release();
  assert.equal(assets.draco, null);
  assert.ok(!assets._dec.draco?.timer);
  assert.deepEqual(events, ['take draco', 'give draco']);
  await assert.rejects(hold(assets, 'draco'));
});

async function leasedLod(fallback = false, distances = [10]) {
  const { assets } = fixture(), freed = [];
  for (const name of ['tower', 'low']) {
    const e = { name, type: 'model', opts: { lods: distances.map(() => 'low'), animation: { name } } };
    const scene = new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial());
    scene.geometry.addEventListener('dispose', () => freed.push(name));
    assets.shared.add(scene.geometry); assets.shared.add(scene.material);
    e.load = { owner: e, type: 'model', users: 0, settled: true, value: { scene, animations: [] } };
    assets.entries.set(name, e);
  }
  if (fallback) {
    const low = assets.entries.get('low');
    const provider = { name: 'provider', load: low.load };
    low.load.owner = provider;
    assets.entries.set('provider', provider);
  }
  assets._bare = async name => assets._copy(assets.entries.get(name));
  const lod = await wrapLod(assets, 'tower', await assets._bare('tower'), { distances });
  return { assets, lod, freed };
}

for (const first of ['original', 'clone']) test('LOD clone retains every level until last release, first=' + first, async () => {
  const { assets, lod, freed } = await leasedLod();
  const clone = lod.clone();
  assets.release('tower'); assets.release('low');
  const [a, b] = first === 'original' ? [lod, clone] : [clone, lod];
  assets.dropCopy(a);
  assert.deepEqual(freed, []);
  assert.equal(assets.mapping(b).name, 'tower');
  const nested = b.clone();
  assets.dropCopy(b);
  assert.deepEqual(freed, []);
  assets.dropCopy(nested); assets.dropCopy(nested);
  assert.deepEqual(freed.sort(), ['low', 'tower']);
});

test('LOD clone follows retired loads even after the name points to another build', async () => {
  const { assets, lod, freed } = await leasedLod();
  const { retireEntry } = await import('../core/assets/assetEntry.js');
  const e = assets.entries.get('tower'), old = e.load;
  retireEntry(assets, e);
  e.load = { ...old, holders: new Map(), users: 0 };
  const clone = lod.clone();
  assert.equal(old.users, 2);
  assert.equal(e.load.users, 0);
  assets.dropCopy(lod);
  assert.deepEqual(freed, []);
  assets.dropCopy(clone);
  assert.deepEqual(freed, ['tower']);
});

test('a managed LOD clone has independent bones, boot scope and detached low level', async () => {
  const { assets, lod, freed } = await leasedLod();
  const full = lod.levels[0].object, skin = new T.SkinnedMesh(full.geometry, full.material);
  const bone = new T.Bone(); skin.add(bone); skin.bind(new T.Skeleton([bone])); full.add(skin);
  assets.engine.session = { _phase: () => 'boot' };
  const clone = lod.clone(), other = clone.levels[0].object.children[0];
  assert.notEqual(other.skeleton, skin.skeleton);
  assert.equal(other.skeleton.bones[0], other.children[0]);
  clone.removeLevel(10);
  assets.release('tower'); assets.release('low');
  assets.dropCopy(lod); assets.dropCopy(clone, { scoped: true });
  assert.deepEqual(freed, []);
  assets.dropCopy(clone);
  assert.deepEqual(freed.sort(), ['low', 'tower']);
});

test('a later level failing to clone rolls back only the new leases', async () => {
  const { assets, lod, freed } = await leasedLod();
  const low = lod.levels[1].object;
  low.clone = () => { throw new Error('level failure'); };
  assert.throws(() => lod.clone(), /level failure/);
  assets.release('tower'); assets.release('low');
  assert.deepEqual(freed, []);
  assets.dropCopy(lod);
  assert.deepEqual(freed.sort(), ['low', 'tower']);
});

test('a clone of a fallback level holds the provider until its adopted level leaves', async () => {
  const { assets, lod, freed } = await leasedLod(true);
  const provider = assets.entries.get('provider');
  const clone = lod.clone(), adopted = clone.levels[1].object;
  clone.removeLevel(10); new T.Group().add(adopted);
  assets.release('provider');
  assets.dropCopy(lod); assets.dropCopy(clone);
  assert.deepEqual(freed, []);
  assert.equal(provider.users, 1);
  assets.dropCopy(adopted);
  assert.equal(provider.users, 0);
  assert.deepEqual(freed, ['low']);
});

async function makeLod(boot) {
  const { assets } = fixture(), returned = [];
  const animation = { states: {} };
  function copy(name) {
    const root = new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial());
    root.add(new T.Group());
    const e = { name, opts: { animation, lods: ['low'] } };
    const load = { owner: e, value: { scene: root, animations: [] } };
    assets.entries.set(name, e);
    assets._instances.set(root, { e, load, boot, lease: { remove: () => returned.push(name) } });
    return root;
  }
  assets._bare = async name => copy(name);
  const lod = await wrapLod(assets, 'full', copy('full'), { distances: [10] });
  return { assets, returned, lod, animation };
}

for (const boot of [true, false]) test('LOD scoped release, boot=' + boot, async () => {
  const { assets, returned, lod } = await makeLod(boot);
  assets.dropCopy(lod, { scoped: true });
  assert.deepEqual(returned, boot ? [] : ['full', 'low']);
  assets.dropCopy(lod);
  assert.deepEqual(returned, ['full', 'low']);
});

test('LOD report and animation mapping resolve the full model', async () => {
  const { assets, lod, animation } = await makeLod(false);
  assert.equal(assets.mapping(lod), animation);
  assert.equal(assets.report(lod).name, 'full');
  assert.equal(assets.report(lod).counts.nodes, 1);
});


test('omitted levels release clone-owned resources as well as leases', async () => {
  const { assets } = fixture(), full = new T.Mesh(), low = new T.SkinnedMesh();
  assets.entries.set('hero', { opts: { lods: ['extra'] } });
  assets.shared.add(low.geometry);
  let freed = 0;
  low.skeleton = { dispose() { freed++; } };
  assets._bare = async () => low;
  const lod = await wrapLod(assets, 'hero', full, { distances: [] });
  assert.equal(lod.levels.length, 1);
  assert.equal(freed, 1);
});

test('failed level assembly returns attached and unattached copies exactly once', async () => {
  const { assets } = fixture(), returned = [];
  assets.entries.set('hero', { opts: { lods: ['ok', 'bad', 'later'] } });
  function copy(name) {
    const root = new T.Mesh();
    assets._instances.set(root, { lease: { remove: () => returned.push(name) } });
    if (name === 'bad') Object.freeze(root.userData);
    return root;
  }
  assets._bare = async name => copy(name);
  await assert.rejects(wrapLod(assets, 'hero', copy('full')), TypeError);
  assert.deepEqual(returned.sort(), ['bad', 'full', 'later', 'ok']);
});

test('in-flight decode drains before disposal and never uploads to a closed renderer', async () => {
  const { assets, events } = fixture();
  const worker = await hold(assets, 'ktx2'), gate = Promise.withResolvers(), started = Promise.withResolvers();
  worker.loader.loadAsync = () => { started.resolve(); return gate.promise; };
  const t = new T.Texture(), task = { signal: new AbortController().signal, phase() {} };
  const pending = loadTexture(assets, { url: 'a.ktx2', opts: {} }, task);
  await started.promise;
  worker.release();
  assets.dispose();
  assert.deepEqual(events, ['take ktx2']);
  gate.resolve(t);
  assert.equal(await pending, t);
  assert.deepEqual(events, ['take ktx2', 'give ktx2']);
  assert.equal(assets.ktx2, null);
});

test('removed LOD levels release with their wrapper unless adopted by another parent', async () => {
  for (const adopt of [false, true]) {
    const { assets, returned, lod } = await makeLod(false);
    const low = lod.levels[1].object;
    lod.removeLevel(10);
    if (adopt) new T.Group().add(low);
    assets.dropCopy(lod);
    assert.equal(low.raycast, T.Mesh.prototype.raycast);
    assert.equal(low.userData.lodLevel, undefined);
    assert.deepEqual(returned.sort(), adopt ? ['full'] : ['full', 'low']);
    if (adopt) assets.dropCopy(low);
    assert.equal(returned.length, 2);
  }
});

test('placeholder keeps the fallback and does not request missing low levels', async () => {
  const { assets } = fixture();
  const e = { fellBack: Error('missing'), opts: { lods: ['missing-low'] } };
  assets.entries.set('missing', e);
  assets._bare = async () => assert.fail('requested low level for placeholder');
  const lod = await wrapLod(assets, 'missing', new T.Mesh());
  assert.equal(lod.levels.length, 1);
  assert.equal(e.lodCopies, 1);
});

test('a synchronous parser failure restores the shared loading manager', async () => {
  const { assets } = fixture();
  assets.engine.host = { fetch: async () => new Response('{}') };
  const manager = assets.gltf.manager;
  assets.gltf.parseAsync = () => { throw Error('parse failed'); };
  await assert.rejects(loadGltf(assets, 'broken.gltf', { phase() {}, signal: new AbortController().signal, source: {}, missing: [] }), /parse failed/);
  assert.equal(assets.gltf.manager, manager);
});

test('far fallback drops rejected levels immediately and releases the full copy once', async () => {
  const { assets } = fixture(), freed = [];
  assets.entries.set('tower', { opts: { lods: ['stale'] } });
  assets._bare = async name => {
    const m = new T.Mesh(new T.BoxGeometry());
    m.name = name;
    if (name === 'stale') m.add(new T.Mesh());
    return m;
  };
  assets.dropCopy = root => freed.push(root.name);
  const far = await farParts(assets, 'tower', 100000);
  assert.equal(far.level, 0);
  assert.deepEqual(freed, ['stale']);
  far.release();
  far.release();
  assert.deepEqual(freed, ['stale', 'tower']);
});

function cacheFixture() {
  const { assets } = fixture();
  assets.engine.host = { memoryGB: () => 4 };
  assets.engine.gfx = { quality: { shareOf: () => 1 } };
  const entry = { type: 'model', name: 'tower', opts: {}, users: 0 };
  assets.entries.set(entry.name, entry);
  function build() {
    const scene = new T.Mesh(new T.BoxGeometry());
    const value = { scene };
    entry.value = value;
    entry.load = { owner: entry, type: 'model', settled: true, users: 0, value };
    return scene.geometry;
  }
  build();
  return { assets, entry, build };
}

test('a later raw geometry pin supersedes a pending release', async () => {
  const { assets, entry } = cacheFixture();
  const lease = assets._lease(entry);
  let frees = 0;
  entry.value.scene.geometry.addEventListener('dispose', () => frees++);
  assets.release('tower');
  assets._with = async (e, use) => use(e.value, e.load);
  await assets.geometry('tower');
  lease.remove();
  assert.equal(frees, 0);
  assert.ok(!entry.releasePending);
  assets.dispose();
  assert.equal(frees, 1);
});

test('borrowing a retired prototype cannot cancel release of the replacement build', () => {
  const { assets, entry, build } = cacheFixture();
  const old = entry.load, first = assets._lease(entry);
  assets._retire(entry);
  const next = build(), second = assets._lease(entry);
  let disposed = 0;
  next.addEventListener('dispose', () => disposed++);
  assets.release('tower');
  const late = assets._lease(entry, 'tower', old, 'late prototype copy');
  second.remove();
  assert.equal(disposed, 1);
  first.remove(); late.remove();
  assert.equal(assets._holders().cache.bytes, 0);
});

test('an adopted low level keeps its borrowed full material after the wrapper leaves', async () => {
  const { assets, lod } = await leasedLod();
  const low = lod.levels[1].object;
  const material = low.material;
  let disposed = 0;
  material.addEventListener('dispose', () => disposed++);
  lod.removeLevel(10); new T.Group().add(low);
  assets.release('tower');
  assets.dropCopy(lod);
  assert.equal(low.material, material);
  assert.equal(low.raycast, T.Mesh.prototype.raycast);
  assert.equal(low.userData.lodLevel, undefined);
  assert.equal(disposed, 0);
  assets.dropCopy(low);
  assert.equal(disposed, 1);
});

test('an older lease only protects the retired load, whose bytes stay accounted for', () => {
  const { assets, entry, build } = cacheFixture();
  const lease = assets._lease(entry);
  const bytes = assets._holders().cache.bytes;
  assert.ok(bytes > 0);
  assets._retire(entry);
  assert.equal(assets._holders().cache.bytes, bytes);
  build();
  assert.equal(assets._holders().cache.bytes, 2 * bytes);
  assert.deepEqual(assets.trim(), ['tower']);
  assert.equal(assets._holders().cache.bytes, bytes);
  lease.remove();
  assert.equal(assets._holders().cache.bytes, 0);
});

test('static registration failure rolls back setup and both LOD leases', async () => {
  const { assets, lod, returned } = await makeLod(false);
  let stopped = 0;
  assets._setup = root => { assets._animators.set(root, { dispose() { stopped++; } }); };
  assert.throws(() => assets.handOut(lod, 'full', { static: true }), /rays: true/);
  assert.deepEqual(returned, ['full', 'low']);
  assert.equal(stopped, 1);
});

test('one decoder throwing during teardown cannot strand its sibling or the store', async () => {
  const { assets, events } = fixture();
  const draco = await hold(assets, 'draco'), basis = await hold(assets, 'ktx2');
  draco.release();
  basis.release();
  const dispose = draco.loader.dispose.bind(draco.loader);
  draco.loader.dispose = () => { dispose(); throw Error('dispose failed'); };
  assets.store.dispose = () => events.push('store');
  assert.throws(() => assets.dispose(), /dispose failed/);
  assert.deepEqual(events, ['take draco', 'take ktx2', 'give draco', 'give ktx2', 'store']);
});

test('removing a boot LOD full level does not transfer other levels to the session', async () => {
  const { assets, lod, returned } = await makeLod(true);
  const full = lod.levels[0].object;
  lod.removeLevel(0);
  assets.dropCopy(full);
  assets.dropCopy(lod, { scoped: true });
  assert.deepEqual(returned, ['full']);
  assets.dropCopy(lod);
  assert.deepEqual(returned, ['full', 'low']);
});

test('disposing during the LOD index lookup suppresses delivery and returns the original lease', async () => {
  const { assets } = fixture(), gate = Promise.withResolvers(), root = new T.Mesh();
  const entry = { opts: { build: () => root } };
  let released = 0, delivered = false;
  assets.entries.set('queued', entry);
  assets._instances.set(root, { lease: { remove() { released++; } } });
  assets._baked = gate.promise;
  const loading = wrapLod(assets, 'queued', root);
  loading.then(() => { delivered = true; }, () => { delivered = true; });
  assets.dispose();
  gate.resolve({});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([released, delivered], [1, false]);
});

for (const moved of [false, true]) test('returning the full copy first protects borrowed paint: moved=' + moved, async () => {
  const { assets, lod } = await leasedLod();
  const full = lod.levels[0].object, low = lod.levels[1].object;
  let disposed = 0;
  low.material.addEventListener('dispose', () => disposed++);
  new T.Group().add(full);
  if (moved) new T.Group().add(low);
  assets.dropCopy(full);
  assets.release('tower');
  assert.equal(disposed, 0);
  assert.equal(low.raycast, T.Mesh.prototype.raycast);
  assets.dropCopy(lod);
  if (moved) {
    assert.equal(disposed, 0);
    assets.dropCopy(low);
  }
  assert.equal(disposed, 1);
});

for (const viaTable of [true, false]) test('removing the active far level restores the full model: table=' + viaTable, async () => {
  const { assets, lod } = await leasedLod();
  const camera = assets.engine.camera = new T.PerspectiveCamera();
  camera.position.z = 100;
  camera.updateMatrixWorld();
  const full = lod.levels[0].object, low = lod.levels[1].object;
  const mask = full.layers.mask;
  lod.update(camera);
  assert.equal(lod.getCurrentLevel(), 1);
  if (viaTable) assert.equal(lod.removeLevel(10), true);
  else new T.Group().add(low);
  lod.update(camera);
  assert.equal(lod.levels.length, 1);
  assert.equal(lod.getCurrentLevel(), 0);
  assert.equal(full.layers.mask, mask);
  assert.equal(full.visible, true);
  const copy = lod.clone();
  assert.equal(copy.levels.length, 1);
  assets.dropCopy(copy); assets.dropCopy(lod);
  if (!viaTable) assets.dropCopy(low);
});

test('a clone after moving out the full level leases only surviving levels and their paint', async () => {
  const { assets, lod } = await leasedLod();
  const camera = assets.engine.camera = new T.PerspectiveCamera();
  camera.position.z = 100; camera.updateMatrixWorld();
  const full = lod.levels[0].object, low = lod.levels[1].object, mask = full.layers.mask;
  let disposed = 0;
  low.material.addEventListener('dispose', () => disposed++);
  lod.update(camera);
  new T.Group().add(full);
  lod.update(camera);
  assert.equal(full.layers.mask, mask);
  assert.equal(lod.levels.length, 1);
  assert.equal(low.visible, true);
  const copy = lod.clone();
  assert.equal(copy.levels.length, 1);
  assert.equal(copy.levels[0].object.userData.lodLevel, undefined);
  assets.release('tower');
  assets.dropCopy(full); assets.dropCopy(lod);
  assert.equal(disposed, 0);
  assets.dropCopy(copy);
  assert.equal(disposed, 1);
});

for (const shared of [false, true]) test('aborting KTX2 startup releases only the cancelled reader: shared=' + shared, async () => {
  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  const { assets, events } = fixture(() => { started.resolve(); return gate.promise; });
  const stop = new AbortController();
  const request = loadTexture(assets, { url: '/x.ktx2', opts: {} }, { signal: stop.signal, phase() {} });
  const rejected = assert.rejects(request, { name: 'AbortError' });
  await started.promise;
  const other = shared && hold(assets, 'ktx2');
  stop.abort();
  await new Promise(resolve => setImmediate(resolve));
  const busy = assets._dec.ktx2.busy;
  gate.resolve();
  await rejected;
  const active = await other;
  const before = events.slice();
  if (!shared) {
    assert.equal(assets.ktx2, null);
    assert.equal(!!assets._dec.ktx2.timer, false);
  }
  const reader = active || await hold(assets, 'ktx2');
  assets.dispose();
  reader.release();
  assert.equal(busy, shared ? 1 : 0);
  assert.deepEqual(before, shared ? ['take ktx2'] : []);
  assert.deepEqual(events, ['take ktx2', 'give ktx2']);
});

test('cancelling shared renderer startup allows retry before the abandoned startup settles', async () => {
  const first = Promise.withResolvers(), started = Promise.withResolvers();
  let attempts = 0;
  const { assets, events } = fixture(() => {
    if (++attempts === 1) { started.resolve(); return first.promise; }
  });
  const stop = new AbortController();
  const request = hold(assets, 'ktx2', stop.signal).catch(err => err);
  await started.promise;
  stop.abort();
  const retry = hold(assets, 'ktx2');
  await new Promise(resolve => setImmediate(resolve));
  const count = attempts;
  first.resolve();
  const [old, current] = await Promise.all([request, retry]);
  old.release?.();
  const last = await hold(assets, 'ktx2');
  assert.equal(current.loader === last.loader, true);
  last.release(); current.release(); assets.dispose();
  assert.equal(count, 2);
  assert.equal(old.name, 'AbortError');
  assert.deepEqual(events, ['take ktx2', 'give ktx2']);
});

test('cloning two promoted levels keeps their original provider until both leave', async () => {
  const { assets, lod, freed } = await leasedLod(false, [10, 20]);
  const full = lod.levels[0].object;
  new T.Group().add(full);
  const clone = lod.clone(), adopted = clone.levels[1].object;
  new T.Group().add(adopted);
  assets.release('tower');
  assets.dropCopy(full); assets.dropCopy(lod); assets.dropCopy(clone);
  assert.equal(freed.includes('tower'), false);
  assets.dropCopy(adopted);
  assert.deepEqual(freed, ['tower']);
});

test('adding the full model back restores far ray forwarding without extra paint leases', async () => {
  const { assets, lod } = await leasedLod();
  const full = lod.levels[0].object, low = lod.levels[1].object;
  assert.equal(lod.removeLevel(0), true);
  assert.equal(low.raycast, T.Mesh.prototype.raycast);
  lod.addLevel(full, 0);
  assert.equal(low.raycast !== T.Mesh.prototype.raycast, true);
  assert.equal(low.userData.lodLevel, 1);
  assert.equal(assets.entries.get('tower').load.users, 1);
  assets.dropCopy(lod);
  assert.equal(assets.entries.get('tower').load.users, 0);
});

test('re-adding an attached level replaces its distance and hysteresis', async () => {
  const { assets, lod } = await leasedLod();
  const low = lod.levels[1].object;
  lod.addLevel(low, 5, 0.25);
  assert.deepEqual(lod.levels.map(x => x.distance), [0, 5]);
  assert.equal(lod.levels[1].hysteresis, 0.25);
  assets.dropCopy(lod);
});
