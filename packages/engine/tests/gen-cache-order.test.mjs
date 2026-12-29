import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GenStore } from '../core/gen/store.js';
import { LocalCache } from '../core/gen/localCache.js';

function gate() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

for (const action of ['file', 'code']) {
  test('a late ' + action + ' hash cannot undo a hot edit', async () => {
    const old = gate();
    let hits = 0;
    const store = new GenStore({ host: { fetch: async () => {
      const hash = ++hits === 1 ? await old.promise : 'edited';
      return Response.json({ hash, key: hash });
    } } });
    store.dev = true;
    const read = sync => action === 'file' ? store.fileHash('a.png', sync) : store.codeOf('asset', 'build', sync);
    const first = read();
    if (action === 'file') store.forgetFiles();
    else store.forgetCodes();
    assert.equal(await read(), 'edited');
    old.release('old');
    assert.equal(await first, 'old');
    assert.equal(read(true), 'edited');
    assert.equal(hits, 2);
  });
}

async function cache(t) {
  const files = new Map();
  const backend = {
    get: async id => files.get(id) ?? null,
    put: async (id, bytes) => { files.set(id, bytes); },
    delete: async id => { files.delete(id); },
  };
  const local = await new LocalCache(backend, { maxBytes: 8 }).open();
  t.after(() => local.flush());
  await local.put('one', new ArrayBuffer(8));
  return { local, backend, files };
}

test('a missed read cannot delete a concurrently replaced output', async t => {
  const { local, backend, files } = await cache(t);
  const old = gate();
  backend.get = () => old.promise;
  const missing = local.get('one');
  const replacement = new ArrayBuffer(4);
  assert.equal(await local.put('one', replacement, { replace: true }), true);
  old.release(null);
  await missing;
  assert.equal(files.get('one'), replacement);
  assert.equal(local.bytes, 4);
});

test('a refused replacement still counts the old file against the cache budget', async t => {
  const { local, backend, files } = await cache(t);
  assert.equal(await local.put('one', new ArrayBuffer(9), { replace: true }), false);
  assert.equal(local.bytes, files.get('one').byteLength);
  backend.put = async () => { throw Error('full'); };
  assert.equal(await local.put('one', new ArrayBuffer(4), { replace: true }), false);
  assert.equal(local.bytes, files.get('one').byteLength);
});

test('an eviction must finish before the same id is written again', async t => {
  const { local, backend, files } = await cache(t);
  const old = gate(), started = gate();
  backend.delete = async id => {
    if (id === 'one') { started.release(); await old.promise; }
    files.delete(id);
  };
  const first = local.put('two', new ArrayBuffer(8));
  const next = local.put('one', new ArrayBuffer(8));
  await started.promise;
  await new Promise(resolve => setImmediate(resolve));
  old.release();
  await Promise.all([first, next]);
  assert.equal(files.has('one'), true);
  assert.equal(files.has('two'), false);
});

test('a delayed index save cannot overwrite a later flush on shutdown', async t => {
  const { local, backend, files } = await cache(t);
  const old = gate(), started = gate();
  let n = 0;
  backend.put = async (id, bytes) => {
    if (id === '_index' && ++n === 1) { started.release(); await old.promise; }
    files.set(id, bytes);
  };
  const first = local.flush();
  await started.promise;
  const next = local.put('two', new ArrayBuffer(8)).then(() => local.flush());
  await new Promise(resolve => setImmediate(resolve));
  old.release();
  await Promise.all([first, next]);
  const reopened = await new LocalCache(backend).open();
  assert.equal(reopened.has('two'), true);
  assert.equal(reopened.has('one'), false);
});
