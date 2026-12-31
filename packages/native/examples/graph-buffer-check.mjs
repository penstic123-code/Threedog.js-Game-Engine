// A vertex/index buffer already in its kept initial read state needs no
// tracker allocation. A CopyDest in the same list still needs its transition.
import assert from 'node:assert/strict';
import '../src/register.js';
const T = await import('three/webgpu');
const { native } = await import('../src/addon.js');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { optimizationReport } = await import('../src/scene/optimizationReport.js');
const r = await new NativeRenderer({ width: 160, height: 120 }).init();
const s = new T.Scene(), c = new T.PerspectiveCamera(50, 4 / 3, .1, 40);
c.position.z = 5;
const g = new T.BoxGeometry(), material = new T.MeshStandardMaterial({ color: 0xd09966 });
s.add(new T.Mesh(g, material), new T.HemisphereLight(0xffffff, 0x7799bb, 2));
function draw() {
  r.beginFrame(); r.render(s, c);
  return Buffer.from(r.readPixels());
}
try {
  draw(); draw();
  const before = draw();
  const stable = r.frame.describe();
  const totals = r.frame.describe(true);
  assert.ok(stable.passes.length > 0);
  assert.equal(totals.passes, undefined, 'bench samples omit detailed pass lists');
  for (const k of ['memory', 'frame', 'gpuMs', 'cpuFrame', 'graph', 'cpuMs'])
    assert.deepEqual(totals[k], stable[k], k);
  const { optimizations, secondaryViews, ...counts } = stable.scene;
  assert.deepEqual(totals.scene, counts, 'compact samples retain every raw scene counter');
  assert.deepEqual(secondaryViews, r._nativeDrawing.secondary.describe());
  assert.deepEqual(optimizationReport(r, [totals.scene]), optimizations, 'compact samples reconstruct the full policy report');
  // Resource count alone misses a release followed by a larger allocation.
  const memory = () => r.frame.describe(true).memory;
  const b0 = memory().bufferMB, rt0 = memory().renderTargetMB;
  const small = native.createBuffer(1024 ** 2, 'vertex');
  assert.equal(memory().bufferMB, b0 + 1);
  native.release(small);
  const large = native.createBuffer(2 * 1024 ** 2, 'vertex');
  assert.equal(memory().bufferMB, b0 + 2);
  const tex = native.createTexture(512, 512, 'rgba8unorm', true);
  try {
    assert.equal(memory().renderTargetMB, rt0 + 1);
    assert.deepEqual(memory(), r.frame.describe().memory);
  } finally { native.release(large); native.release(tex); }
  assert.equal(memory().bufferMB, b0);
  assert.equal(memory().renderTargetMB, rt0);
  g.translate(1, 0, 0);
  const moved = draw();
  assert.ok(draw().equals(moved)); // beginFrame publishes the previous frame's graph
  const edited = r.frame.describe();
  assert.ok(!moved.equals(before));
  assert.equal(stable.memory.aliasViolations, 0);
  assert.equal(edited.memory.aliasViolations, 0);
  assert.ok(stable.graph.initialBufferReads >= 2, 'unchanged geometry should not need new tracker entries');
  assert.ok(edited.graph.initialBufferReads < stable.graph.initialBufferReads, 'newly uploaded vertex data must transition');
  console.log('Native buffer reads OK', stable.graph, edited.graph);
} finally {
  g.dispose(); material.dispose();
  await r.dispose();
}
