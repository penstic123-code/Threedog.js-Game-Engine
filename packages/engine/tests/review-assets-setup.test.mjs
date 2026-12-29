import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import { registerManifest } from '../core/assets/assetManifest.js';
import { fixture, tick } from './generated-fixture.mjs';

function fonts() {
  const { e, a } = fixture();
  const live = new Set();
  e.host.fetch = async () => new Response(new Uint8Array([1]));
  e.host.fonts = {
    make: (family, bytes, desc) => ({ family, ...desc }),
    add(face) { live.add(face); face.release = () => assert.ok(live.delete(face)); },
  };
  const pack = opts => ({ name: 'ui', fonts: { body: { url: 'a.woff2', family: 'Body', weight: 400, ...opts } } });
  a.manifest(pack());
  return { a, live, pack };
}

test('overrides release a registered font once, deferring until the last lease', async () => {
  const { a, live, pack } = fonts();
  const first = await a.font('body');
  assert.ok(live.has(first));
  a.manifest(pack({ url: 'b.woff2' }));
  assert.equal(live.size, 0);
  const lease = await a.lease('body'), second = await a.font('body');
  a.manifest(pack());
  assert.ok(live.has(second));
  lease.remove();
  assert.equal(live.size, 0);
  a.dispose();
});

test('a font descriptor edit refreshes the face, a preload change alone keeps it', async () => {
  const { a, live, pack } = fonts(), hot = { changed: [] };
  const first = await a.font('body');
  registerManifest(a, pack({ preload: true }), hot);
  assert.equal(hot.changed.length, 0);
  assert.equal(await a.font('body'), first);
  registerManifest(a, pack({ weight: 700 }), hot);
  assert.equal(hot.changed.length, 1);
  assert.equal(live.size, 0);
  assert.equal((await a.font('body')).weight, '700');
  registerManifest(a, pack({ family: 'Title', weight: 700 }), hot);
  assert.equal((await a.font('body')).family, 'Title');
  a.dispose();
  assert.equal(live.size, 0);
});

test('an async onModel reports misuse and returns the copy without leaking a rejection', async () => {
  const { a } = fixture();
  a.onModel(async () => { throw new Error('late setup failure'); });
  await assert.rejects(a.model('block'), /must be synchronous/);
  assert.deepEqual(a._holders().leases, {});
  await tick();
  a.dispose();
});

test('stale onModel handles do not remove a later registration of the same callback', () => {
  const { a } = fixture();
  let calls = 0;
  const setup = () => { calls++; };
  const first = a.onModel(setup);
  first.remove();
  a.onModel(setup);
  first.remove();
  a.handOut(new T.Group(), 'block');
  assert.equal(calls, 1);
  a.dispose();
});

test('a generated model name cannot resolve through the bake index prototype', async () => {
  const { a } = fixture();
  a.manifest({ models: { constructor: () => new T.Group() } });
  const root = await a.model('constructor');
  assert.equal(root.userData.modelName, 'constructor');
  a.forget(root);
  a.dispose();
});
