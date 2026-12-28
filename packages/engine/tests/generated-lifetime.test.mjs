import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import { reloadAssets } from '../core/assets/assetHot.js';
import { holdProtos, protoOf, protoLease } from '../core/assets/namedModel.js';
import { buildModel, unbuildModel } from '../modules/content/models.js';
import { fixture, firstMesh, tick } from './generated-fixture.mjs';

for (const bare of [true, false]) test('detached generated copy survives reload: ' + (bare ? 'geometry' : 'unlit mesh'), async () => {
  const { e, a, handle, pack, make } = fixture(bare);
  const first = await make(), second = await make(), visible = await make();
  e.scene.add(visible);
  let geometry = 0, material = 0;
  firstMesh(first).geometry.addEventListener('dispose', () => geometry++);
  firstMesh(first).material.addEventListener('dispose', () => material++);
  await reloadAssets(e, pack(bare ? () => new T.SphereGeometry() : () => new T.Mesh(new T.SphereGeometry(), new T.MeshBasicMaterial())));
  await tick();
  assert.notEqual(firstMesh(visible).geometry, firstMesh(first).geometry);
  assert.deepEqual([geometry, material], [0, 0]);
  unbuildModel(e, first);
  await tick();
  assert.deepEqual([geometry, material], [0, 0]);
  unbuildModel(e, second);
  await tick();
  assert.deepEqual([geometry, material], [1, 1]);
  unbuildModel(e, visible);
  handle.remove();
  await tick();
  a.dispose();
  assert.deepEqual([geometry, material], [1, 1]);
});

test('palette retirement keeps a detached copy but not a failed setup', async () => {
  const { a, e, handle, make } = fixture(true);
  let failures = 0, freed = 0;
  const setup = a.onModel(root => {
    firstMesh(root).material.addEventListener('dispose', () => failures++);
    throw new Error('setup failed');
  });
  await assert.rejects(make(), /setup failed/);
  setup.remove();
  a.palette.tone = 1;
  const copy = await make();
  firstMesh(copy).material.addEventListener('dispose', () => freed++);
  handle.remove();
  await tick();
  assert.deepEqual([failures, freed], [1, 0]);
  unbuildModel(e, copy);
  await tick();
  a.dispose();
  assert.deepEqual([failures, freed], [1, 1]);
});

test('placement failure after handOut returns the far lease and static registration', async () => {
  const { e, a, holder, handle } = fixture(true);
  let statics = 0;
  e.rays = { addStatic() { statics++; return { remove() { statics--; } }; } };
  e.colliders = { add() { throw new Error('collider failed'); } };
  const low = { name: 'low', type: 'model', opts: {} };
  const scene = new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial());
  low.load = { owner: low, type: 'model', users: 0, settled: true, value: { scene, animations: [] } };
  a.entries.set('low', low);
  a.entries.get('block').opts.lods = ['low'];
  a._bare = async () => a._copy(low);
  const rec = { position: new T.Vector3(), ground: false, lod: [10] };
  await assert.rejects(buildModel(e, holder, rec, 'block', { collide: true }), /collider failed/);
  assert.deepEqual([statics, low.load.users], [0, 0]);
  handle.remove();
  await tick();
  a.dispose();
});

for (const bare of [true, false]) test('reattached copy follows the next generator swap: ' + (bare ? 'geometry' : 'mesh'), async () => {
  const { e, a, handle, make, pack } = fixture(bare);
  const old = await make(), live = await make();
  const paint = new T.MeshBasicMaterial();
  firstMesh(old).material = paint;
  e.scene.add(live);
  await reloadAssets(e, pack(bare ? () => new T.SphereGeometry() : () => new T.Mesh(new T.SphereGeometry(), new T.MeshBasicMaterial())));
  e.scene.add(old);
  await reloadAssets(e, pack(bare ? () => new T.ConeGeometry() : () => new T.Mesh(new T.ConeGeometry(), new T.MeshBasicMaterial())));
  await tick();
  assert.equal(firstMesh(old).geometry.type, 'ConeGeometry');
  assert.equal(firstMesh(live).geometry.type, 'ConeGeometry');
  assert.equal(old.userData.proto, live.userData.proto);
  assert.equal(firstMesh(old).material, paint);
  unbuildModel(e, old); unbuildModel(e, live); handle.remove(); await tick(); a.dispose();
  paint.dispose();
});

test('retry after a rejected generator uses the displayed source', async () => {
  const { e, a, handle, make, pack } = fixture(true);
  const old = await make();
  e.scene.add(old);
  await reloadAssets(e, pack(() => { throw new Error('broken generator'); }));
  assert.equal(firstMesh(old).geometry.type, 'BoxGeometry');
  await reloadAssets(e, pack(() => new T.ConeGeometry()));
  assert.equal(firstMesh(old).geometry.type, 'ConeGeometry');
  assert.equal(old.userData.proto.obj.material, firstMesh(old).material);
  unbuildModel(e, old); handle.remove(); await tick(); a.dispose();
});

test('reattached group rebuilds from its own generation and keeps project children', async () => {
  const { e, a, handle, make, pack } = fixture(false);
  const group = n => new T.Group().add(...Array.from({ length: n }, () => new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial())));
  await reloadAssets(e, pack(() => group(2)));
  const old = await make(), extra = new T.Mesh();
  old.add(extra);
  await reloadAssets(e, pack(() => group(1)));
  e.scene.add(old);
  await reloadAssets(e, pack(() => group(1 + 0)));
  assert.equal(old.children.length, 2);
  assert.equal(extra.parent, old);
  assert.equal(old.children.find(c => c !== extra).geometry, old.userData.proto.obj.children[0].geometry);
  unbuildModel(e, old); handle.remove(); await tick(); a.dispose();
});

test('pickup holder retains its paint after missing a generation', async () => {
  const { e, a, holder, handle, pack } = fixture(true);
  const proto = await protoOf(e, holder, 'block'), mesh = proto.obj.clone();
  const root = new T.Group().add(mesh), paint = new T.MeshBasicMaterial();
  mesh.material = paint;
  root.userData.lease = protoLease(e, proto, 'pickups', mesh);
  await reloadAssets(e, pack(() => new T.SphereGeometry()));
  e.scene.add(root);
  await reloadAssets(e, pack(() => new T.ConeGeometry()));
  assert.equal(mesh.geometry.type, 'ConeGeometry');
  assert.equal(mesh.material, paint);
  root.removeFromParent(); root.userData.lease.remove(); handle.remove(); await tick(); a.dispose();
  paint.dispose();
});

test('a generated group becoming a bare geometry keeps a drawable child', async () => {
  const { e, a, handle, make, pack } = fixture(false);
  await reloadAssets(e, pack(() => new T.Group().add(new T.Mesh(), new T.Mesh())));
  const old = await make();
  e.scene.add(old);
  await reloadAssets(e, pack(() => new T.ConeGeometry()));
  assert.equal(old.children.length, 1);
  assert.equal(old.children[0].geometry.type, 'ConeGeometry');
  assert.equal(old.children[0].material, old.userData.proto.obj.material);
  unbuildModel(e, old); handle.remove(); await tick(); a.dispose();
});

test('reattached parameterized LOD updates full and far material slots together', async () => {
  const { e, a, holder, handle, pack } = fixture(false);
  const mesh = radius => new T.Mesh(new T.SphereGeometry(radius), [new T.MeshBasicMaterial(), new T.MeshStandardMaterial()]);
  await reloadAssets(e, pack(r => mesh(r)));
  const low = { name: 'low', type: 'model', opts: {} };
  low.load = { owner: low, type: 'model', users: 0, settled: true, value: { scene: mesh(1), animations: [] } };
  a.entries.set('low', low);
  a.entries.get('block').opts.lods = ['low'];
  a._bare = async () => a._copy(low);
  const make = radius => buildModel(e, holder, { position: new T.Vector3(), ground: false, lod: [10] }, ['block', radius], {});
  const first = await make(3), other = await make(7);
  const paint = new T.MeshBasicMaterial();
  const full = first.levels[0].object;
  firstMesh(full).material[0] = paint;
  e.scene.add(other);
  await reloadAssets(e, pack(r => mesh(r + 1)));
  e.scene.add(first);
  await reloadAssets(e, pack(r => mesh(r + 2)));
  assert.equal(firstMesh(full).geometry.parameters.radius, 5);
  assert.equal(firstMesh(other.levels[0].object).geometry.parameters.radius, 9);
  assert.equal(firstMesh(full).material[0], paint);
  assert.equal(firstMesh(full).material[1], first.userData.proto.obj.material[1]);
  assert.equal(first.levels[1].object.material, firstMesh(full).material);
  unbuildModel(e, first); unbuildModel(e, other);
  assert.equal(low.load.users, 0);
  handle.remove(); await tick(); a.dispose(); paint.dispose();
});

test('a hot edit does not overwrite colors of a retired palette', async () => {
  const { e, a, handle, make, pack } = fixture(false);
  const colored = (geometry, color) => new T.Mesh(geometry, new T.MeshBasicMaterial({ color }));
  a.palette.ink = 0x123456;
  await reloadAssets(e, pack(function () { return colored(new T.BoxGeometry(), this.palette.ink); }));
  const old = await make();
  e.scene.add(old);
  a.palette.ink = 0xabcdef;
  const live = await make();
  e.scene.add(live);
  await reloadAssets(e, pack(function () { return colored(new T.ConeGeometry(), this.palette.ink); }));
  assert.equal(firstMesh(old).material.color.getHex(), 0x123456);
  assert.equal(firstMesh(live).material.color.getHex(), 0xabcdef);
  assert.equal(firstMesh(live).geometry.type, 'ConeGeometry');
  assert.equal(old.userData.proto.obj.geometry, firstMesh(old).geometry);
  unbuildModel(e, old); unbuildModel(e, live); handle.remove(); await tick(); a.dispose();
});

test('a rejected build retries on demand and retains the original holders', async () => {
  const { e, a, handle, make, pack } = fixture(true);
  let attempts = 0;
  await reloadAssets(e, pack(() => {
    if (++attempts === 1) throw new Error('transient failure');
    return new T.BoxGeometry();
  }));
  await assert.rejects(make(), /transient failure/);
  const other = {}, second = holdProtos(e, other);
  const copy = await buildModel(e, other, { position: new T.Vector3(), ground: false }, 'block', {});
  assert.equal(attempts, 2);
  let freed = 0;
  firstMesh(copy).material.addEventListener('dispose', () => freed++);
  unbuildModel(e, copy);
  second.remove();
  await tick();
  assert.equal(freed, 0);
  handle.remove();
  await tick();
  assert.equal(freed, 1);
  a.dispose();
});

test('pickup lease follows generated to file and back', async () => {
  const { e, a, holder, handle, pack } = fixture(true);
  const proto = await protoOf(e, holder, 'block'), mesh = proto.obj.clone();
  const root = new T.Group().add(mesh);
  root.userData.lease = protoLease(e, proto, 'pickups', mesh);
  e.scene.add(root);
  a._bare = async name => {
    const entry = a.entries.get(name);
    const scene = new T.Mesh(new T.SphereGeometry(), new T.MeshBasicMaterial());
    const value = { scene, animations: [] };
    entry.load = { owner: entry, type: 'model', users: 0, settled: true, value };
    entry.value = value;
    return a._copy(entry);
  };
  await reloadAssets(e, pack('shapes.glb'));
  const file = a.entries.get('block').load;
  assert.equal(file.users, 2);
  assert.equal(mesh.geometry.type, 'SphereGeometry');
  await reloadAssets(e, pack(() => new T.ConeGeometry()));
  await tick();
  assert.equal(file.users, 0);
  assert.equal(mesh.geometry.type, 'ConeGeometry');
  let freed = 0;
  mesh.geometry.addEventListener('dispose', () => freed++);
  root.removeFromParent();
  await reloadAssets(e, pack(() => new T.BoxGeometry(2)));
  await tick();
  assert.equal(freed, 0);
  root.userData.lease.remove(); handle.remove(); await tick();
  assert.equal(freed, 1);
  a.dispose();
});

test('shared generator parts survive retirement until the final load releases them', async () => {
  const { a, e, make, pack, handle } = fixture(false);
  const texture = new T.Texture(), material = new T.MeshBasicMaterial({ map: texture });
  const old = new T.BoxGeometry(), next = new T.SphereGeometry();
  const freed = [];
  for (const [name, part] of Object.entries({ texture, material, old, next })) part.addEventListener('dispose', () => freed.push(name));
  await reloadAssets(e, pack(() => new T.Mesh(old, material)));
  const root = await make();
  e.scene.add(root);
  await reloadAssets(e, pack(() => new T.Mesh(next, material)));
  await tick();
  unbuildModel(e, root); await tick();
  const again = await make();
  assert.equal(firstMesh(again).material, material);
  assert.deepEqual(freed, ['old']);
  unbuildModel(e, again); handle.remove(); await tick(); a.dispose();
  assert.deepEqual(freed.sort(), ['material', 'next', 'old', 'texture']);
});

test('two model loads share geometry and textures across different materials', async () => {
  const { a, e, handle } = fixture(false);
  const map = new T.Texture(), geometry = new T.BoxGeometry();
  const first = new T.MeshBasicMaterial({ map }), other = new T.MeshStandardMaterial({ map });
  const freed = [];
  for (const [name, part] of Object.entries({ map, geometry, first, other })) part.addEventListener('dispose', () => freed.push(name));
  a.manifest({ name: 'pair', models: {
    left: () => new T.Mesh(geometry, [first, first]),
    right: () => new T.Mesh(geometry, other),
  } });
  const l = await a.model('left'), r = await a.model('right');
  a.dropCopy(l); a.release('left');
  assert.deepEqual(freed, ['first']);
  a.dropCopy(r); a.release('right');
  handle.remove(); await tick(); a.dispose();
  assert.deepEqual(freed.sort(), ['first', 'geometry', 'map', 'other']);
});

test('release uses the original material slots and leaves registered game textures alone', async () => {
  const { a, handle } = fixture(false);
  const original = new T.Texture(), game = new T.Texture(), replacement = new T.Texture();
  const paint = new T.MeshBasicMaterial({ map: original, alphaMap: game });
  const freed = [];
  for (const [name, part] of Object.entries({ original, game, replacement })) part.addEventListener('dispose', () => freed.push(name));
  a.manifest({ name: 'paint', textures: { custom: game }, models: { chair: () => new T.Mesh(new T.BoxGeometry(), paint) } });
  const root = await a.model('chair');
  paint.map = replacement;
  a.dropCopy(root); a.release('chair');
  handle.remove(); await tick(); a.dispose();
  assert.deepEqual(freed, ['original']);
  game.dispose(); replacement.dispose();
});

test('a cancelled late model releases only its own parts', async () => {
  const { a, handle } = fixture(false);
  const shared = new T.MeshStandardMaterial(), late = new T.ConeGeometry();
  let finish, geometry = 0, material = 0;
  shared.addEventListener('dispose', () => material++);
  late.addEventListener('dispose', () => geometry++);
  a.manifest({ name: 'late', models: {
    ready: () => new T.Mesh(new T.SphereGeometry(), shared),
    pending: () => new Promise(resolve => { finish = resolve; }),
  } });
  const ready = await a.model('ready'), controller = new AbortController();
  const pending = a.wholeModel('pending', controller.signal);
  await tick();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  finish(new T.Mesh(late, shared));
  await tick();
  assert.deepEqual([geometry, material], [1, 0]);
  a.dropCopy(ready); handle.remove(); await tick(); a.dispose();
  assert.deepEqual([geometry, material], [1, 1]);
  assert.equal(a._parts.activeOwnerCount(), 0);
});

test('registration hands an unleased texture back without retaining its owner token', async () => {
  const { a, handle } = fixture(false);
  const map = new T.Texture();
  let freed = 0;
  map.addEventListener('dispose', () => freed++);
  a.manifest({ name: 'paints', textures: { ink: () => map } });
  assert.equal(await a.texture('ink'), map);
  a.manifest({ name: 'paints', textures: { ink: () => new T.Texture() } });
  handle.remove(); await tick(); a.dispose();
  assert.equal(freed, 0);
  assert.equal(a._parts.activeOwnerCount(), 0);
  map.dispose();
});

for (const reject of [false, true]) test('late fallback cannot replace a newer registration: ' + (reject ? 'failure' : 'success'), async () => {
  const { a, e, handle } = fixture(true);
  let finish;
  e.host.fetch = () => new Promise(() => {});
  a._baked = Promise.resolve({});
  const limit = e.loading._limit.bind(e.loading);
  // Trigger the first deadline deterministically. The fallback itself stays pending.
  e.loading._limit = (work, last, fail) => {
    e.loading._limit = limit;
    return Promise.reject(fail());
  };
  a.manifest({ name: 'rebind', models: {
    source: { url: '/absent.glb', fallback: 'backup' },
    backup: () => new Promise((resolve, fail) => {
      finish = () => reject ? fail(new Error('backup failed')) : resolve(new T.BoxGeometry());
    }),
  } });
  const pending = a.model('source');
  await tick();
  assert.equal(typeof finish, 'function');
  a.manifest({ name: 'rebind', models: { source: () => new T.ConeGeometry() } });
  const current = await a.model('source');
  finish();
  const resumed = await pending;
  assert.equal(firstMesh(resumed).geometry === firstMesh(current).geometry, true);
  assert.equal(a.entries.get('source').load.owner.name, 'source');
  a.dropCopy(current); a.dropCopy(resumed); handle.remove(); await tick(); a.dispose();
  assert.equal(a._parts.activeOwnerCount(), 0);
});

for (const direct of [true, false]) test('fallback draws only leased provider resources after tuning, direct=' + direct, async () => {
  const { a, e, holder, handle } = fixture(true);
  e.host.fetch = () => new Promise(() => {});
  a._baked = Promise.resolve({});
  const limit = e.loading._limit.bind(e.loading);
  e.loading._limit = (work, last, fail) => {
    e.loading._limit = limit;
    return Promise.reject(fail());
  };
  const params = { h: { type: 'number', default: 1 } };
  a.manifest({ name: 'fallback', models: {
    source: { url: '/absent.glb', fallback: 'backup' },
    backup: { cache: false, params, build: p => new T.Group().add(new T.Mesh(new T.BoxGeometry(1, p.h, 1), new T.MeshBasicMaterial())) },
  } });
  const root = direct ? await a.model('source') : await buildModel(e, holder, { ground: false, position: new T.Vector3() }, 'source', {});
  e.scene.add(root);
  const original = firstMesh(root).geometry;
  const provider = await a.model('backup');
  e.scene.add(provider);
  await a.setParams('backup', { h: 2 });
  assert.equal(firstMesh(provider).geometry.parameters.height, 2);
  provider.removeFromParent(); a.dropCopy(provider);
  const drawn = firstMesh(root).geometry;
  let freed = 0;
  drawn.addEventListener('dispose', () => freed++);
  a.release('backup');
  assert.equal(freed, 0);
  assert.equal(drawn === original, true);
  await reloadAssets(e, { name: 'fallback', models: { source: () => new T.ConeGeometry() } });
  assert.equal(firstMesh(root).geometry.type, 'ConeGeometry');
  if (direct) { root.removeFromParent(); a.dropCopy(root); } else unbuildModel(e, root);
  handle.remove(); await tick(); a.dispose();
  assert.equal(freed, 1);
});

for (const direct of [true, false]) test('provider edits protect authored fallback parts but allow attachment edits: direct=' + direct, async () => {
  const { a, e, holder, handle } = fixture(true);
  e.host.fetch = () => new Promise(() => {});
  a._baked = Promise.resolve({});
  const limit = e.loading._limit.bind(e.loading);
  e.loading._limit = (work, last, fail) => {
    e.loading._limit = limit;
    return Promise.reject(fail());
  };
  const mesh = () => new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial());
  a.manifest({ name: 'fallback', models: {
    source: { url: '/absent.glb', fallback: 'backup' },
    backup: { cache: false, build: mesh },
    extra: { cache: false, build: mesh },
  } });
  const root = direct ? await a.model('source') : await buildModel(e, holder, { ground: false, position: new T.Vector3() }, 'source', {});
  const part = firstMesh(root), original = part.geometry;
  const g = await a.geometry('extra');
  const child = new T.Mesh(g, new T.MeshBasicMaterial()), sibling = child.clone();
  part.add(child);
  e.scene.add(root, sibling);
  await reloadAssets(e, { name: 'fallback', models: { backup: () => mesh(), extra: () => mesh() } });
  assert.ok(part.geometry === original);
  assert.ok(sibling.geometry !== g);
  assert.ok(child.geometry === sibling.geometry, 'attached bare geometry follows the same update as its sibling');
  child.removeFromParent(); sibling.removeFromParent(); child.material.dispose();
  if (direct) { root.removeFromParent(); a.dropCopy(root); }
  else unbuildModel(e, root);
  handle.remove(); await tick(); a.dispose();
});
