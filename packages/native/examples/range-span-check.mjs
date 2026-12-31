// Durable draw sequences must use today's visibility, including zero,
// split vertex windows and a non-zero first instance. No game assets.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three/webgpu');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');
const { optimizationPolicy } = await import('../src/scene/optimizationPolicy.js');
const r = await new NativeRenderer({ width: 192, height: 128 }).init();
const scene = new T.Scene(), cam = new T.OrthographicCamera(-4, 4, 3, -3, .2, 40);
cam.position.z = 9;
const stream = r.backend._stream, pipe = r._nativeDrawing;
stream.step = false;
const light = new T.MeshBasicMaterial({ color: 0xfca056 }), mat = new T.MeshBasicMaterial();
const size = 512 * 768, indices = new Uint16Array(size).fill(3);
indices.set([0, 1, 2]); indices.set([4, 5, 6], size - 3);
const dense = new T.BufferGeometry();
dense.setAttribute('position', new T.Float32BufferAttribute([
  -.44,-.36,0, 0,-.36,0, -.22,.36,0, 26,0,0, .02,-.36,0, .42,-.36,0, .21,.36,0], 3));
dense.setIndex(new T.BufferAttribute(indices, 1));
const small = new T.SphereGeometry(.14, 23, 12);
const items = [];
for (let i = 0; i < 16; ++i) {
  const o = i % 2 ? new T.InstancedMesh(small, mat, 9) : new T.Mesh(dense, light);
  o.renderOrder = i + 1;
  o.position.set(i % 4 * 1.55 - 2.35, Math.floor(i / 4) * 1.25 - 1.9, 0);
  if (o.isInstancedMesh) for (let j = 0; j < o.count; ++j) {
    const x = (Math.floor(j / 3) - 1) * 26 + (j % 3 - 1) * .38;
    o.setMatrixAt(j, new T.Matrix4().makeTranslation(x, 0, 0));
    o.setColorAt(j, new T.Color().setHSL(j / 9, .85, .55));
  }
  items.push(o);
  scene.add(o);
}
function draw() { r.beginFrame(); r.render(scene, cam); }
function compare(label) {
  draw();
  const s = r.frame.describe().scene, pixels = Buffer.from(r.readPixels());
  const keys = ['nativeDraws','trimmedInstances','trimmedTriangles','extraSpans'];
  const { drawCalls, triangles } = r.info.render;
  const read = f => [...keys.map(k => f[k]), f.optimizations.paths.ranges.evidence.tested];
  console.log(label, JSON.stringify({ ...Object.fromEntries(keys.map(k => [k,s[k]])), spans: s.nativeSpanDraws,
    dispatch: s.jsObjectDispatches, checks: s.jsDrawChecks, drawCalls, triangles, tested: s.optimizations.paths.ranges.evidence.tested,
    stops: s.optimizations.paths.replay.evidence.spanStops?.map(t => [t.code, t.count]) }));
  const enabled = stream.spans;
  stream.spans = false;
  try {
    draw();
    assert.deepEqual(read(s), read(r.frame.describe().scene), label + ' stats');
    assert.equal(r.info.render.drawCalls, drawCalls, label + ' actual draws');
    assert.equal(r.info.render.triangles, triangles, label + ' triangles');
    assert.ok(pixels.equals(Buffer.from(r.readPixels())), label);
  } finally { stream.spans = enabled; }
  return s;
}
try {
  for (let i = 0; i < 8; ++i) draw();
  const warm = compare('warm');
  assert.ok(warm.extraSpans > 0 && warm.trimmedTriangles > 0 && warm.trimmedInstances > 0);
  assert.ok(warm.nativeSpanDraws >= 12, 'ordered draws keep the exact range selection');
  stream.rangeSpans = false;
  assert.equal(compare('old plugin').nativeSpanDraws, 0);
  stream.rangeSpans = true;
  cam.position.x = 26;
  compare('different windows');
  cam.position.x = 12;
  compare('empty selection');
  for (let i = 0; i < 4; ++i) draw();
  assert.ok(compare('empty learned').nativeSpanDraws >= 12);
  cam.position.x = 0;
  items[3].count = 6;
  items[7].setMatrixAt(0, new T.Matrix4().makeTranslation(-.5,.25,0));
  items[7].instanceMatrix.needsUpdate = true;
  items[6].frustumCulled = false;
  indices.set([4, 1, 2], size / 2);
  dense.index.needsUpdate = true;
  compare('edited buffers, count and culling');
  pipe.policy = optimizationPolicy('no-ranges');
  const full = compare('ranges off');
  assert.equal(full.extraSpans + full.trimmedTriangles + full.trimmedInstances, 0);
  for (let i = 0; i < 4; i++) draw();
  assert.ok(compare('full learned').nativeSpanDraws >= 12);
  pipe.policy = optimizationPolicy();
  compare('ranges back');
  for (let i = 0; i < 4; i++) draw();
  assert.ok(compare('recovered').nativeSpanDraws >= 12);
  // In f64 the near geometry is five units to the left, outside this
  // four-unit half-width. In the uploaded f32 view and model it is centred.
  cam.position.x = 100000003;
  for (const o of items) o.position.x = 99999998;
  pipe.policy = optimizationPolicy('no-ranges');
  draw();
  const reference = Buffer.from(r.readPixels());
  assert.ok(reference.some((c, i) => i % 4 !== 3 && c > 32), 'large-world control has visible fragments');
  pipe.policy = optimizationPolicy();
  for (let i = 0; i < 4; ++i) {
    draw();
    assert.ok(reference.equals(Buffer.from(r.readPixels())), 'cancelling view and model translations, frame ' + i);
  }
  assert.equal(r.frame.describe().memory.aliasViolations, 0);
} finally {
  for (const o of items) o.dispose?.();
  small.dispose(); dense.dispose(); mat.dispose(); light.dispose();
  await r.dispose();
}
const v = native.gpuValidationReceipt(false);
assert.equal(v.counts.error + v.counts.corruption + v.liveHandles + v.outstanding.total + v.unreleasedAtShutdown.total, 0);
assert.equal(v.observed.deviceLost, false);
console.log('range-span-check: ok', v.observed, v.counts);
