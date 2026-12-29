import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { browserHost } from '../core/engine/browserHost.js';
import { VERSION, noteCopy } from '../core/engine/copies.js';
import { Engine } from '../core/engine/Engine.js';
import { requestedPreset } from '../render/graphics.js';

function replace(t, key, descriptor) {
  const original = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, ...descriptor });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, key, original);
    else delete globalThis[key];
  });
}

test('the second copy diagnostic reports the installed engine version', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(VERSION, pkg.version);
  const reg = {};
  const copy = { version: VERSION, url: 'https://game/engine/render/patches.js' };
  assert.equal(noteCopy(copy, reg), '');
  const other = { ...copy, url: 'https://game/other/render/patches.js' };
  assert.ok(noteCopy(other, reg).includes(pkg.version + ' at https://game/other/'));
});

test('the browser host can load when access to Cache Storage is denied', async t => {
  replace(t, 'caches', { get() { throw new DOMException('sandboxed page', 'SecurityError'); } });
  const { browserHost: sandboxed } = await import('../core/engine/browserHost.js?denied');
  assert.equal(sandboxed.cacheStore, null);
});

test('browser quality typos fail before building the scene or acquiring a renderer', () => {
  const host = { params: () => new URLSearchParams(), surface: { matches: () => true } };
  for (const quality of ['hgh', '', { preset: 'constructor' }, { preset: ['high'] }]) {
    assert.throws(() => new Engine({ host, quality }), { code: 'engine-misuse', message: /preset.*auto.*high/ });
  }
});

for (const [quality, forced, expected] of [
  ['medium', '', 'medium'], [{ preset: 'ultra' }, '', 'ultra'],
  ['auto', 'high', 'high'], [{ rt: true }, '', 'low'], [undefined, '', 'low'],
]) test('browser renderer startup preserves quality ' + JSON.stringify(quality), async () => {
  let preset;
  const engine = {
    _requestedPreset: requestedPreset(quality), _backendWant: {}, _alive() {},
    renderer: { initialized: true, backend: { isWebGPUBackend: true } },
    host: { params: () => new URLSearchParams({ 'threedog-preset': forced }), surface: { matches: () => true } },
    gfx: { quality: { rebase(opts) { preset = opts.preset; } } },
  };
  await Engine.prototype._startRendererOnce.call(engine);
  assert.equal(preset, expected);
});

test('the browser host still uses a per-page cache when access is allowed', async t => {
  let name;
  replace(t, 'location', { value: { pathname: '/game' } });
  replace(t, 'caches', { value: { async open(key) { name = key; return { match: async () => new Response('hit') }; } } });
  const { browserHost: allowed } = await import('../core/engine/browserHost.js?allowed');
  assert.equal(new TextDecoder().decode(await allowed.cacheStore.get('test')), 'hit');
  assert.equal(name, 'threedog-gen:/game');
});

for (const fail of [false, true]) test('browser image decode releases its temporary bitmap, readback failure=' + fail, async t => {
  let closed = 0;
  const bitmap = { width: 2, height: 1, close() { closed++; this.width = this.height = 0; } };
  const samples = new Uint8ClampedArray(8);
  replace(t, 'createImageBitmap', { value: async () => bitmap });
  replace(t, 'OffscreenCanvas', { value: class {
    getContext() { return this; }
    drawImage(image) { assert.equal(image, bitmap); }
    getImageData() {
      assert.equal(closed, 0);
      if (fail) throw Error('readback failed');
      return { data: samples };
    }
  } });
  const result = browserHost.decodeImage(new Uint8Array());
  if (fail) await assert.rejects(result, /readback failed/);
  else assert.deepEqual(await result, { samples, width: 2, height: 1 });
  assert.equal(closed, 1);
});
