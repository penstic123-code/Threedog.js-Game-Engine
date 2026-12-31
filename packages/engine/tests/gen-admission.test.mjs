import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { Gen } from '../modules/gen/Gen.js';
import { bundledKinds, makeGenHandler } from '../modules/gen/genJob.js';
import { GenStore } from '../core/gen/store.js';
import { Jobs } from '../core/threads/Jobs.js';
import { Commits } from '../core/threads/Commits.js';
import { GenChunks } from '../modules/gen/genChunks.js';

function setup(t, host = {}) {
  const e = { ready: true, page: { visible: true }, _looping: true, _runtime: {}, time: {}, _commits: { epoch: 0 }, host, assets: {} };
  const store = e.assets.store = new GenStore(e);
  store.dev = false;
  store.cacheMinMs = 0;
  const jobs = e.jobs = new Jobs(e);
  const gen = new Gen(e, { seed: 1 });
  t.after(async () => { gen.dispose(); jobs.dispose(); await store.dispose(); });
  return { gen, e, store, jobs, drain: () => jobs.run({ deterministic: true }) };
}

test('an edit while waiting for Jobs cannot publish new code under an old persistent key', async t => {
  const data = new Map();
  const host = { cacheStore: {
    get: async key => data.get(key), put: async (key, bytes) => data.set(key, bytes), delete: async key => data.delete(key)
  } };
  const { gen, store, drain } = setup(t, host);
  const old = { name: 'version', run: () => ({ x: 1 }) };
  gen.add(old);
  const p = gen.get('version');
  await turn();
  gen.add({ name: 'version', run: () => ({ x: 2 }) });
  const q = gen.get('version');
  await turn();
  drain();
  assert.deepEqual(await p, { x: 1 });
  assert.deepEqual(await q, { x: 2 });
  await store.dispose();
  const next = setup(t, host);
  next.e._looping = false;
  next.gen.add(old);
  assert.deepEqual(await next.gen.get('version'), { x: 1 });
  assert.equal(next.gen.describe().runs, 0);
});

for (const due of [false, true]) test('a warm downstream key waits for bytes unless collision is due, due=' + due, async t => {
  const files = new Map();
  const host = { cacheStore: {
    get: async key => files.get(key), put: async (key, bytes) => files.set(key, bytes), delete: async key => files.delete(key)
  } };
  const upstream = { name: 'district', run: () => ({ lots: 3 }) };
  const downstream = { name: 'buildings', inputs: { district: 'district' }, run: ctx => ({ n: ctx.in.district.lots }) };
  const first = setup(t, host);
  first.e._looping = false;
  first.gen.add([upstream, downstream]);
  const initial = await first.gen.get('buildings');
  await first.store.flush();
  const { gen, store, jobs, drain } = setup(t, host);
  await store.ready();
  gen.add([{ ...upstream, run: () => upstream.run() }, downstream]);
  const loading = gen.get('buildings');
  await turn();
  assert.equal(jobs.pending, 1);
  if (due) assert.deepEqual(gen.getNow('buildings'), initial);
  drain();
  assert.deepEqual(await loading, initial);
  const kinds = gen.describe().byKind;
  assert.equal(kinds.district.runs, 1);
  assert.equal(kinds.buildings.runs, due ? 1 : 0);
  assert.ok(kinds.buildings.hits > 0);
});

for (const firstStep of [false, true]) test('getNow finishes the queued local iterator once, started=' + firstStep, async t => {
  const { gen, jobs, drain } = setup(t);
  let calls = 0;
  gen.add({ name: 'part', *run() { calls++; yield; return { n: Float64Array.of(1 + Number.EPSILON) }; } });
  const both = Promise.all([gen.get('part'), gen.get('part')]);
  await turn();
  assert.equal(jobs.pending, 1);
  if (firstStep) { jobs.budgetShare = 0; jobs.run(); }
  const now = gen.getNow('part');
  assert.equal(now.n[0], 1 + Number.EPSILON);
  drain();
  assert.deepEqual(await both, [now, now]);
  assert.equal(calls, 1);
  assert.equal(gen.describe().runs, 1);
  assert.equal(jobs.pending, 0);
});

for (const late of [true, false]) test('streamed colliders commit at the same tick with or without a finished mount, late=' + late, async t => {
  const { gen, e, drain } = setup(t);
  e.time.tick = 10;
  e._commits = new Commits(e);
  let calls = 0;
  gen.add({ name: 'lot', cell: 32, run() { calls++; return { colliders: Float32Array.of(2, 4, 8) }; } });
  const table = new GenChunks(gen, 'lot', { cell: 32, show: { distance: 64 } });
  table._stream.centers.push({ cx: 0, cz: 0 });
  const c = table._queue(0, 0, '0,0');
  const complete = async () => {
    drain(); await turn();
    drain(); await turn();
    assert.equal(c.state, 'ready');
  };
  await turn();
  if (!late) await complete();
  e._commits.tick(c.ticket.due - 1);
  assert.equal(c.solid, false);
  e._commits.tick(c.ticket.due);
  assert.equal(c.solid, true);
  assert.deepEqual(c.colliders.circles, Float32Array.of(2, 4, 8));
  assert.equal(e._commits.stats.late, Number(late));
  if (late) await complete();
  assert.equal(calls, 1);
  assert.equal(e._commits.pending, 0);
  table.dispose();
});

test('a failed synchronous completion rejects its pending reader and remains retryable', async t => {
  const { gen, drain } = setup(t);
  let calls = 0;
  gen.add({ name: 'retry', run() { if (++calls === 1) throw Error('broken part'); return { ok: true }; } });
  const p = gen.get('retry');
  await turn();
  assert.throws(() => gen.getNow('retry'), /broken part/);
  drain();
  await assert.rejects(p, /broken part/);
  assert.deepEqual(gen.getNow('retry'), { ok: true });
});

test('evicting an early result before Jobs observes it preserves the waiting reader and the memory cap', async t => {
  const { gen, store, drain } = setup(t);
  store.budget = () => 32;
  let calls = 0;
  gen.add([{ name: 'first', run() { calls++; return { x: new Float32Array(8) }; } },
    { name: 'second', run: () => ({ y: new Float32Array(8) }) }]);
  const pending = gen.get('first');
  await turn();
  const first = gen.getNow('first');
  gen.getNow('second');
  assert.equal(store.stats.evicted, 1);
  assert.deepEqual(gen.getNow('first'), first);
  gen.getNow('second');
  drain();
  assert.deepEqual(await pending, first);
  assert.equal(calls, 1);
  assert.equal(store.held, 32);
});

test('a replaced worker receiving an old message cannot answer with its newer code', async t => {
  const { gen, e, drain } = setup(t);
  const old = bundledKinds([[{ name: 'tile', run: () => ({ x: 1 }) }, 'old']]);
  const next = bundledKinds([[{ name: 'tile', run: () => ({ x: 2 }) }, 'new']]);
  const handler = makeGenHandler(next);
  let calls = 0;
  e.threads = { lane: () => ({ describe: () => ({ where: 'workers' }), dispose() {},
    run: async msg => { calls++; return handler(structuredClone(msg)); } }) };
  gen.add(old);
  const p = gen.get('tile');
  await turn();
  drain();
  assert.deepEqual(await p, { x: 1 });
  gen.add(next);
  assert.deepEqual(await gen.get('tile'), { x: 2 });
  assert.equal(calls, 2);
});

test('terrain changes between queue and dispatch keep the sampled configuration', async t => {
  const { gen, e, drain } = setup(t);
  let cfg = { y: 1 };
  e.terrain = { genInput: () => ({ cfg, edits: null, make: c => ({ setEdits() {}, surface: () => c.y }) }) };
  gen.add({ name: 'field', inputs: { g: 'terrain' }, run: ctx => ({ y: ctx.in.g.height(0, 0) }) });
  const p = gen.get('field');
  await turn();
  cfg = { y: 2 };
  assert.deepEqual(gen.getNow('field'), { y: 2 });
  delete e.terrain;
  assert.throws(() => gen.getNow('field'), /no terrain module/);
  drain();
  assert.deepEqual(await p, { y: 1 });
});
