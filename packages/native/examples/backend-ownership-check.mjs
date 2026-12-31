// Inject failures at resource ownership boundaries. No GPU or native addon.
import { test } from 'node:test';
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
const [{ default: Backend }, { native }] = await Promise.all([
  import('../src/NativeBackend.js'), import(stub),
]).finally(() => hooks.deregister());

function fixture() {
  const backend = new Backend();
  backend.renderer = { currentSamples: 4, reversedDepthBuffer: true };
  const live = new Set();
  let id = 0, failAt = 0;
  native.createTexture = () => {
    if (++id === failAt) throw Error('allocation failed');
    live.add(id);
    return id;
  };
  native.release = id => assert.ok(live.delete(id), 'duplicate release: ' + id);
  return { backend, live, fail: n => { failAt = id + n; } };
}

for (const failAt of [1, 2, 3]) {
  test('resize failure at attachment ' + failAt + ' leaves no stale or partial framebuffer', () => {
    const { backend: b, live, fail } = fixture();
    const ctx = { textures: null, depth: true, width: 16, height: 16 };
    b._target(ctx);
    assert.equal(live.size, 3);
    fail(failAt);
    assert.throws(() => b._target({ ...ctx, width: 24 }), /allocation failed/);
    if (b._frame) assert.ok(live.has(b._frame.color) && live.has(b._frame.msaaColor) && live.has(b._frame.depth));
    assert.equal(live.size, b._frame ? 3 : 0);
    b._target(ctx);
    assert.equal(live.size, 3);
    b.dispose();
    assert.equal(live.size, 0);
  });
}

test('one failed poll does not orphan healthy readbacks or halt cleanup', async () => {
  const { backend: b } = fixture();
  const a = { array: new Uint32Array(1) };
  b.get(a).id = 1;
  let next = 0;
  const cancelled = [];
  native.readBufferAsync = () => ++next;
  native.cancelReadback = id => { cancelled.push(id); if (id === 2) throw Error('expired'); };
  native.readbackPoll = (id, out) => {
    if (id === 1 || id === 2) throw Error('map failed');
    if (id === 4) return false;
    out[0] = id;
    return true;
  };
  const results = Promise.allSettled(Array.from({ length: 4 }, () => b.readBufferAsync(a)));
  try { b._pollReadbacks(); } finally { native.cancelReadback = id => cancelled.push(id); b.dispose(); }
  const [failed, expired, good, stopped] = await results;
  assert.match(failed.reason.message, /map failed/);
  assert.match(expired.reason.message, /map failed/);
  assert.equal(new Uint8Array(good.value)[0],3);
  assert.equal(stopped.reason.code,'native-readback-disposed');
  assert.deepEqual(cancelled,[1,2,4]);
});

test('an expired ticket during teardown cannot interrupt remaining cleanup', async () => {
  const { backend: b, live } = fixture();
  b._target({ textures: null, depth: true, width: 12, height: 12 });
  const a = { array: new Uint32Array(1) };
  b.get(a).id = 1;
  let next = 0;
  native.readBufferAsync = () => ++next;
  native.cancelReadback = id => { if (id === 1) throw Error('expired'); };
  const results = Promise.allSettled([b.readBufferAsync(a), b.readBufferAsync(a)]);
  b.dispose();
  assert.equal(live.size, 0);
  for (const r of await results) assert.equal(r.reason.code, 'native-readback-disposed');
});

// Only the native decoder is stubbed. r188 commits its value cache and
// clears dirty ranges before the native stream can reject a later suffix.
const { default: NodeUniformsGroup } = await import('three/src/renderers/common/nodes/NodeUniformsGroup.js');
const { default: NodeUniformBuffer } = await import('three/src/renderers/common/nodes/NodeUniformBuffer.js');
const { default: NodeManager } = await import('three/src/renderers/common/nodes/NodeManager.js');
const { NumberNodeUniform } = await import('three/src/renderers/common/nodes/NodeUniform.js');

function uniformFixture() {
  const b = new Backend(), stream = b._stream, live = new Map(), repairs = [];
  let next = 0;
  native.createBuffer = bytes => { live.set(++next, new Uint8Array(bytes)); return next; };
  native.release = id => { assert.ok(live.delete(id)); next = id - 1; };
  native.writeBuffer = (id, off, data) => {
    repairs.push(id);
    live.get(id).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), off);
  };
  function group() {
    const binding = new NodeUniformsGroup('g', { shared: true, version: 0 });
    const x = { name: 'x', value: 0, type: 'float' }, y = { name: 'y', value: 0, type: 'uint' };
    binding.addUniform(new NumberNodeUniform(x));
    binding.addUniform(new NumberNodeUniform(y));
    b.createUniformBuffer(binding);
    const id = b.get(binding).id;
    return { binding, id, update(a, c) {
      x.value = a; y.value = c;
      const changed = binding.update();
      if (changed) b.updateBinding(binding);
      binding.clearUpdateRanges();
      return changed;
    }, read() {
      const bytes = live.get(id).buffer;
      return [new Float32Array(bytes)[0], new Uint32Array(bytes)[1]];
    } };
  }
  native.executeStream = native.endPass = (words, n) => {
    for (let p = 0; p < n;) {
      if (words[p++] !== 7) throw Error('bad opcode');
      const id = words[p++], bytes = words[p++];
      live.get(id).set(new Uint8Array(words.buffer, 4 * p, bytes));
      p += Math.ceil(bytes / 4);
    }
  };
  const reject = () => { stream.reserve(1); stream.u32[stream.pos++] = 77; };
  return { b, stream, group, repairs, reject, live };
}

test('a shorter buffer update preserves the prior tail after a rejected stream', () => {
  const { b, stream, reject, live } = uniformFixture();
  const source = { name: 'array', value: Uint8Array.of(1, 2, 3, 4, 5, 6, 7) };
  const binding = new NodeUniformBuffer(source, { shared: true });
  b.createUniformBuffer(binding);
  reject();
  b.updateBinding(binding);
  source.value = Uint8Array.of(8, 9, 10);
  b.updateBinding(binding);
  assert.throws(() => stream.flush(), /bad opcode/);
  assert.deepEqual([...live.get(b.get(binding).id).slice(0, 7)], [8, 9, 10, 4, 5, 6, 7]);
  b.dispose();
});

for (const end of [false, true]) test('repair final uniform snapshots after partial rejection, endPass=' + end, () => {
  const { b, stream, group, repairs, reject } = uniformFixture();
  const a = group(), c = group();
  a.update(1, 0xffffffff); c.update(2, 1); stream.flush();
  a.update(3, 0xffffffff); reject(); c.update(4, 2); a.update(5, 0xffffffff);
  // The recovery source must be the immutable encoded bytes, not a live JS buffer.
  a.binding.buffer[0] = 99;
  assert.throws(() => stream.flush(end), /bad opcode/);
  assert.equal(stream.pos, 0);
  assert.equal(c.update(4, 2), false);
  assert.deepEqual(a.read(), [5, 0xffffffff]);
  assert.deepEqual(c.read(), [4, 2]);
  assert.deepEqual(repairs.sort(), [a.id, c.id]);
  reject(); c.update(6, 2);
  assert.throws(() => stream.flush(end), /bad opcode/);
  assert.deepEqual(c.read(), [6, 2]);
  b.destroyUniformBuffer(c.binding);
  const fresh = group();
  assert.equal(c.id, fresh.id);
  reject(); assert.throws(() => stream.flush(end), /bad opcode/);
  assert.deepEqual(fresh.read(), [0, 0]);
  fresh.update(7, 9); stream.flush();
  assert.deepEqual(fresh.read(), [7, 9]);
  b.dispose();
});

test('invalid and unowned writes cannot redirect recovery or hide the rejection', () => {
  const { b, stream, group, repairs, reject } = uniformFixture();
  const a = group(), c = group();
  reject(); stream.uniform(c.id, new Uint32Array([42]));
  const p = stream.pos;
  a.update(3, 1);
  stream.u32[p + 1] = c.id;
  assert.throws(() => stream.flush(), /bad opcode/);
  assert.deepEqual(repairs, []);
  assert.equal(a.update(3, 1), true);
  stream.flush();
  assert.deepEqual(a.read(), [3, 1]);
  assert.deepEqual(c.read(), [0, 0]);
  for (const write of [undefined, () => { throw Error('repair failed'); }]) {
    native.writeBuffer = write;
    const value = write ? 6 : 5;
    reject(); assert.equal(c.update(value, 1), true);
    assert.throws(() => stream.flush(), /bad opcode/);
    assert.equal(c.update(value, 1), true);
    stream.flush();
  }
  a.update(9, 1);
  b.dispose();
  assert.equal(stream.pos, 0);
});

test('missing addon invalidates only the rejected shared group and drops pending owners', () => {
  const { b, stream, group } = uniformFixture();
  const nodes = new NodeManager({}, b);
  b.renderer = { _nodes: nodes };
  const a = group(), c = group();
  assert.equal(nodes.updateGroup(a.binding), true);
  assert.equal(nodes.updateGroup(c.binding), true);
  assert.equal(nodes.updateGroup(a.binding), false);
  a.update(3, 1);
  stream.native = null;
  assert.throws(() => stream.flush(), TypeError);
  assert.equal(nodes.updateGroup(c.binding), false);
  assert.equal(nodes.updateGroup(a.binding), true);
  assert.equal(a.update(3, 1), true);
  stream.native = native;
  stream.flush();
  assert.deepEqual(a.read(), [3, 1]);
  c.update(11, 1);
  b.dispose();
  assert.equal(stream._uniformWrites.length, 0);
});
