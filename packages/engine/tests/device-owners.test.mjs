import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Mesh, Scene, NodeMaterial, WGSLNodeBuilder } from 'three/webgpu';
import { sceneVisitor } from '../core/scene/sceneDelta.js';
import { threePatches } from '../core/scene/threePatches.js';
import { nameShaderErrors, watchGpuMemory, watchPipelineBuilds } from '../render/shaderErrors.js';
import { programCount, watchNodePrograms } from '../render/backend.js';
import { dressNodeTwins } from '../render/patches.js';

function borrowHooks(r, signal) {
  watchNodePrograms(r, signal);
  dressNodeTwins(r, signal);
}

for (const first of [0, 1]) test('borrowed renderer releases debug and library hooks on last exit ' + first, () => {
  let calls = 0;
  const before = () => calls++;
  const proto = { fromMaterial(m) { assert.equal(this, r.library); return m; } };
  const r = { debug: { onNodeBuilderCreated: before }, library: Object.create(proto) };
  const owners = [new AbortController(), new AbortController()];
  for (const o of owners) borrowHooks(r, o.signal);
  const installed = r.debug.onNodeBuilderCreated;
  owners[first].abort();
  assert.notEqual(installed, before);
  assert.equal(r.debug.onNodeBuilderCreated, installed);
  installed({}, {});
  assert.equal(programCount(r), 1);
  const m = {};
  assert.equal(r.library.fromMaterial(m), m);
  owners[1 - first].abort();
  assert.equal(Object.hasOwn(r.library, 'fromMaterial'), false);
  assert.equal(r.debug.onNodeBuilderCreated, before);
  borrowHooks(r, owners[first].signal);
  assert.equal(r.debug.onNodeBuilderCreated, before);
  installed({}, {}); // a wrapper retained by the application only calls its own hook
  assert.equal(calls, 2);
  assert.notEqual(programCount(r), 2);
});

test('later game hooks win and a second engine can attach to them', () => {
  const r = { debug: { onNodeBuilderCreated: null }, library: { fromMaterial: m => m } };
  const first = new AbortController(), second = new AbortController();
  borrowHooks(r, first.signal);
  const old = r.debug.onNodeBuilderCreated;
  const game = r.debug.onNodeBuilderCreated = (...a) => old(...a);
  const from = r.library.fromMaterial = m => m;
  first.abort();
  assert.equal(r.debug.onNodeBuilderCreated, game);
  assert.equal(r.library.fromMaterial, from);
  borrowHooks(r, second.signal);
  assert.notEqual(r.library.fromMaterial, from);
  r.debug.onNodeBuilderCreated({}, {});
  assert.equal(programCount(r), 1);
  second.abort();
  assert.equal(r.debug.onNodeBuilderCreated, game);
  assert.equal(r.library.fromMaterial, from);
});

function makeDevice() {
  return Object.assign(new EventTarget(), {
    scopes: 0,
    pushErrorScope() { this.scopes++; },
    async popErrorScope() { return { message: 'test failure' }; },
    createRenderPipeline() { return 42; },
  });
}

for (const first of [0, 1]) test('one pipeline scope until last owner exits, first exit ' + first, async t => {
  const device = makeDevice(), create = device.createRenderPipeline, hits = [];
  const logs = t.mock.method(console, 'error', () => {});
  const owners = [new AbortController(), new AbortController()];
  for (const [i, { signal }] of owners.entries()) {
    const r = { backend: { device } };
    nameShaderErrors(r, id => { hits.push([i, id]); return 'handled'; }, signal);
    watchPipelineBuilds(r, signal);
    watchPipelineBuilds(r, signal);
  }
  const wrapper = device.createRenderPipeline;
  owners[first].abort();
  assert.equal(device.createRenderPipeline, wrapper);
  assert.equal(device.createRenderPipeline({ label: 'renderPipeline_test_17' }), 42);
  await Promise.resolve();
  assert.equal(device.scopes, 1);
  assert.deepEqual(hits, [[1 - first, 17]]);
  assert.equal(logs.mock.callCount(), 1);
  device.createRenderPipeline({ label: 'renderPipeline_test_18' });
  owners[1 - first].abort();
  await Promise.resolve();
  assert.equal(logs.mock.callCount(), 1);
  assert.equal(device.createRenderPipeline, create);
  watchPipelineBuilds({ backend: { device } }, owners[first].signal);
  assert.equal(device.createRenderPipeline, create);
});

test('WebGPU material diagnostics leave other pipelines in the caller’s error scope', async t => {
  const stack = [], hits = [], owner = new AbortController();
  t.after(() => owner.abort());
  const logs = t.mock.method(console, 'error', () => {});
  const device = {
    pushErrorScope(filter) { stack.push({ filter, error: null }); },
    async popErrorScope() { return stack.pop().error; },
    createRenderPipeline(desc) {
      const scope = stack.findLast(s => s.filter === 'internal');
      scope.error = { message: 'driver error' };
      return desc;
    },
  };
  const renderer = { backend: { device } };
  nameShaderErrors(renderer, id => { hits.push(id); return 'held'; }, owner.signal);
  watchPipelineBuilds(renderer, owner.signal);
  for (const desc of [{}, { label: 'game-picking' }, { label: 'mipmap-rgba8unorm-2d' }]) {
    device.pushErrorScope('internal');
    assert.equal(device.createRenderPipeline(desc), desc);
    assert.equal((await device.popErrorScope())?.message, 'driver error');
  }
  assert.equal(logs.mock.callCount(), 0);
  device.pushErrorScope('internal');
  const material = { label: 'renderPipeline_Shared_Material_17' };
  device.createRenderPipeline(material);
  material.label = '';
  assert.equal(await device.popErrorScope(), null);
  assert.deepEqual(hits, [17]);
  assert.equal(logs.mock.callCount(), 1);
  assert.equal(stack.length, 0);
});

test('memory reports survive first exit and stop after last exit, devices are independent', t => {
  const before = globalThis.GPUOutOfMemoryError;
  globalThis.GPUOutOfMemoryError = class extends Error {};
  t.after(() => {
    if (before) globalThis.GPUOutOfMemoryError = before;
    else delete globalThis.GPUOutOfMemoryError;
  });
  const logs = t.mock.method(console, 'error', () => {});
  const devices = [makeDevice(), makeDevice()], hits = [];
  const owners = [0, 0, 1].map((index, i) => {
    const owner = new AbortController();
    watchGpuMemory({ backend: { device: devices[index] } }, () => hits.push(i), owner.signal);
    return owner;
  });
  const raise = d => d.dispatchEvent(Object.assign(new Event('uncapturederror'), { error: new GPUOutOfMemoryError() }));
  owners[0].abort();
  raise(devices[0]); raise(devices[0]); raise(devices[1]);
  assert.deepEqual(hits, [1, 2]);
  assert.equal(logs.mock.callCount(), 2);
  owners.forEach(o => o.abort());
  const later = new AbortController();
  watchGpuMemory({ backend: { device: devices[0] } }, () => hits.push(3), later.signal);
  later.abort();
  raise(devices[0]);
  assert.deepEqual(hits, [1, 2]);
});

test('module re-evaluation respects disabled scene hooks on new Three objects', async () => {
  const visit = fn => fn(new Scene(), { enter() {} }).remove();
  visit(sceneVisitor);
  const accessor = () => Object.getOwnPropertyDescriptor(new Mesh(), 'material').get;
  assert.equal(typeof accessor(), 'function');
  threePatches.off('mesh-material-accessor');
  threePatches.off('scene-add-hook');
  threePatches.off('shadow-accessors');
  const add = Scene.prototype.add;
  const depth = Object.getOwnPropertyDescriptor(Mesh.prototype, 'customDepthMaterial');
  assert.equal(accessor(), undefined);
  const again = await import('../core/scene/sceneDelta.js?reload=1');
  await import('../render/patches.js?reload=1');
  visit(again.sceneVisitor);
  assert.equal(accessor(), undefined);
  assert.equal(Scene.prototype.add, add);
  assert.deepEqual(Object.getOwnPropertyDescriptor(Mesh.prototype, 'customDepthMaterial'), depth);
});

test('reloading shader modules does not reinstall disabled prototype methods', async () => {
  await import('../render/fx/compareLevel.tsl.js');
  threePatches.off('node-setup-position');
  threePatches.off('compare-sample-level');
  const position = NodeMaterial.prototype.setupPosition;
  const compare = WGSLNodeBuilder.prototype.generateTextureCompare;
  await import('../render/fx/patchNodes.tsl.js?reload=1');
  await import('../render/fx/compareLevel.tsl.js?reload=1');
  assert.equal(NodeMaterial.prototype.setupPosition, position);
  assert.equal(WGSLNodeBuilder.prototype.generateTextureCompare, compare);
});
