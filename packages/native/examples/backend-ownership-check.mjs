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
