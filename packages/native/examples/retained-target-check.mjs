// Reading a frame for the first time after learning the transient layout
// must not retroactively turn a transient into a history source.
import '../src/register.js';
import assert from 'node:assert/strict';
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');
const T = await import('three/webgpu');
const r = await new NativeRenderer({ width: 128, height: 96 }).init();
const camera = new T.OrthographicCamera(-2, 2, 1.5, -1.5, .1, 10);
camera.position.z = 3;
const scene = new T.Scene(), box = new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial({ color: 0x17b33f }));
scene.add(box);
const draw = () => { r.beginFrame(); r.render(scene, camera); };
const memory = () => r.frame.describe().memory;
try {
  for (let i = 0; i < 8; i++) draw();
  const before = memory();
  // A different readback can submit the current graph before the final color is read.
  const other = native.createTexture(4, 4, 'rgba8unorm', true);
  native.beginPass({ colors: [other], viewport: [0,0,4,4], clearColors: [[0,1,0,1]] });
  native.endPass();
  native.readTexture(other);
  native.release(other);
  const pixels = Buffer.from(r.readPixels());
  draw();
  const after = memory();
  console.log('frame read', JSON.stringify({ color: r.backend._frame.color, depth: r.backend._frame.depth,
    mode: before.aliasMode, placed: before.transients, before: before.aliasViolations, after: after.aliasViolations,
    conflict: after.aliasLastConflict }));
  assert.equal(after.aliasViolations, 0, 'the output attachment must be external from creation');
  assert.ok(pixels.equals(Buffer.from(r.readPixels())));
  if (after.aliasMode !== 'off') {
    const rt = native.createTexture(48, 48, 'rgba8unorm', true);
    const pass = () => {
      native.beginPass({ colors: [rt], viewport: [0,0,48,48], clearColors: [[0,1,0,1]] });
      native.endPass();
    };
    for (let i = 0; i < 6; i++) { r.beginFrame(); pass(); }
    const m = memory();
    assert.equal(m.transients, 1, 'isolated transient learned');
    native.release(rt);
    r.beginFrame();
    const done = memory();
    assert.equal(done.aliasRetiredActivations, 1, 'a deferred texture still needs its activation barrier');
    assert.equal(done.aliasViolations, 0);
    // An ineligible view can become reusable when the camera settles or
    // a user callback goes away, without reallocating its attachments.
    const depth = native.createTexture(48, 48, 'depth32float', true);
    const color = native.createTexture(48, 48, 'rgba8unorm', true);
    const render = options => {
      const accepted = native.beginPass({ viewport: [0,0,48,48], ...options });
      native.endPass();
      return accepted === true;
    };
    const pair = retain => [
      render({ nativeView: 3, depth, colors: [], clearDepth: 1, retainDepth: retain }),
      render({ nativeView: 4, colors: [color], clearColors: [[0,1,0,1]], retainColor: retain }),
    ];
    for (let i = 0; i < 6; i++) { r.beginFrame(); assert.deepEqual(pair(false), [false, false]); }
    r.beginFrame();
    const accepted = pair(true);
    r.beginFrame();
    console.log('late history', JSON.stringify({ accepted, violations: memory().aliasViolations, conflict: memory().aliasLastConflict }));
    native.release(depth);
    native.release(color);
    assert.deepEqual(accepted, [true, true]);
    assert.equal(memory().aliasViolations, 0);
  }
} finally {
  box.material.dispose(); box.geometry.dispose();
  await r.dispose();
}
const receipt = native.gpuValidationReceipt(false);
assert.equal(receipt.counts.error + receipt.counts.corruption, 0);
assert.equal(receipt.outstanding.total + receipt.liveHandles + receipt.unreleasedAtShutdown.total, 0);
assert.equal(receipt.observed.deviceLost, false);
console.log('retained-target-check: ok', receipt.observed, receipt.counts);
