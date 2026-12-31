// Within one draw stream, reusing a read declaration must not change pixels,
// pass dependencies or barriers. Step mode decodes every draw separately.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three/webgpu');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');
const r = await new NativeRenderer({ width: 128, height: 64 }).init();
const scene = new T.Scene(), camera = new T.OrthographicCamera(-4, 4, 2, -2, .1, 20);
camera.position.z = 5;
const geo = new T.PlaneGeometry(.8, .8);
const texture = (r, g, b) => {
  const tex = new T.DataTexture(Uint8Array.of(r, g, b, 255), 1, 1);
  tex.needsUpdate = true;
  return tex;
};
const textures = [texture(242, 29, 15), texture(13, 201, 36), texture(1, 45, 235)];
const mats = textures.slice(0, 2).map(map => new T.MeshBasicMaterial({ map }));
for (let i = 0; i < 32; ++i) {
  const o = new T.Mesh(geo, mats[i % 2]);
  o.position.set(i % 8 - 3.5, (i >> 3) - 1.5, 0);
  o.renderOrder = i + 1;
  scene.add(o);
}
const stream = r.backend._stream;
function frame(step) {
  stream.step = step;
  r.render(scene, camera);
  const bytes = Buffer.from(r.readPixels());
  const passes = native.frameStats().passes;
  // The display transform may add its own full-screen triangle.
  const draws = Math.max(...passes.map(p => p.draws ?? 0));
  const reads = passes.map(p => ({ draws: p.draws, reads: p.reads?.slice().sort((a,b) => a-b) }));
  r.beginFrame();
  return { bytes, reads, draws, graph: native.frameStats(true).graph };
}
function compare() {
  for (let i = 0; i < 5; i++) frame(false);
  const ordinary = frame(true);
  frame(false);
  const fast = frame(false);
  assert.ok(ordinary.bytes.equals(fast.bytes));
  assert.equal(ordinary.draws, 32);
  assert.equal(fast.draws, ordinary.draws);
  assert.deepEqual(fast.reads, ordinary.reads);
  const a = ordinary.graph, b = fast.graph;
  console.log(JSON.stringify({ stepped: a, together: b }));
  // With templates a persistent constant page can add two states. Isolate
  // the read cache on ordinary draws before checking both paths' output.
  if (!r.records.enabled) assert.equal(a.barrierStates, b.barrierStates);
  assert.ok(b.ops < a.ops, 'one declaration per repeating read inside the stream');
  assert.ok(b.readBindingHits >= fast.draws - mats.length && a.readBindingHits === 0);
  return fast.bytes;
}
try {
  r.beginFrame();
  r.records.enabled = false;
  const before = compare();
  mats[0].map = textures[2];
  textures[0].dispose();
  const after = compare();
  assert.ok(!before.equals(after), 'replacement changes only the target material');
  r.records.enabled = true;
  assert.ok(after.equals(compare()), 'ordinary draws and templates use the same graph');
} finally {
  geo.dispose();
  for (const m of mats) m.dispose();
  for (const t of textures) t.dispose();
  await r.dispose();
}
const receipt = native.gpuValidationReceipt(false);
assert.equal(receipt.counts.error + receipt.counts.corruption, 0);
assert.equal(receipt.liveHandles + receipt.outstanding.total + receipt.unreleasedAtShutdown.total, 0);
assert.equal(receipt.observed.deviceLost, false);
console.log('draw-bindings-check: ok', receipt.observed, receipt.counts);
