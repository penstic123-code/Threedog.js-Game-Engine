// Exercise Three's real compute() with CPU-only substitutes at the addon boundary.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import '../src/register.js';

const addon = new URL('../src/addon.js', import.meta.url).href;
const stub = 'data:text/javascript,export const native={},isDeviceLost=()=>false';
const hooks = registerHooks({ resolve(spec, ctx, next) {
  if (spec.endsWith('/addon.js') && new URL(spec, ctx.parentURL).href === addon)
    return { shortCircuit: true, url: stub };
  return next(spec, ctx);
} });
const [{ default: Backend }, { default: Renderer }, { native }] = await Promise.all([
  import('../src/NativeBackend.js'), import('../src/NativeRenderer.js'), import(stub),
]).finally(() => hooks.deregister());

let depth = 1, inspected = 0, rejected = false, aborted = 0, completed = 0, restored = 0;
native.beginNode = () => ++depth;
native.debugMarker = () => {};
native.abortNode = token => { assert.equal(depth, token); --depth; ++aborted; };
native.endNode = () => { --depth; ++completed; };
native.executeStream = () => { if (rejected) throw Error('decoder'); };
native.writeBuffer = (id, start, bytes) => { assert.deepEqual([id, start, ...bytes], [5, 0, 77]); ++restored; };
const backend = new Backend();
// This CPU-only decoder fixture specifically aborts a *queued* write.
// Debug single stepping would flush it before the injected failure.
backend._stream.step = false;
backend._passDepth = 1;
backend._pipelineForUse = () => 123;
const frame = { renderId: 42 };
const info = {
  calls: 0, frame: 1, compute: { calls: 0, frameCalls: 0 }, _calls: ['outer'],
  beginCompute(node) { this._calls.push({ computeNode: node }); },
  finishCompute() { this._calls.pop(); },
};
const renderer = backend.renderer = {
  backend, info, _initialized: true, _animation: { start() {} },
  _nodes: { nodeFrame: frame, updateBeforeForCompute() {}, updateForCompute() {}, updateAfterForCompute() {} },
  _bindings: { updateForCompute() {}, getForCompute() { return []; } },
  _pipelines: { has() { return false; }, getForCompute() { return {}; } },
  inspector: { beginCompute() { ++inspected; }, finishCompute() { --inspected; } },
  _updateDispatchSize() {},
};
const run = (onInitFunction = null) => Renderer.prototype.compute.call(renderer, {
  isComputeNode: true, id: 1, dispatchSize: [1, 1, 1], addEventListener() {}, onInitFunction,
});
function balanced() {
  assert.deepEqual([depth, inspected, frame.renderId, backend._passDepth, backend._stream.pos], [1, 0, 42, 1, 0]);
  assert.deepEqual(info._calls, ['outer']);
}
assert.throws(() => run(() => {
  backend._stream.uniform(5, Uint8Array.of(77), { id: 5, uniformCapacity: 1 });
  backend._stream.dispatch(123, 1, 1, 1, 0, [], 0);
  throw Error('init');
}), /init/);
balanced();
assert.equal(restored, 1);
rejected = true;
assert.throws(() => run(), /decoder/);
balanced();
rejected = false;
run(() => {
  assert.throws(() => run(() => { throw Error('inner'); }), /inner/);
  assert.deepEqual([depth, inspected, info._calls.length], [2, 1, 2]);
});
balanced();
assert.deepEqual([aborted, completed], [3, 1]);
delete native.abortNode;
native.beginNode = () => { ++depth; };
assert.throws(() => run(() => { throw Error('old'); }), /old/);
balanced();
run();
balanced();
console.log('Compute recovery CPU checks passed');
