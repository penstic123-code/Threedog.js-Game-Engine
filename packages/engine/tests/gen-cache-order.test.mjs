import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GenStore } from '../core/gen/store.js';
import { LocalCache } from '../core/gen/localCache.js';

function gate() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

function sessions(t) {
  const files = new Map(), writes = [];
  const cacheStore = {
    get: async key => files.get(key), list: async () => [...files.keys()],
    put: async (key, bytes) => { writes.push(key); files.set(key, bytes); },
    delete: async key => files.delete(key)
  };
  const create = () => {
    const store = new GenStore({ host: { cacheStore } });
    store.dev = false;
    store.cacheMinMs = 0;
    t.after(() => store.dispose());
    return store;
  };
  const rec = outHash => ({ outHash, bytes: 8, ms: 1, out: { a: Float64Array.of(1 + Number.EPSILON) } });
  return { create, rec, files, writes, cacheStore };
}

test('flush makes the last shard and its output reopenable without waiting for dispose', async t => {
  const { create, rec, writes } = sessions(t);
  const s = create();
  await s.ready();
  s.record('a', rec('one'));
  await s.flush();
  const next = create();
  await next.ready();
  assert.equal(next.action('a')?.outHash, 'one');
  assert.deepEqual(await next.load('one'), rec('one').out);
  await s.dispose();
  assert.deepEqual(writes, ['oone', 'a0', '_index']);
  assert.equal(s.local._timer, null);
});

test('already generated results outrank incoming shards and newer shards outrank older ones', async t => {
  const { create, rec } = sessions(t);
  const s = create();
  await s.ready();
  for (const hash of ['first', 'last']) {
    s.record('a', rec(hash)); s.record('b', rec(hash));
    await s.flush();
  }
  await s.dispose();
  const next = create(), fresh = rec('sync');
  next.record('a', fresh);
  await next.ready();
  assert.equal(next.action('a'), fresh);
  assert.equal(next.held, 8);
  assert.equal(next.action('b').outHash, 'last');
  next.record('a', rec('replacement'));
  assert.equal(next.held, 8);
});

for (const fail of [false, true]) test('a read during a pending index save persists its LRU order, failed=' + fail, async t => {
  const { cacheStore, writes } = sessions(t);
  const local = await new LocalCache(cacheStore, { maxBytes: 16 }).open();
  t.after(() => local.flush());
  const write = cacheStore.put, started = gate(), release = gate();
  let attempts = 0;
  cacheStore.put = async (id, bytes) => {
    if (id === '_index' && ++attempts === 1) {
      started.release(); await release.promise;
      if (fail) throw Error('temporary quota error');
    }
    return write(id, bytes);
  };
  await local.put('a', new ArrayBuffer(8));
  await local.put('b', new ArrayBuffer(8));
  const first = local.flush();
  await started.promise;
  await local.get('a');
  const second = local.flush();
  release.release();
  await Promise.all([first, second]);
  await local.flush();
  assert.equal(attempts, 2);
  assert.equal(writes.filter(id => id === '_index').length, fail ? 1 : 2);
  const reopened = await new LocalCache(cacheStore, { maxBytes: 16 }).open();
  await reopened.put('c', new ArrayBuffer(8));
  await reopened.flush();
  assert.ok(reopened.has('a') && !reopened.has('b'));
});

test('a failed index save stays retryable even without another mutation', async t => {
  const { create, rec, cacheStore, files } = sessions(t);
  const s = create();
  await s.ready();
  const write = cacheStore.put;
  let tries = 0;
  cacheStore.put = async (id, bytes) => {
    if (id === '_index' && ++tries === 1) throw Error('quota');
    return write(id, bytes);
  };
  s.record('a', rec('one'));
  await s.flush();
  assert.equal(tries, 1);
  assert.ok(!files.has('_index'));
  await s.dispose();
  assert.equal(tries, 2);
  assert.ok(files.has('_index'));
});

test('disposal during a shard read leaves no late hit timer or forgotten LRU change', async t => {
  const { create, rec, cacheStore, writes } = sessions(t);
  const seed = create();
  await seed.ready();
  seed.record('a', rec('one'));
  await seed.dispose();
  const read = cacheStore.get, started = gate(), finish = gate();
  cacheStore.get = async id => {
    if (id === 'a0') { started.release(); await finish.promise; }
    return read(id);
  };
  const next = create(), opening = next.ready();
  await started.promise;
  const closing = next.dispose();
  await new Promise(resolve => setImmediate(resolve));
  finish.release();
  await Promise.all([opening, closing]);
  assert.equal(next.local._timer, null);
  assert.equal(writes.filter(id => id === '_index').length, 2);
});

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
