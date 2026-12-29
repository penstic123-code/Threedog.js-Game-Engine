import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import { Prepare } from '../render/prepare.js';
import { Points } from '../core/ops/points.js';
import { defineHoldStacks } from '../core/ops/holds.js';
import { Stream } from '../core/stream/Stream.js';
import { Jobs } from '../core/threads/Jobs.js';
import * as tools from '../core/inspect/InspectPerf.js';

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
