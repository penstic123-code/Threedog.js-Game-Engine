// Verify resource lifetime, rollback and dynamic attachment release through public post handles.
import assert from 'node:assert/strict';
import { createEngine, runFrames, THREE as T } from 'threedog-native/core';
const { framePassOf } = await import('../../engine/render/passCompile.js');

const e = createEngine({ headless: true, width: 96, height: 64, saveDir: './out/post-life',
  warp: process.argv.includes('--warp'), renderProfile: 'unlit-flat', ao: true,
  quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', postBuffers: true, log: false } });
const post = e.gfx.post;
const draw = async () => {
  await runFrames(e, 1);
  return Array.from(e.renderer.readPixels().slice(0, 3));
};
let built = 0, disposed = 0, failedDisposed = 0, dynamicDisposed = 0, graphFailedDisposed = 0, soleDisposed = 0;
try {
  assert.equal(framePassOf(e.renderer), null, 'the pending driver cannot retain a local pass for startup to compile');
  e.scene.background = new T.Color(0x884422);
  await e.start();
  const initial = await draw();
  assert.ok(e.quality.scenePass);
  assert.equal(framePassOf(e.renderer), e.quality.scenePass);
  const first = post.add({ name: 'persistent', slot: 'ldr', node(c, { display, sampleOffset }) {
    built++;
    display.own({ dispose() { disposed++; } });
    return sampleOffset(0, 0);
  } });
  const before = await draw();
  const baseline = built;
  const last = post.add({ name: 'last', slot: 'final', node: (c, { tsl }) => tsl.vec4(c.bgr, c.a) });
  const swapped = await draw();
  last.remove();
  assert.deepEqual(await draw(), before);
  assert.notDeepEqual(swapped, before);
  assert.throws(() => post.add({ name: 'fault', slot: 'final', node(c, { display }) {
    display.own({ dispose() { failedDisposed++; } });
    throw Error('intentional build failure');
  } }), /intentional build failure/);
  assert.ok(!post.get('fault'));
  assert.deepEqual(await draw(), before);
  const extra = built - baseline;
  console.log({ initial, before, swapped, extra, disposed, failedDisposed });
  const middle = post.add({ name: 'middle', slot: 'hdr', params: { scale: 1 },
    node: (c, { params, tsl }) => tsl.vec4(c.rgb.mul(params.scale), c.a) });
  assert.ok(built > baseline);
  const withMiddle = built;
  middle.set({ scale: 0.2 });
  assert.ok((await draw())[0] < before[0]);
  assert.ok(built > withMiddle);
  middle.remove();
  assert.deepEqual(await draw(), before);
  const dynamic = post.add({ name: 'dynamic', slot: 'final', params: { active: 1, gain: 1 },
    needsBuffers: p => {
      if (p.active === 2) throw new Error('intentional needsBuffers failure');
      if (p.active === 3) return ['normal', 'diffuse', 'velocity', 'metalRough'];
      return p.active ? ['normal'] : [];
    },
    node(c, { p, params, display, tsl }) {
      if (params.active === 4) {
        display.own({ dispose() { graphFailedDisposed++; } });
        throw new Error('intentional graph rebuild failure');
      }
      display.own({ dispose() { dynamicDisposed++; } });
      return tsl.vec4(c.rgb.mul(p.gain), c.a);
    } });
  const attachments = () => e.quality.describe().postBuffers.requested;
  assert.deepEqual(attachments(), ['normal']);
  assert.ok(e.quality.describe().postBuffers.attachments.includes('normal'));
  const withBuffer = built;
  const beforeGain = await draw();
  const prevDynParams = dynamic.params;
  const prevDynUniform = dynamic._u?.gain;
  // 1. Uniform fast path: pixel changes, 0 rebuilds, attachments untouched.
  dynamic.set({ gain: 0.5 });
  const afterGain = await draw();
  assert.ok(afterGain[0] < beforeGain[0]);
  const gainBuilds = built - withBuffer;
  assert.equal(gainBuilds, 0);
  assert.equal(dynamicDisposed, 0);
  // 2. Batch with one invalid param (NaN / unknown): whole batch rejected, uniform/params untouched.
  assert.throws(() => dynamic.set({ gain: 0.9, active: Number.NaN }), /finite|NaN|number/i);
  assert.equal(dynamic.params.gain, 0.5);
  assert.equal(dynamic._u.gain.value, 0.5);
  assert.deepEqual(await draw(), afterGain);
  assert.throws(() => dynamic.set({ gain: 0.9, bogus: 1 }), /unknown/i);
  assert.equal(dynamic.params.gain, 0.5);
  assert.equal(dynamic._u.gain.value, 0.5);
  // 3. needsBuffers throws on layout switch: old params, old uniform, old impl (dispose === 0), attachments & next frame untouched.
  const dispBeforeThrow = dynamicDisposed;
  const builtBeforeThrow = built;
  const liveImplBeforeThrow = dynamic._impl;
  assert.throws(() => dynamic.set({ gain: 0.8, active: 2 }), /intentional needsBuffers failure/);
  assert.equal(dynamic.params, prevDynParams);
  assert.equal(dynamic.params.gain, 0.5);
  assert.equal(dynamic.params.active, 1);
  assert.equal(dynamic._u.gain, prevDynUniform);
  assert.equal(dynamic._u.gain.value, 0.5);
  assert.equal(dynamic._impl, liveImplBeforeThrow);
  assert.equal(dynamicDisposed, dispBeforeThrow, 'previous impl must not be disposed when needsBuffers throws');
  assert.equal(built, builtBeforeThrow);
  assert.deepEqual(attachments(), ['normal']);
  assert.deepEqual(await draw(), afterGain);
  // 4. Graph rebuild failure inside node() after param batch: candidate disposed, old impl/params/uniform/frame untouched.
  const failedBeforeGraph = graphFailedDisposed;
  assert.throws(() => dynamic.set({ gain: 0.9, active: 4 }), /intentional graph rebuild failure/);
  assert.equal(dynamic.params.gain, 0.5);
  assert.equal(dynamic.params.active, 1);
  assert.equal(dynamic._u.gain.value, 0.5);
  assert.equal(dynamic._impl, liveImplBeforeThrow);
  assert.equal(dynamicDisposed, dispBeforeThrow, 'previous impl must not be disposed when candidate node() throws');
  assert.equal(graphFailedDisposed, failedBeforeGraph + 1, 'candidate impl must be disposed on node() failure');
  assert.deepEqual(attachments(), ['normal']);
  assert.deepEqual(await draw(), afterGain);
  // 5. Layout switch to empty buffers commits cleanly and retires previous impl once.
  dynamic.set({ active: 0 });
  console.log({ gainBuilds, requested: attachments(), dynamicDisposed });
  assert.deepEqual(attachments(), []);
  assert.ok(!e.quality.describe().postBuffers.attachments.includes('normal'));
  assert.ok(built > withBuffer);
  assert.equal(dynamicDisposed, dispBeforeThrow + 1);
  dynamic.remove();
  assert.equal(dynamicDisposed, dispBeforeThrow + 2);
  // Switching scenes must replace even an unchanged prefix. Switching back must
  // not resurrect resources from either previous scene.
  const original = e.scene;
  const alternate = new T.Scene();
  alternate.background = new T.Color(0x224488);
  const counts = [];
  for (let round = 0; round < 4; round++) {
    for (const scene of [alternate, original]) {
      const count = built;
      e.scene = scene;
      const rgb = await draw();
      assert.deepEqual(rgb, scene === original ? before : swapped);
      assert.ok(built > count);
      assert.equal(built - disposed, 1);
    }
    counts.push(e.renderer.frame.describe().memory.handles);
  }
  console.log('handles after round trips', counts);
  assert.ok(counts.at(-1) <= counts[1]);
  first.remove();
  assert.deepEqual(await draw(), initial);
  assert.equal(disposed, built);
  assert.equal(failedDisposed, 1);
  assert.equal(extra, 0);
  assert.equal(gainBuilds, 0);
  // 6. Removing the truly last active effect (on.length === 0) when host rebuild fails must roll back cleanly.
  const sole = post.add({ name: 'sole', slot: 'final', params: { on: 1 },
    needsBuffers: p => p.on ? ['normal'] : [],
    node(c, { display, tsl }) {
      display.own({ dispose() { soleDisposed++; } });
      return tsl.vec4(c.rgb.mul(0.75), c.a);
    } });
  const soleFrame = await draw();
  assert.deepEqual(attachments(), ['normal']);
  const origInstallPost = e.quality.installPost.bind(e.quality);
  let failOnce = true;
  e.quality.installPost = (...args) => {
    const res = origInstallPost(...args);
    if (failOnce && args[0] != null) { failOnce = false; throw new Error('injected last-effect release failure'); }
    return res;
  };
  const soleImpl = sole._impl;
  assert.throws(() => sole.remove(), /injected last-effect release failure/);
  e.quality.installPost = origInstallPost;
  assert.ok(post.get('sole'), 'sole must remain registered after rollback');
  assert.equal(sole._removed, false);
  assert.equal(sole._impl, soleImpl, 'sole impl must remain intact after rollback');
  assert.equal(soleDisposed, 0, 'sole impl must not be disposed on rollback');
  assert.deepEqual(attachments(), ['normal']);
  assert.deepEqual(await draw(), soleFrame);
  sole.remove();
  assert.equal(soleDisposed, 1);
  assert.deepEqual(attachments(), []);
  assert.deepEqual(await draw(), initial);
} finally { await e.dispose(); }
assert.equal(framePassOf(e.renderer), null);
