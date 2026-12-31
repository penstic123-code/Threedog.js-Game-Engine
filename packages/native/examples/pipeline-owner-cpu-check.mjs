// Exercise r188's cache and readiness gate. The compiler is a CPU-only fixture.
import '../src/register.js';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const stub = 'data:text/javascript,' + encodeURIComponent(`
  export const native = {}, isDeviceLost = error => !!error.lost;
`);
const addon = new URL('../src/addon.js', import.meta.url).href;
const hooks = registerHooks({ resolve(id, ctx, next) {
  if (id.endsWith('/addon.js') && new URL(id, ctx.parentURL).href === addon) return { shortCircuit: true, url: stub };
  return next(id, ctx);
} });
const { default: NativeBackend } = await import('../src/NativeBackend.js').finally(() => hooks.deregister());
const { native } = await import(stub);
const T = await import('three/webgpu');
const { default: Renderer } = await import('three/src/renderers/common/Renderer.js');
const { default: Pipelines } = await import('three/src/renderers/common/Pipelines.js');

function fixture(deferred = false) {
  const backend = new NativeBackend(), gate = Promise.withResolvers(), releases = [];
  native.release = id => releases.push(id);
  native.createShader = () => { if (!deferred) throw Error('fixture compiler'); return 11; };
  native.createPipelineAsync = () => gate.promise;
  backend.needsRenderUpdate = () => false;
  backend.getRenderCacheKey = () => 'one program';
  if (deferred) backend.createRenderPipeline = (ro, promises) => {
    const data = backend._attachCompileScope(ro.pipeline, backend._compileScope);
    backend._submitPipeline(ro.pipeline, data, ro, {}, promises, backend._compileScope);
  };
  const info = { createProgram() {} }, nodes = { needsRefresh: () => 0 };
  const pipelines = new Pipelines(backend, nodes, info);
  backend._trackRenderPipelines(pipelines);
  const make = name => {
    const material = new T.MeshBasicMaterial({ name });
    return { object: new T.Mesh(new T.PlaneGeometry(), material), material,
      getNodeBuilderState: () => ({ vertexShader: 'vs', fragmentShader: 'fs' }) };
  };
  const candidate = make('candidate'), a = make('live A'), b = make('live B');
  const draw = (ro, scope = null) => {
    const renderer = { _currentRenderBundle: null, _objects: { get: () => ro }, _nodes: nodes, _pipelines: pipelines, backend, info };
    backend._compileScope = scope;
    try { Renderer.prototype._renderObjectDirect.call(renderer, ro.object, ro.material, null, null, null, null, null, null); }
    finally { backend._compileScope = null; }
  };
  const compile = (ro, scope = null) => {
    backend._compileScope = scope;
    const promises = [];
    try { pipelines.getForRender(ro, promises); }
    finally { backend._compileScope = null; }
    return promises;
  };
  const owners = () => backend.shaderFaults.map(e => e.renderObject.material.name);
  return { backend, pipelines, gate, releases, candidate, a, b, draw, compile, owners };
}

test('a failed candidate reused by live materials reaches the fault exit once per material', () => {
  const { backend, candidate, a, b, draw, owners } = fixture();
  const first = backend.createCompileScope(), second = backend.createCompileScope();
  draw(candidate, first);
  draw(a, second);
  assert.equal(backend.verifyScopePipelines(first).reason, 'compile-fault');
  assert.equal(backend.verifyScopePipelines(second).reason, 'compile-fault');
  assert.deepEqual(owners(), []);
  draw(a); draw(b); draw(a);
  assert.equal(a.pipeline, candidate.pipeline);
  assert.deepEqual(owners(), ['live A', 'live B']);
});

test('live failures remain isolated from a later verification scope', () => {
  const { backend, candidate, a, b, draw, owners } = fixture();
  draw(a); draw(b); draw(a);
  assert.deepEqual(owners(), ['live A', 'live B']);
  const scope = backend.createCompileScope();
  draw(candidate, scope);
  assert.equal(backend.verifyScopePipelines(scope).reason, 'compile-fault');
  assert.deepEqual(owners(), ['live A', 'live B']);
});

test('pending reuse waits for the same compiler and attributes each live material', async () => {
  const { backend, candidate, a, b, draw, compile, owners, gate } = fixture(true);
  const first = backend.createCompileScope(), second = backend.createCompileScope();
  const [pending] = compile(candidate, first);
  draw(candidate, second); draw(candidate, second);
  draw(a); draw(a);
  const shared = compile(b);
  const data = backend.get(a.pipeline);
  assert.equal(backend.pipelineWork.requested, 1);
  gate.reject(Error('async failure'));
  await pending;
  assert.deepEqual(shared, [pending]);
  assert.equal(backend.pipelineWork.failed, 1);
  assert.equal(backend.pipelineWork.published, 0);
  assert.equal(data.pendingOwners, null);
  assert.equal(second.promises.length, 1);
  for (const scope of [first, second]) {
    await scope.waitAll();
    assert.equal(backend.verifyScopePipelines(scope).reason, 'compile-fault');
  }
  assert.deepEqual(owners(), ['live A', 'live B']);
  draw(b);
  assert.deepEqual(owners(), ['live A', 'live B']);
});

test('view invalidation only counts attempted draws, never queued prewarming', async () => {
  const { backend, pipelines, candidate, a, b, compile, draw, gate } = fixture(true);
  const [ready] = compile(candidate, backend.createCompileScope());
  compile(a);
  // Failed fast-path PSO comparisons look up the same draw again in Three.
  pipelines.updateForRender(a);
  assert.equal(backend.unreadyDraws, 0);
  draw(a);
  assert.equal(backend.unreadyDraws, 1);
  draw(b);
  assert.equal(backend.unreadyDraws, 2);
  gate.resolve(25);
  await ready;
  compile(b);
  assert.equal(backend.unreadyDraws, 2);
});

test('a reused ready pipeline counts toward verification without another compile', async () => {
  const { backend, candidate, a, draw, compile, owners, gate } = fixture(true);
  const [pending] = compile(a);
  draw(a);
  gate.resolve(25);
  await pending;
  assert.equal(backend.get(a.pipeline).pendingOwners, null);
  const scope = backend.createCompileScope();
  assert.deepEqual(compile(candidate, scope), []);
  assert.ok(backend.verifyScopePipelines(scope, { requirePipelines: true }).ok);
  assert.equal(backend.pipelineWork.requested, 1);
  assert.equal(backend.pipelineWork.published, 1);
  assert.deepEqual(owners(), []);
});

test('a retired pending pipeline releases its late result without reporting', async () => {
  const { backend, candidate, a, draw, compile, owners, gate, releases } = fixture(true);
  const [pending] = compile(candidate, backend.createCompileScope());
  draw(a);
  const data = backend.get(candidate.pipeline);
  backend.destroyPipeline(candidate.pipeline);
  assert.equal(data.pendingOwners, null);
  gate.resolve(31);
  await pending;
  assert.deepEqual(releases, [31]);
  assert.equal(backend.pipelineWork.discarded, 1);
  assert.equal(backend.pipelineWork.published, 0);
  assert.equal(backend.has(candidate.pipeline), false);
  assert.deepEqual(owners(), []);
});

test('backend teardown drops waiters before a shared request fails', async () => {
  const { backend, a, b, draw, compile, owners, gate } = fixture(true);
  const [pending] = compile(a);
  draw(b);
  const data = backend.get(a.pipeline);
  assert.equal(data.pendingOwners.size, 2);
  backend.dispose();
  assert.equal(data.pendingOwners, null);
  assert.equal(backend._pendingPipelines.size, 0);
  gate.reject(Error('obsolete failure'));
  await pending;
  assert.deepEqual(owners(), []);
});

test('pending candidate-only failure stays local to every verification', async () => {
  const { backend, candidate, b, draw, compile, owners, gate } = fixture(true);
  const first = backend.createCompileScope(), second = backend.createCompileScope();
  const [pending] = compile(candidate, first);
  draw(b, second);
  gate.reject(Error('verification only'));
  await pending;
  for (const scope of [first, second]) {
    assert.equal(backend.verifyScopePipelines(scope).reason, 'compile-fault');
  }
  assert.equal(backend.get(candidate.pipeline).waitScopes.size, 0);
  assert.deepEqual(owners(), []);
});

test('device loss propagates to every pending scope without a shader fallback', async () => {
  const { backend, candidate, a, draw, compile, owners, gate } = fixture(true);
  const first = backend.createCompileScope(), second = backend.createCompileScope();
  const [pending] = compile(candidate, first);
  draw(candidate, second); draw(a);
  const lost = Object.assign(Error('device lost'), { lost: true });
  gate.reject(lost);
  await assert.rejects(pending, lost);
  for (const scope of [first, second]) {
    await assert.rejects(scope.waitAll(), lost);
    scope.release();
  }
  assert.deepEqual(owners(), []);
});

test('direct uploads count accepted bytes, not excess source capacity or failed writes', () => {
  const backend = new NativeBackend();
  backend.renderer = {};
  backend._sync = () => {};
  const texture = { isCompressedTexture: true, mipmaps: [
    { width: 8, height: 8, data: new Uint8Array(1024) }, { width: 4, height: 4, data: new Uint8Array(128) }
  ] };
  native.writeTexture = (_, width) => width === 8 ? 64 : 16;
  backend.updateTexture(texture);
  assert.equal(backend.textureUploadBytes, 80);
  native.writeTexture = () => { throw Error('write failure'); };
  assert.throws(() => backend.updateTexture(texture), /write failure/);
  assert.equal(backend.textureUploadBytes, 80);
  native.writeTexture = () => {};
  backend.updateTexture(texture);
  assert.equal(backend.textureUploadBytes, null, 'old plugin has no byte evidence');
});
