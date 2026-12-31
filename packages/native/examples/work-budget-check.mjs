import test from 'node:test';
import assert from 'node:assert/strict';
import { Jobs } from '../../engine/core/threads/Jobs.js';
import { Threads } from '../../engine/core/threads/Threads.js';
import { WorkBudget } from '../src/workBudget.js';
import { bindings, selectedFeatures } from '../src/services.js';
import { createWorld } from '../src/data/index.js';
import { loopMethods } from '../../engine/core/engine/loop.js';

function setup(t, cores = 8, threads = 'auto', compiler) {
  const engine = { ready: true, _looping: true, time: {}, _runtime: {}, _commits: { epoch: 0 }, page: { visible: true },
    assets: { streamer: { reading: 0 } }, renderer: { backend: { _pendingPipelines: new Set() } } };
  const pool = engine.threads = new Threads(threads, cores);
  const jobs = engine.jobs = new Jobs(engine);
  const work = engine._runtime.workBudget = new WorkBudget(engine, cores, undefined, compiler);
  pool._workBudget = work;
  t.after(() => { work.dispose(); pool.dispose(); });
  return { engine, pool, jobs, work, pso: engine.renderer.backend._pendingPipelines };
}

test('Data worker limit requires a late live frame and concurrent work, never just queued pipelines', t => {
  const { engine, work, pso } = setup(t, 8);
  let active = 1, queries = 0;
  work.activePipelines = () => { queries++; return active; };
  pso.add(1);
  work.frame(false, 16, 1, 1);
  assert.equal(work.dataWorkerLimit, null);
  assert.equal(queries, 0);
  work.frame(false, 32, 1, 1);
  assert.equal(work.dataWorkerLimit, 6);
  active = 0;
  assert.equal(work.dataWorkerLimit, null);
  pso.clear();
  work.dataCompileStats = () => ({ active: 0, pending: 17 });
  assert.equal(work.requestDataWorkers(), null);
  work.dataCompileStats = () => ({ active: 1, pending: 17 });
  assert.equal(work.requestDataWorkers(), 6);
  engine.assets.baking = true;
  assert.equal(work.requestDataWorkers(), 6);
  assert.equal(work.describe().lastDataWorkerLimit, 6);
  assert.equal(work.describe().dataLimitRequests, 2);
  work.frame(true, 32, 1, 1);
  assert.equal(work.dataWorkerLimit, null);
  work.frame(false, 32, 1, 1);
  delete engine.jobs;
  engine.time.stepping = true;
  assert.equal(work.dataWorkerLimit, null);
  engine.time.stepping = false;
  work.dispose();
  assert.equal(work.dataWorkerLimit, null);
  const small = setup(t, 2);
  small.work.frame(false, 32, 0, 0);
  small.engine.assets.baking = true;
  assert.equal(small.work.requestDataWorkers(), 0);
  small.engine.assets.baking = false;
  assert.equal(small.work.requestDataWorkers(), null);
});

for (const jobs of [true, false]) test('first manual tick ignores old frame pressure and live frames resume, jobs=' + jobs, t => {
  const { engine, work } = setup(t, 4);
  if (!jobs) delete engine.jobs;
  const limits = [];
  Object.assign(engine, {
    host: { poll() {}, drawReady() {} }, input: { endFrame() {} }, _cpuPhases: {},
    _followBox() {}, _drawFrame() {}, _fixedStep() { limits.push(work.dataWorkerLimit); },
    _frameHooks(_, deterministic = false) { engine.jobs?.run({ deterministic }); }
  });
  engine.assets.baking = true;
  work.frame(false, 35, 1, 1);
  assert.equal(work.dataWorkerLimit, 2);
  loopMethods._step.call(engine, 1 / 30, { render: false, describe: false });
  assert.deepEqual(limits, [null, null]);
  loopMethods._liveFrame.call(engine, 0.016, 0.016, 0, 0, 0);
  assert.equal(work.realtime, true);
  assert.equal(work.dataWorkerLimit, null);
});

test('Data admission is world-local, synchronous and excludes explicit targets and small batches', () => {
  const calls = [];
  const native = {
    isCollecting: () => false, preservesJs: () => true, print: () => 'kernel',
    compileSync: () => 'test', compileAsync(_, done) { done(null, 'test'); return { cancel() {} }; },
    load: () => 1, unload() {},
    exec(...args) {
      calls.push(args.slice(9));
      const x = args[1][0];
      for (let i = 0; i < args[4]; i++) x[i]++;
    }
  };
  let requests = 0;
  function make(limit, capacity = 4096, target, worldTarget) {
    const w = createWorld({ native, capacity, target: worldTarget, autoGpu: worldTarget !== undefined,
      time: { tick: 1 }, dataWorkerLimit: () => { requests++; return limit; } });
    w.define.component('P', { x: 'f32' });
    for (let i = 0; i < capacity; ++i) w.spawn({ P: {} });
    w.system('move', { writes: ['P'], target }, p => { p.x += 1; });
    return w;
  }
  const worlds = [make(1), make(0), make(2, 4095), make(2, 4096, 'native'), make(2, 4096, 'auto'),
    make(2, 4096, undefined, 'auto'), make(2, 4096, undefined, 'native'), make(2, 4096, undefined, 'js')];
  worlds[0].system('more', { writes: ['P'] }, p => { p.x += 1; });
  for (const w of worlds) {
    assert.equal(w.step(), undefined);
    assert.equal(w.columns.P.x[w.capacity - 1], w === worlds[0] ? 2 : 1);
    w.dispose();
  }
  assert.equal(requests, 2);
  assert.deepEqual(calls, [[0, 1], [0, 1], [0, 0], [], [], [], [], []]);
});

test('Data compiler stays optional and diagnostics never initialize the target', async () => {
  assert.ok(!selectedFeatures(() => false).includes('data'));
  assert.ok(selectedFeatures(key => key === 'data').includes('data'));
  const [path, hook] = bindings.data.dataCompileStats;
  const service = await import('../src/' + path);
  assert.equal(service[hook](), null);
  assert.equal(service.dataPoolStats(), null);
});

test('only a live Data compiler shares capacity with bake and PSO work', t => {
  const stats = { active: 0, pending: 23 };
  let reads = 0;
  const { engine, work, pso } = setup(t, 4, 'auto', () => { reads++; return stats; });
  engine.assets.baking = true;
  pso.add(1);
  assert.equal(work.mipLimit, 3);
  stats.active = 1;
  reads = 0;
  const state = work.describe();
  assert.deepEqual(state.pressure, ['workers']);
  assert.deepEqual(state.dataCompiler, stats);
  assert.equal(reads, 1);
  assert.equal(work.uploadLimit, 1);
  assert.equal(work.modelLimit, 1);
  assert.ok(work.deferExpansion());
  work.frame(true, 100, 0, 0);
  reads = 0;
  assert.equal(work.modelLimit, Infinity);
  assert.equal(work.uploadLimit, null);
  assert.equal(reads, 0);
  stats.active = 0;
  work.frame(false, 16, 0, 0);
  assert.equal(work.modelLimit, 3);
  assert.equal(work.deferExpansion(), false);
});

test('frame usage and compile pressure constrain new work, never change manual slice or deterministic steps', t => {
  let clock = 100;
  t.mock.method(performance, 'now', () => clock);
  const { jobs, work, pso, engine } = setup(t);
  jobs.budgetShare = 0.25;
  jobs.run();
  assert.equal(work.describe().mipLimit, 4);
  const ms = jobs.frameMs;
  clock += 16;
  jobs.add(() => {}, { cost: Infinity });
  jobs.run();
  assert.equal(work.describe().mipLimit, 1);
  assert.equal(work.describe().spentMs, jobs.frameMs);
  assert.ok(jobs.frameMs <= ms && jobs.budgetShare === 0.25);
  clock += 16;
  jobs.run();
  assert.equal(work.describe().mipLimit, 4);
  jobs._chargePrepare(50);
  clock += 16;
  jobs.run();
  assert.equal(work.describe().mipLimit, 1, 'an idle jobs queue still reports inter-frame CPU');
  clock += 16;
  for (let i = 0; i < 8; i++) pso.add(i);
  jobs.run();
  assert.equal(work.describe().mipLimit, 1);
  jobs.run({ deterministic: true });
  assert.equal(work.describe().mipLimit, 4);
  jobs.run();
  engine.ready = false;
  assert.equal(work.describe().mipLimit, 4);
  engine.ready = true;
  engine._runtime.halted = true;
  assert.equal(work.describe().mipLimit, 4);
});

test('only one reload borrows against a blocked model, releases on failure and stops on close', async t => {
  const { work } = setup(t, 2);
  const read = Promise.withResolvers(), edit = Promise.withResolvers(), retry = Promise.withResolvers();
  const prior = work.model(() => read.promise);
  const ordinary = work.model(() => assert.fail('ordinary model must wait'));
  const first = work.model(() => edit.promise, () => true);
  const second = work.model(() => retry.promise, () => true);
  const queued = work.model(() => assert.fail('extra reload must wait'), () => true);
  assert.equal(work.activeModels, 2);
  assert.equal(work.describe().queuedModels, 3);
  assert.equal(work.describe().activeReloads, 1);
  assert.equal(work.describe().queuedReloads, 2);
  edit.reject(Error('bad source'));
  await assert.rejects(first, /bad source/);
  assert.equal(work.activeModels, 2);
  assert.equal(work.describe().queuedModels, 2);
  work.dispose();
  await Promise.all([assert.rejects(ordinary, /closed/), assert.rejects(queued, /closed/)]);
  retry.resolve('updated'); read.resolve('initial');
  assert.deepEqual(await Promise.all([prior, second]), ['initial', 'updated']);
  assert.equal(work.activeModels, 0);
  assert.equal(work.describe().activeReloads + work.describe().queuedReloads, 0);
});

test('model FIFO shares admission with mip reads and advances without another frame on small hosts', async t => {
  const { work, engine } = setup(t, 2);
  const started = [], first = Promise.withResolvers();
  const tasks = [work.model(() => { started.push(0); return first.promise; }),
    work.model(() => { started.push(1); throw Error('decode failed'); }),
    work.model(() => { started.push(2); return 'ok'; })];
  await Promise.resolve();
  assert.deepEqual(started, [0]);
  assert.equal(work.describe().queuedModels, 2);
  engine._runtime.halted = true;
  first.resolve();
  const all = await Promise.allSettled(tasks);
  assert.equal(all[1].reason.message, 'decode failed');
  assert.equal(all[2].value, 'ok');
  assert.deepEqual(started, [0, 1, 2]);
  assert.equal(work.describe().activeModels, 0);
});

test('idle borrowing, admission with active reads, and closing retire only queued work', async t => {
  const { work, engine } = setup(t);
  engine.assets.streamer.reading = 2;
  const gate = Promise.withResolvers();
  let starts = 0;
  const requests = Array.from({ length: 6 }, () => work.model(() => { starts++; return gate.promise; }));
  await Promise.resolve();
  assert.equal(starts, 2);
  assert.equal(work.describe().mipLimit, 2);
  const all = Promise.allSettled(requests);
  work.dispose();
  gate.resolve('done');
  assert.deepEqual((await all).map(x => x.status), ['fulfilled', 'fulfilled', 'rejected', 'rejected', 'rejected', 'rejected']);
  assert.equal(starts, 2);
  await assert.rejects(work.model(() => 3), /closed/);
});

for (const [threads, options, size] of [['auto', {}, 1], [3, {}, 2], ['auto', { max: 2 }, 2], ['auto', { priority: 2 }, 2], ['auto', { priority: 0 }, 2]]) {
  test('PSO burst and worker borrowing ' + JSON.stringify([threads, options]), async t => {
    const { pool, pso, work } = setup(t, 8, threads);
    const lane = pool.lane({ ...options, timeout: 0, local: () => () => 'fallback',
      create: () => ({ terminate() {}, postMessage({ id, data }) { queueMicrotask(() => this.onmessage({ data: { id, data } })); } }) });
    for (let i = 0; i < 8; i++) pso.add(i);
    const tasks = [lane.run(1), lane.run(2)];
    assert.equal(pool.used, size);
    assert.deepEqual(await Promise.all(tasks), [1, 2]);
    assert.equal(work.describe().deferredExpansions, size === 1 ? 1 : 0);
    pso.clear();
    const next = [lane.run(3), lane.run(4)];
    assert.equal(pool.used, 2);
    assert.deepEqual(await Promise.all(next), [3, 4]);
  });
}

for (const manual of [false, true]) test('worker handoff respects pressure, manual=' + manual, async t => {
  const { pool, pso } = setup(t);
  const options = { timeout: 0, local: () => () => 'fallback',
    create: () => ({ terminate() {}, postMessage({ id, data }) { queueMicrotask(() => this.onmessage({ data: { id, data } })); } }) };
  const donor = pool.lane(options), receiver = pool.lane(manual ? { ...options, max: 2 } : options);
  const tasks = [donor.run(0), donor.run(1), donor.run(2), receiver.run(3)];
  assert.deepEqual([donor.size, receiver.size], [3, 1]);
  for (let i = 0; i < 8; i++) pso.add(i);
  assert.deepEqual(await Promise.all(tasks), [0, 1, 2, 3]);
  assert.deepEqual([donor.size, receiver.size], manual ? [2, 2] : [3, 1]);
  pso.clear();
  await Promise.all([receiver.run(4), receiver.run(5)]);
  assert.deepEqual([donor.size, receiver.size], [2, 2]);
});

test('repeated immediate failures never recurse through an entire waiting queue', async t => {
  const { work } = setup(t, 1);
  const gate = Promise.withResolvers();
  const active = work.model(() => gate.promise);
  const failure = Error('bad source');
  const all = Promise.allSettled(Array.from({length: 4096}, () => work.model(() => { throw failure; })));
  gate.resolve();
  await active;
  assert.ok((await all).every(result => result.reason === failure));
  assert.equal(work.describe().queuedModels, 0);
});

test('one admission survives a deferred publication and releases capacity before an unrelated read', async t => {
  const { work } = setup(t, 2);
  const opened = Promise.withResolvers(), commit = Promise.withResolvers();
  const pending = work.model(() => 'decoded', null, async data => {
    assert.equal(data, 'decoded');
    opened.resolve();
    await commit.promise;
    return true;
  });
  await Promise.race([opened.promise, pending.then(() => assert.fail('read alone did not publish'))]);
  assert.equal(work.describe().models.publishing, 1);
  assert.equal(work.describe().activeModels, 0);
  assert.equal(await work.model(() => 'other'), 'other');
  work.frame(false, 30, 1, 1);
  work.frame(false, 16, 1, 0);
  commit.resolve();
  assert.equal(await pending, true);
  const { models } = work.describe();
  assert.equal(models.requested, 2);
  assert.equal(models.started, 2);
  assert.equal(models.completed, 2);
  assert.equal(models.published, 2);
  assert.equal(models.maxPublishFrames, 2);
  assert.equal(models.publishing, 0);
  await assert.rejects(work.model(() => true, null, () => { throw Error('publish failed'); }), /publish failed/);
  assert.equal(work.describe().models.failed, 1);
  assert.equal(work.describe().models.publishing, 0);
});

test('old queued generations skip admission and waiting ages survive pressure relief', async t => {
  const { work } = setup(t, 4);
  work.frame(false, 30, 0, 0);
  const a = Promise.withResolvers(), b = Promise.withResolvers();
  const one = work.model(() => a.promise), two = work.model(() => b.promise, () => true);
  const stale = work.model(() => assert.fail('stale admission'), () => false);
  const ordinary = work.model(() => 'progress');
  work.frame(false, 30, 0, 0);
  assert.equal(work.sample().oldestModelFrames, 1);
  work.frame(false, 16, 0, 0);
  assert.equal(await stale, null);
  assert.equal(await ordinary, 'progress');
  a.resolve('ok'); b.resolve('ok');
  await Promise.all([one, two]);
  assert.equal(work.describe().models.cancelled, 1);
  assert.equal(work.describe().models.started, 3);
  assert.equal(work.describe().models.maxWaitFrames, 2);
  assert.equal(work.sample().queuedModels, 0);
});

test('a stream update with no demand does not poll the unrelated compiler', t => {
  let reads = 0;
  const { work } = setup(t, 4, 'auto', () => { reads++; return null; });
  const limits = work.streamLimits();
  assert.deepEqual(limits, { uploadLimit: null, mipLimit: 3 });
  assert.equal(reads, 1);
});

test('assets-only hosts borrow slots and restore normal admission after contention', t => {
  const { engine, work } = setup(t, 4);
  delete engine.jobs;
  assert.equal(work.describe().mipLimit, 3);
  work.frame(false, 32, 0, 0);
  assert.deepEqual(work.describe().pressure, ['frame']);
  assert.equal(work.describe().uploadLimit, 1);
  work.frame(false, 15, 0, 0);
  assert.equal(work.describe().uploadLimit, null);
  engine.assets.baking = true;
  work.photos = () => ({ encoding: true });
  engine.renderer.backend._pendingPipelines.add(0);
  assert.deepEqual(work.describe().pressure, ['workers']);
  engine._runtime.headless = true;
  assert.equal(work.describe().mipLimit, 4);
  assert.equal(work.describe().modelLimit, null);
});
