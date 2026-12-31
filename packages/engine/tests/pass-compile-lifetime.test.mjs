// CPU only. Exercise r188's actual attachment tracking across a loading frame.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Scene, PerspectiveCamera, OrthographicCamera, RenderTarget, HalfFloatType, ArrayCamera } from 'three/webgpu';
import RenderContexts from 'three/src/renderers/common/RenderContexts.js';
import { pass, uniform } from 'three/tsl';
import Textures from 'three/src/renderers/common/Textures.js';
import DataMap from 'three/src/renderers/common/DataMap.js';
import WebGPUUtils from 'three/src/renderers/webgpu/utils/WebGPUUtils.js';
import { Cameras } from '../core/scene/cameras.js';
import { Engine } from '../core/engine/Engine.js';
import { Stacks } from '../core/ops/stacks.js';
import { PostFX } from '../render/PostFX.js';
import { createViewSwapBus } from '../core/engine/viewSwap.js';
import { borrowCaptureContext, compileForFrame, framePassOf, registerGuide, retirePass } from '../render/passCompile.js';
import { preparePostViewSwap } from '../render/postSwap.js';

function fixture() {
  const scene = new Scene(), requests = [];
  const r = {
    reversedDepthBuffer: true, _compilationPromises: null, _precompilationState: null,
    domElement: { width: 0, height: 0 }, getSize: v => v.set(320, 180), getPixelRatio: () => 1,
    contextNode: { isContextNode: true }, _nodes: { callHashCache: new Map() },
    _createObjectPipeline() {}, _beginPreCompile() {}, _finishPreCompile() { this._precompilationState = null; },
    getRenderTarget() { return this.target ?? null; }, setRenderTarget(t) { this.target = t; },
    getActiveCubeFace() {}, getActiveMipmapLevel() {}, getMRT() {}, setMRT() {},
    compileAsync() {
      textures.updateRenderTarget(this.target, 0);
      const { textures: colors, depthTexture } = textures.get(this.target);
      const ctx = { textures: colors, depthTexture, depth: true, stencil: false };
      this._precompilationState = { item: null };
      this._finishPreCompile();
      return new Promise((resolve, reject) => {
        requests.push({ resolve, reject, format: () => utils.getCurrentDepthStencilFormat(ctx) });
      });
    },
  };
  const backend = r.backend = Object.assign(new DataMap(), {
    renderer: r, isWebGPUBackend: true,
    createTexture(t) { this.get(t).format = t.isDepthTexture ? 'depth32float' : 'rgba16float'; },
    destroyTexture(t) { this.delete(t); },
  });
  const utils = new WebGPUUtils(backend);
  const textures = new Textures(r, backend, { memory: { renderTargets: 0 }, createTexture() {}, destroyTexture() {} });
  const e = Object.assign(Object.create(Engine.prototype), {
    renderer: r, _scene: scene, _camera: new PerspectiveCamera(), host: {}, events: { emit() {} },
    _createParams: { picture: false, ao: false, autoExposure: false }, _runtime: { adopt() {} },
    gfx: { uniforms: { uTime: uniform(0) }, forgetCompiled() {} },
  });
  e._viewSwap = createViewSwapBus(e);
  e.mod = new Stacks(e);
  e.mod.define('render.upscaler', { kind: 'value', base: 'off', save: false });
  const post = e.gfx.post = new PostFX(e, { antialias: 'off' });
  post.add({ name: 'test', node: color => color });
  const original = framePassOf(r), retired = [];
  original.renderTarget.addEventListener('dispose', () => retired.push(original));
  const cameras = new Cameras(e);
  const switchRig = () => cameras._write({ rig: { camera: new OrthographicCamera() } }, { from: null }, 0);
  return { r, post, textures, utils, requests, original, retired, switchRig, start: (collect = null) => compileForFrame(r, scene, e.camera, scene, collect) };
}

test('a direct r188 compile keeps its depth across a probe draw, disposal and nested failure', () => {
  const { r, post, textures, utils } = fixture();
  const main = new PerspectiveCamera(), probes = new ArrayCamera();
  const make = w => new RenderTarget(w, 16, { type: HalfFloatType });
  const canvas = make(128), faces = make(96), scratch = make(48);
  Object.assign(r, { getClearDepth: () => 1, getClearStencil: () => 0, _callDepth: -1, getMRT: () => null });
  const contexts = r._renderContexts = new RenderContexts(r);
  // r188 increments _callDepth before looking up the target. Texture identity is not in the key.
  function submit(rt, camera) {
    const c = contexts.get(rt, null, r._callDepth + 1, camera);
    textures.updateRenderTarget(rt, 0);
    const data = textures.get(rt);
    return Object.assign(c, { textures: data.textures, depthTexture: data.depthTexture, depth: true,
      renderTarget: rt, width: rt.width, camera, activeCubeFace: 0, activeMipmapLevel: 0 });
  }
  const queued = submit(canvas, main);
  const depth = queued.depthTexture, colors = queued.textures;
  queued.activeCubeFace = 3; queued.activeMipmapLevel = 2;
  r.setRenderTarget(faces);
  const failure = Error('nested capture');
  const token = borrowCaptureContext(r, probes, () => {
    assert.ok(submit(faces, probes) === queued);
    r.setRenderTarget(scratch);
    // Nested renderer.render uses a distinct slot. It must keep its own previous target.
    r._callDepth++;
    try {
      const nested = submit(canvas, main);
      assert.ok(nested !== queued);
      borrowCaptureContext(r, probes, () => submit(scratch, probes));
      assert.ok(nested.renderTarget === canvas && queued.renderTarget === faces);
    } finally { r._callDepth--; }
    // A second capture in the same stack slot must restore its immediate caller on error.
    assert.throws(() => borrowCaptureContext(r, probes, () => {
      submit(scratch, probes);
      throw failure;
    }), e => e === failure);
    return queued.width;
  });
  scratch.dispose(); faces.dispose();
  assert.equal(utils.getCurrentDepthStencilFormat(queued), 'depth32float');
  assert.equal(token, faces.width);
  assert.deepEqual(utils.getCurrentColorFormats(queued), ['rgba16float']);
  assert.ok(queued.depthTexture === depth && queued.textures === colors && queued.renderTarget === canvas);
  assert.deepEqual([queued.width, queued.activeCubeFace, queued.activeMipmapLevel], [128, 3, 2]);
  assert.ok(queued.camera === main);
  const next = make(256);
  assert.ok(submit(next, probes) === queued && queued.renderTarget === next);
  assert.equal(utils.getCurrentDepthStencilFormat(queued), 'depth32float');
  next.dispose(); canvas.dispose(); post.dispose();
});

test('Native and WebGL never borrow r188 WebGPU capture attachments', () => {
  for (const backend of [{ isWebGPUBackend: true, isNativeBackend: true }, { isWebGLBackend: true }]) {
    const r = { backend, get _renderContexts() { assert.fail('foreign render context'); } };
    assert.equal(borrowCaptureContext(r, {}, () => 42), 42);
  }
});

test('the first orthographic rig frame can replace a pass while WebGPU is compiling its old view', async () => {
  const { r, post, requests, original, retired, switchRig, start } = fixture();
  const ready = start();
  assert.equal(requests[0].format(), 'depth32float');
  switchRig();
  assert.notEqual(framePassOf(r), original);
  assert.equal(framePassOf(r).camera.isOrthographicCamera, true);
  assert.equal(requests[0].format(), 'depth32float', 'queued Lambert pipeline must still see its depth format');
  requests[0].resolve();
  await ready;
  assert.equal(retired.length, 1);
  assert.equal(requests[0].format(), undefined);
  post.dispose();
});

test('closing the post chain waits for every reader, and a failed compile stays failed', async () => {
  const { r, post, requests, retired, start } = fixture();
  const one = start(), two = start();
  post.dispose();
  assert.equal(framePassOf(r), null);
  const failure = Error('failed pipeline');
  requests[1].reject(failure);
  await assert.rejects(two, e => e === failure);
  assert.equal(requests[0].format(), 'depth32float');
  requests[0].resolve();
  await one;
  assert.equal(retired.length, 1);
  assert.equal(requests[0].format(), undefined);
});

test('rollback keeps the original pass and a synchronous throw cannot leave a pending reader', async () => {
  const { r, post, requests, original, retired, start } = fixture();
  const p = start();
  preparePostViewSwap(post, { camera: new OrthographicCamera() }).rollback();
  requests[0].resolve();
  await p;
  assert.equal(framePassOf(r), original);
  assert.equal(retired.length, 0);
  r.compileAsync = () => { r._precompilationState = { item: null }; r._finishPreCompile(); throw Error('sync'); };
  assert.throws(start, /sync/);
  post.dispose();
  assert.equal(retired.length, 1);
});

test('a compiling guide survives its owner and rejects with the original failure', async () => {
  const { post, original, requests, start, retired } = fixture();
  const guide = pass(original.scene, original.camera);
  const registration = registerGuide(original, guide);
  let entered;
  const collecting = new Promise(resolve => { entered = resolve; });
  const ready = start(begin => {
    const result = begin();
    if (requests.length === 2) entered();
    return result;
  });
  requests[0].resolve();
  await collecting;
  registration.dispose();
  retirePass(guide);
  post.dispose();
  assert.equal(retired.length, 1, 'the main view is already done');
  assert.equal(requests[1].format(), 'depth32float');
  const failure = Error('guide failed');
  requests[1].reject(failure);
  await assert.rejects(ready, e => e === failure);
  assert.equal(requests[1].format(), undefined);
});

test('Native retains its own retirement policy even with WebGPU conventions', async () => {
  const { post, r, start, retired, requests } = fixture();
  r.backend.isNativeBackend = true;
  const ready = start();
  post.dispose();
  assert.equal(retired.length, 1);
  requests[0].resolve();
  await ready;
  assert.equal(retired.length, 1);
});
