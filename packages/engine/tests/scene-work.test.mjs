import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import { Prepare } from '../render/prepare.js';
import { Points } from '../core/ops/points.js';
import { defineHoldStacks } from '../core/ops/holds.js';
import { Stream } from '../core/stream/Stream.js';
import { Jobs } from '../core/threads/Jobs.js';
import { Commits } from '../core/threads/Commits.js';
import * as tools from '../core/inspect/InspectPerf.js';

test('a nested drain cannot run the current job again or erase its reserved frame cost', async () => {
  const frames = [], order = [];
  const jobs = new Jobs({ ready: true, _commits: { epoch: 0 }, _runtime: { workBudget: { frame: (...args) => frames.push(args) } } });
  const first = jobs.add(() => {
    order.push('build');
    if (order.length === 1) jobs.run({ deterministic: true });
    return 1;
  }, { cost: Infinity });
  const second = jobs.add(() => order.push('later'));
  jobs.run();
  assert.deepEqual(order, ['build']);
  assert.equal(frames.length, 1);
  assert.equal(frames[0][3], Infinity);
  jobs.run({ deterministic: true });
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
  assert.equal(jobs.doneCount, 2);
});

test('a due fallback cannot re-enter its own generator via the job queue', async () => {
  const e = { ready: true, time: { tick: 0 } };
  const commits = e._commits = new Commits(e);
  const jobs = new Jobs(e);
  const applied = [];
  const done = jobs.add(function* () {
    jobs.run({ deterministic: true });
    yield;
    return 42;
  }, { lag: 1, apply: v => applied.push(v) });
  commits.tick(1);
  assert.equal(await done, 42);
  assert.deepEqual(applied, [42]);
  assert.equal(jobs.pending, 0);
});

test('shutdown inside a drain never restores deferred jobs after disposal', () => {
  const jobs = new Jobs({ ready: true, _commits: { epoch: 0 }, saves: { replacing: true } });
  jobs.add(() => assert.fail('obsolete'), { valid: () => false });
  jobs.add(() => jobs.dispose());
  jobs.run({ deterministic: true });
  assert.equal(jobs.pending, 0);
});

test('an exception reporting the frame cannot lose rollback jobs or lock the queue', async () => {
  const e = { ready: true, _commits: { epoch: 0 }, saves: { replacing: true },
    _runtime: { workBudget: { frame() { throw Error('frame observer failed'); } } } };
  const jobs = new Jobs(e);
  const result = jobs.add(() => 7, { valid: () => !e.saves.replacing });
  assert.throws(() => jobs.run(), /frame observer failed/);
  assert.equal(jobs.pending, 1);
  e.saves.replacing = false;
  e._runtime.workBudget = null;
  jobs.run({ deterministic: true });
  assert.equal(await result, 7);
});

function fixture() {
  const callbacks = new Set(), life = new AbortController(), uploaded = [], compiled = [];
  const e = { ready: true, signal: life.signal, _runtime: {}, renderer: { initTexture: t => uploaded.push(t.name) },
    camera: new T.PerspectiveCamera(), onFrame(fn) { callbacks.add(fn); return { remove: () => callbacks.delete(fn) }; } };
  e.mod = new Points(e);
  e.page = { _sync() {} };
  defineHoldStacks(e);
  const prep = new Prepare(e);
  prep._compile = async o => compiled.push(o.name);
  const chunk = id => {
    const t = new T.Texture(); t.name = id;
    const mesh = new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial({ map: t })); mesh.name = id; return mesh;
  };
  const tick = async () => { for (const fn of [...callbacks]) fn(); await new Promise(resolve => setImmediate(resolve)); };
  return { prep, e, life, uploaded, compiled, callbacks, chunk, tick };
}

test('preparing chunks submits bounded batches, including geometry with shared materials', async () => {
  const { prep, uploaded, compiled, callbacks, chunk, tick } = fixture();
  const roots = ['one','two','three'].map(chunk);
  roots[2].material = roots[0].material;
  const p = prep.batch(roots, { perFrame: 2 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(compiled, ['one','two']);
  assert.deepEqual(uploaded, ['one','two']);
  await tick();
  await p;
  assert.deepEqual(compiled, ['one','two','three']);
  assert.equal(callbacks.size, 0);
  assert.ok(roots.every(o => !o.parent));
  assert.equal(prep.run(roots[2]), null, 'default single-item cache still works');
});

test('preparation validates all roots before starting, rejects upload errors, and releases frame waits', async () => {
  const { prep, e, life, compiled, callbacks, chunk } = fixture();
  await assert.rejects(prep.batch([chunk('a'), {}], { perFrame: 1 }), /Object3D/);
  await assert.rejects(prep.batch([chunk('a')], { perFrame: 0 }), /perFrame/);
  assert.equal(compiled.length, 0);
  const halt = e.mod.get('halt'), before = halt._watchers.size;
  const abort = new AbortController();
  const p = prep.batch([chunk('a'), chunk('b')], { perFrame: 1, signal: abort.signal });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(callbacks.size, 1);
  abort.abort();
  await assert.rejects(p, { name: 'AbortError' });
  assert.equal(callbacks.size, 0);
  assert.deepEqual(compiled, ['a']);
  assert.equal(halt._watchers.size, before);
  e.renderer.initTexture = () => { throw Error('upload failed'); };
  await assert.rejects(prep.batch([chunk('c')]), /upload failed/);
  e.renderer.initTexture = () => {};
  const next = prep.batch([chunk('d'), chunk('e')]);
  await new Promise(resolve => setImmediate(resolve));
  life.abort();
  await assert.rejects(next, { name: 'AbortError' });
  assert.equal(callbacks.size, 0);
  assert.equal(halt._watchers.size, before);
});

test('a tool halt while waiting between chunks drains the queue without a manual frame', async () => {
  const { prep, e, chunk, callbacks, compiled } = fixture();
  const halt = e.mod.get('halt'), before = halt._watchers.size;
  const pending = prep.batch(['a', 'b', 'c'].map(chunk));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(compiled, ['a']);
  assert.equal(callbacks.size, 1);
  halt.take({ owner: 'inspection', value: true });
  await pending;
  assert.deepEqual(compiled, ['a', 'b', 'c']);
  assert.equal(callbacks.size, 0);
  assert.equal(halt._watchers.size, before);
});

test('headless, halted and startup calls do not wait for an undriven animation loop', async () => {
  for (const mode of ['headless', 'halted', 'loading']) {
    const { prep, e, chunk, compiled, callbacks } = fixture();
    e._runtime[mode] = true;
    if (mode === 'loading') e.ready = false;
    await prep.batch([chunk('a'), chunk('b')]);
    assert.equal(compiled.length, e.ready ? 2 : 0);
    assert.equal(callbacks.size, 0);
  }
});

test('stream build, upload, attachment and release remain identifiable without enabling profiling', async () => {
  const steps = [], engine = {
    _runtime: {}, jobs: { add(fn, opts) { steps.push({ fn, opts }); return Promise.resolve(); } },
    gfx: { prepareStep: () => Promise.resolve() },
  };
  const stream = new Stream(engine);
  const handle = stream.add({ position: [15, 0, -3], build: async () => ({}) });
  stream._build(handle, 0);
  await steps[0].fn();
  await steps[1].fn();
  await steps[2].fn();
  stream._leave(handle);
  assert.deepEqual(steps.map(s => s.opts.label), ['stream:15,-3', 'stream:15,-3 prepare', 'stream:15,-3 attach', 'stream:15,-3 release']);
  assert.equal(steps[3].opts.release, true);
  assert.equal(engine._prof, undefined);
});

test('job step attribution is bounded and follows profiling, object estimates respect visibility, layers and draw range', async () => {
  const e = { ready: false, _commits: { epoch: 1 }, _prof: { frame: 3 }, renderer: {}, scene: new T.Scene(), camera: new T.PerspectiveCamera() };
  const jobs = new Jobs(e);
  const run = async label => { const p = jobs.add(() => 4, { label }); jobs.run({ deterministic: true }); assert.equal(await p, 4); };
  for (let i = 0; i < 80; i++) await run('build:' + i);
  const geo = new T.BoxGeometry(); geo.setDrawRange(0, 12);
  const mesh = new T.InstancedMesh(geo, new T.MeshBasicMaterial(), 3);
  mesh.name = 'wheat';
  const hidden = mesh.clone(); hidden.visible = false;
  const offLayer = mesh.clone(); offLayer.layers.set(1);
  e.scene.add(hidden, offLayer, mesh);
  const report = tools.sceneWork(e, 100);
  assert.equal(report.jobs.length, 64);
  assert.ok(report.jobs.every(j => j.ms >= 0 && j.frame === 3 && Number(j.label.split(':')[1]) >= 16));
  assert.equal(report.objects.length, 1);
  assert.equal(report.objects[0].name, 'wheat');
  assert.equal(report.objects[0].triangles, 12);
  report.jobs[0].label = 'changed';
  assert.ok(!tools.sceneWork(e, 3).jobs.some(j => j.label === 'changed'));
  e._prof = null;
  await run('ignored');
  assert.equal(tools.sceneWork(e, 1).jobs, null);
});

test('busy prepares charge synchronous collection once, without waiting on a frame or billing async time', async t => {
  const { e, prep, chunk } = fixture();
  delete prep._compile;
  let clock = 100, upload = 0;
  t.mock.method(performance, 'now', () => clock);
  Object.assign(e, { _looping: true, time: {}, _commits: { epoch: 1 } });
  e.page.visible = true;
  e._runtime.budget = { cost: { add(name, ms) { assert.equal(name, 'upload'); upload += ms; } } };
  const jobs = e.jobs = new Jobs(e);
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  e.renderer.compileAsync = o => {
    clock += o.name === 'a' ? 1 : 4;
    return (o.name === 'a' ? first : second).promise;
  };
  const a = prep.run(chunk('a')), b = prep.run(chunk('b'));
  clock += 77;
  first.resolve();
  await a;
  clock += 90;
  second.resolve();
  await b;
  assert.equal(upload, 5);
  assert.equal(prep.chainedCount, 1);
  assert.equal(prep.chainedMs, 4);
  const steps = [];
  jobs.add(() => steps.push('first'));
  jobs.add(() => steps.push('second'));
  jobs.run();
  assert.deepEqual(steps, ['first']);
  clock += 17;
  jobs.run();
  assert.deepEqual(steps, ['first', 'second']);
  for (let i = 0; i < 3; i++) {
    await Promise.all([prep.run(chunk('x')), prep.run(chunk('y'))]);
    jobs.add(() => steps.push('build'));
    jobs.add(() => steps.push('release'), { release: true });
    jobs.run();
    assert.deepEqual(steps.slice(-2), ['release', 'build'], 'continual prepares and releases cannot starve builds');
  }
  jobs.add(() => steps.push('build'));
  jobs.add(() => steps.push('expensive'), { release: true, cost: Infinity });
  await Promise.all([prep.run(chunk('x')), prep.run(chunk('y'))]);
  jobs.run();
  assert.equal(steps.at(-1), 'expensive', 'release can still consume the slice itself');
  jobs.run();
  assert.equal(steps.at(-1), 'build');
  for (const mode of ['idle', 'deterministic', 'halted', 'headless', 'closed']) {
    const c = prep.run(chunk('c')), d = prep.run(chunk('d'));
    e._runtime[mode] = true;
    if (mode === 'closed') jobs.dispose();
    await Promise.all([c, d]);
    if (mode === 'idle') jobs.run();
    if (mode === 'deterministic') {
      jobs.add(() => {});
      jobs.add(() => {});
      jobs.run({ deterministic: true });
      assert.equal(jobs.pending, 0);
    }
    assert.equal(jobs._prepareMs, 0, mode);
    delete e._runtime[mode];
  }
});

test('cancelled work cannot use the build floor while prepares and releases keep arriving', t => {
  let clock = 100;
  t.mock.method(performance, 'now', () => clock);
  for (const invalid of [{ valid: () => false }, { signal: AbortSignal.abort() }]) {
    const jobs = new Jobs({ _looping: true, ready: true, _commits: { epoch: 0 }, page: { visible: true }, time: {} });
    let builds = 0, releases = 0;
    jobs.add(() => builds++);
    for (let i = 0; i < 100; i++) {
      clock += 17;
      jobs.add(() => releases++, { release: true });
      jobs.add(() => assert.fail('cancelled job ran'), { priority: 1, ...invalid });
      jobs._chargePrepare(8);
      jobs.run();
    }
    assert.deepEqual([builds, releases, jobs.pending], [1, 100, 0]);
  }
});

test('cancelled releases cannot take the only release slot on every busy frame', t => {
  let clock = 100;
  t.mock.method(performance, 'now', () => clock);
  for (const invalid of [{ valid: () => false }, { signal: AbortSignal.abort() }]) {
    for (const debt of [0, 8]) {
      const jobs = new Jobs({ _looping: true, ready: true, _commits: { epoch: 0 }, page: { visible: true }, time: {} });
      let builds = 0, releases = 0;
      jobs.add(() => releases++, { release: true });
      for (let i = 0; i < 100; i++) {
        clock += 17;
        jobs.add(() => assert.fail('cancelled release ran'), { release: true, priority: 1, ...invalid });
        jobs.add(() => builds++, { cost: debt ? 0 : Infinity });
        jobs._chargePrepare(debt);
        jobs.run();
      }
      assert.deepEqual([builds, releases, jobs.pending], [100, 1, 0]);
    }
  }
});
