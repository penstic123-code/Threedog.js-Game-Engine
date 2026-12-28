import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import { hold } from '../core/assets/assetLoad.js';
import { fixture, firstMesh, tick } from './generated-fixture.mjs';

for (const model of [false, true]) test('failed upload returns decoded resources once: model=' + model, async () => {
  const { a, e, handle } = fixture(false);
  const texture = new T.Texture(), material = new T.MeshBasicMaterial({ map: texture });
  const mesh = new T.Mesh(new T.BoxGeometry(), material);
  const freed = [];
  for (const [name, part] of Object.entries({ texture, material, geometry: mesh.geometry })) {
    part.addEventListener('dispose', () => freed.push(name));
  }
  e.renderer = { initialized: true, initTexture() { throw Error('upload failed'); } };
  e.host.fetch = async () => new Response('{}');
  a._textureFromBytes = async () => texture;
  a.gltf.parseAsync = async () => ({ scene: new T.Group().add(mesh), animations: [] });
  await assert.rejects(model ? a.model('/broken.glb') : a.texture('/broken.png'), /upload failed/);
  handle.remove(); await tick(); a.dispose();
  assert.deepEqual(freed.sort(), model ? ['geometry', 'material', 'texture'] : ['texture']);
});

for (const model of [false, true]) test('late decoded value survives a throwing decoder teardown long enough to be freed: model=' + model, async () => {
  const { a, e, handle } = fixture(false);
  const kind = model ? 'draco' : 'ktx2', started = Promise.withResolvers(), decoded = Promise.withResolvers();
  e.renderer = { isWebGPURenderer: true, hasFeature: () => false };
  e._startRenderer = async () => {};
  e.host.fetch = async () => new Response(JSON.stringify({ extensionsUsed: ['KHR_draco_mesh_compression'] }));
  const decoder = await hold(a, kind);
  const original = decoder.loader.dispose.bind(decoder.loader);
  decoder.loader.dispose = () => { original(); throw Error('late decoder teardown'); };
  const start = () => { started.resolve(); return decoded.promise; };
  if (model) a.gltf.parseAsync = start; else decoder.loader.loadAsync = start;
  decoder.release();
  const texture = new T.Texture(), mesh = new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial({ map: texture }));
  let freed = 0;
  texture.addEventListener('dispose', () => freed++);
  if (model) void a.model('/late.glb'); else void a.texture('/late.ktx2');
  await started.promise;
  handle.remove(); a.dispose();
  decoded.resolve(model ? { scene: new T.Group().add(mesh), animations: [] } : texture);
  await tick(); await tick();
  assert.equal(a[kind], null);
  assert.equal(freed, 1);
  assert.equal(a._parts.activeOwnerCount(), 0);
});

test('a failed glTF upload leaves a shared texture alive for its other owner', async () => {
  const { a, e, handle } = fixture(false);
  const texture = new T.Texture();
  let freed = 0;
  texture.addEventListener('dispose', () => freed++);
  const mesh = () => new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial({ map: texture }));
  a.manifest({ name: 'shared', models: { tree: { cache: false, build: mesh } } });
  const copy = await a.model('tree');
  e.renderer = { initialized: true, initTexture() { throw Error('upload failed'); } };
  e.host.fetch = async () => new Response('{}');
  a.gltf.parseAsync = async () => ({ scene: new T.Group().add(mesh()), animations: [] });
  await assert.rejects(a.model('/failed.glb'), /upload failed/);
  assert.equal(freed, 0);
  a.dropCopy(copy); a.release('tree');
  assert.equal(freed, 1);
  handle.remove(); await tick(); a.dispose();
  assert.equal(a._parts.activeOwnerCount(), 0);
});

test('a decoded model protects shared textures while waiting on metadata', async () => {
  const { a, e, handle } = fixture(false);
  const texture = new T.Texture();
  let freed = 0, fail = true;
  texture.addEventListener('dispose', () => freed++);
  const parsed = Promise.withResolvers(), gate = Promise.withResolvers();
  e.renderer = { initialized: true, initTexture() { if (fail) throw Error('upload failed'); } };
  e.host.fetch = async () => new Response('{}');
  a.gltf.parseAsync = async () => {
    const scene = new T.Group().add(new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial({ map: texture })));
    parsed.resolve();
    return { scene, animations: [], parser: { textureCache: { 'a:0': gate.promise } } };
  };
  a._textureFromBytes = async () => texture;
  const pending = a.model('/ok.glb');
  await parsed.promise; await tick();
  await assert.rejects(a.texture('/broken.png'), /upload failed/);
  const early = freed;
  fail = false; gate.resolve(texture);
  const model = await pending;
  a.dropCopy(model); handle.remove(); await tick(); a.dispose();
  assert.deepEqual([early, freed, a._parts.activeOwnerCount()], [0, 1, 0]);
});

for (const geometryOnly of [false, true]) test('baked conversion retires intermediate parts without freeing the final model: geometryOnly=' + geometryOnly, async () => {
  const { a, e, handle } = fixture(false);
  const raw = new T.MeshBasicMaterial(), geo = new T.BoxGeometry(), texture = raw.map = new T.Texture();
  const mesh = new T.Mesh(geo, raw), scene = new T.Group().add(mesh);
  raw.userData.threedogMat = new T.MeshStandardMaterial().toJSON();
  mesh.userData.threedogGeometry = geometryOnly;
  const freed = [];
  for (const [name, part] of Object.entries({ raw, geo, texture })) part.addEventListener('dispose', () => freed.push(name));
  e.renderer = { initialized: false };
  e.host.fetch = async () => new Response('{}');
  a._baked = Promise.resolve({ block: { file: 'block.glb' } });
  let restored;
  a.gltf.parseAsync = async () => ({ scene, animations: [], parser: { textureCache: {
    'a:0': { then(resolve) {
      restored = mesh.material;
      restored.addEventListener('dispose', () => freed.push('restored'));
      resolve(texture);
    } },
  } } });
  const root = await a.model('block');
  assert.equal(firstMesh(root).geometry === geo, true);
  assert.equal(restored.isMeshStandardMaterial, true);
  const early = freed.slice().sort();
  a.dropCopy(root); handle.remove(); await tick(); a.dispose();
  assert.deepEqual(early, geometryOnly ? ['raw', 'restored', 'texture'] : ['raw']);
  assert.deepEqual(freed.sort(), ['geo', 'raw', 'restored', 'texture']);
  assert.equal(a._parts.activeOwnerCount(), 0);
});

for (const dispose of [false, true]) test('pending texture diagnostics cannot strand a decoded model: dispose=' + dispose, async () => {
  const { a, e, handle } = fixture(false);
  const stop = new AbortController(), started = Promise.withResolvers(), gate = Promise.withResolvers();
  const texture = new T.Texture(), mesh = new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial({ map: texture }));
  const freed = [];
  for (const [name, part] of Object.entries({ texture, material: mesh.material, geometry: mesh.geometry })) {
    part.addEventListener('dispose', () => freed.push(name));
  }
  e.renderer = { initialized: true, initTexture() { assert.fail('upload after cancellation'); } };
  e.host.fetch = async () => new Response('{}');
  a.gltf.parseAsync = async () => ({
    scene: new T.Group().add(mesh), animations: [],
    parser: { textureCache: { 'late:0': { then(resolve) { started.resolve(); gate.promise.then(resolve); } } } },
  });
  const pending = a.wholeModel('/cancel.glb', stop.signal);
  await started.promise;
  if (dispose) a.dispose();
  else {
    stop.abort();
    await assert.rejects(pending, { name: 'AbortError' });
  }
  await tick();
  const before = [freed.length, a._parts.activeOwnerCount()];
  gate.resolve(texture); await tick();
  handle.remove(); if (!dispose) a.dispose();
  assert.deepEqual(before, [3, 0]);
  assert.deepEqual(freed.sort(), ['geometry', 'material', 'texture']);
});
