// Change the depth order and the leading mesh, without changing the material.
// The projection may be reused only when it still describes the same live list.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three/webgpu');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');
const { RenderMeter, stageTimings } = await import('../src/scene/renderMeter.js');
const bench = process.argv.includes('--bench');
const r = await new NativeRenderer({ width: 256, height: 192 }).init();
const stream = r.backend._stream;
stream.step = false;
if (bench && process.argv.includes('--ordinary')) stream.projectedSpans = false;
const scene = new T.Scene(), camera = new T.PerspectiveCamera(52, 4/3, .1, 80);
const key = new T.DirectionalLight(0xffeedd, 2);
key.position.set(2, 3, 4);
scene.add(key, new T.HemisphereLight(0xffeedd, 0x334477, 1));
const surface = new T.MeshStandardMaterial({ color: 0xe99c55 });
const accent = new T.MeshStandardMaterial({ color: 0x407ab0, roughness: .2 });
const n = bench ? 960 : 64;
const meshes = Array.from({ length: n }, (_, i) => {
  // Independently authored shapes, stock ordering, no manual flags.
  const g = new T.BoxGeometry(.14 + .03 * (i % 6), .1 + .04 * (i % 7), .22);
  const o = new T.Mesh(g, surface);
  const phi = i * 2.39996323, d = 3.1 * Math.sqrt(i / n);
  o.position.set(Math.sin(phi) * d, (i % 11) * .31 - 1.5, Math.cos(phi) * d);
  scene.add(o);
  return o;
});
function draw(i) {
  const a = i * .17;
  camera.position.set(10 * Math.sin(a), 1.2, 10 * Math.cos(a));
  camera.lookAt(0, 0, 0);
  r.beginFrame(); r.render(scene, camera);
}
function compare(i, label) {
  draw(i);
  const f = r.frame.describe(true).scene;
  const actual = Buffer.from(r.readPixels());
  r.records.enabled = false;
  try {
    draw(i);
    assert.ok(actual.equals(Buffer.from(r.readPixels())), label);
  } finally { r.records.enabled = true; }
  return f;
}
function rejectInvalidOrders() {
  const g = r._nativeDrawing._gathers.get(scene);
  assert.ok(g.orderVersion);
  const bank = native.drawStoreCreate();
  const target = native.createTexture(16, 16, 'rgba8unorm', true);
  const order = [12, 1, g.orderVersion, 0, 0, 0x101, 1, 0];
  function reject(words, lookup, error) {
    native.beginPass({ colors: [target], viewport: [0,0,16,16], clearColors: [[0,1,0,1]] });
    assert.throws(() => native.endPass(Uint32Array.from(words), words.length,
      Uint32Array.from(lookup), lookup.length, bank, 0, g.db.handle), error);
    assert.throws(() => native.endPass(), /outside render pass/);
  }
  try {
    // The range flag never permits nonslot matrices, a wrapping first
    // instance or a truncated section. Unmarked spans stay single draws.
    reject([11, 1, 2, 4], [0,0, 0, 0, 2, 0x101], /draw span layout/);
    const ranged = [11, 0x80000001, 2, 4];
    reject(ranged, [0,0, 0, 0, 2, 1], /draw span layout/);
    reject(ranged, [0,0, 0, 0xffffffff, 2, 0x101], /draw span layout/);
    reject(ranged, [0,0, 0, 0, 2, 0x20101], /draw list sections/);
    reject(ranged, [0,0, 0, 0, 2, 0x50101], /draw list template/);
    reject(order.slice(0,3), [0,0], /projection header/);
    for (const [i, value] of [[1,0], [1,n+1], [2,g.orderVersion + 1], [3,n], [4,18], [5,1], [6,9]]) {
      reject(order.with(i, value), [0,0], /projection range/);
    }
    reject(order, [0,1], /projection table/);
    reject(order, [0,0], /projection slot/);
    const first = g.slots[g.outIdx[0]];
    reject(order, [first,1,0], /projection template/);
    reject(order, [first,1,1], /projection template/);
    const mixed = [...order.with(4, 1).with(6, 0x10001), 0];
    reject(mixed, [1,first,1,1], /projection table/);
    reject(mixed, [1,first,1,1,2], /projection source/);
    reject(mixed.with(6, 0x1000001), [1,first,1,1,1], /projection range/);
  } finally {
    native.drawStoreRelease(bank);
    native.release(target);
  }
}
function exercise() {
  for (let i = 0; i < 10; i++) draw(i);
  const f = compare(10, 'rotated view');
  console.log('orbit', { spanDraws: f.nativeSpanDraws, byProjection: f.projectedSpanDraws, fast: f.fast });
  assert.equal(f.projectedSpanDraws ?? 0, n - 1, 'the new depth order must come from the native projection');
  assert.equal(f.jsSpanItems, n - 1);
  assert.ok(f.jsObjectDispatches < 4 && f.jsObjectDispatches > 0, 'leader and display only');
  assert.ok(f.jsDrawChecks >= n && f.jsBindingChecks >= n - 1, 'live inputs remain observable');
  assert.ok(f.resident.jsRasterNodes >= n && f.jsListItems >= n);
  let probes = 0, visits = 0;
  const registry = r.records._byObject;
  const members = r.records._span;
  r.records._span = new Proxy(members, { get(a, k) {
    if (typeof k === 'string' && Number.isInteger(+k)) visits++;
    return a[k];
  } });
  registry.get = function (o) { probes++; return WeakMap.prototype.get.call(this, o); };
  try { draw(12); } finally { delete registry.get; r.records._span = members; }
  console.log('camera-only', JSON.stringify({ probes, visits, jsObjectDispatches: f.jsObjectDispatches, jsDrawChecks: f.jsDrawChecks,
    jsBindingChecks: f.jsBindingChecks, jsSpanItems: f.jsSpanItems, jsListItems: f.jsListItems,
    worldNodes: f.resident.nodes, jsWorldApplies: f.resident.jsWorldApplies,
    jsRasterNodes: f.resident.jsRasterNodes, transforms: f.resident.transforms,
    drawables: f.resident.drawables, projected: f.projectedSpanDraws }));
  assert.ok(probes <= 4, 'a warm ordered span uses the live record lists at the projected slots');
  assert.ok(visits <= n + 4, 'a learned projection needs only the final bookkeeping loop after validation');
  surface.color.setHex(0x12bb61);
  meshes[27].rotation.x = .2;
  assert.equal(compare(19, 'new representative and pose').projectedSpanDraws, n - 1);
  meshes[7].visible = false;
  compare(22, 'visibility remaps dense slots');
  meshes[7].visible = true;
  const item = meshes[13];
  scene.remove(item); scene.add(item);
  compare(25, 'same mesh under a new tree slot');
  r.setOpaqueSort((a, b) => b.id - a.id);
  assert.equal(compare(26, 'custom order').projectedSpanDraws, 0);
  r.setOpaqueSort(null);
  for (let i = 27; i < 35; ++i) draw(i);
  let called = 0;
  const prior = camera.clone();
  const rt = new T.RenderTarget(96, 64);
  item.onBeforeRender = () => {
    if (called++) return;
    const target = r.getRenderTarget();
    try {
      r.setRenderTarget(rt);
      r.render(scene, prior);
    } finally { r.setRenderTarget(target); }
  };
  try {
    const a = compare(36, 'nested projection and callback');
    assert.ok(called >= 3);
    assert.ok(a.js > 1);
  } finally { delete item.onBeforeRender; rt.dispose(); }
  for (let i = 37; i < 43; i++) draw(i);
  meshes[19].geometry.dispose();
  compare(44, 'released template');
  for (let i = 45; i < 52; i++) draw(i);
  assert.equal(compare(52, 'warm after release').projectedSpanDraws, n - 1);
  draw(53);
  rejectInvalidOrders();
  compare(54, 'valid rendering after rejected input');
  for (let i = 0; i < n; i += 2) meshes[i].material = accent;
  for (let i = 55; i < 68; i++) draw(i);
  accent.color.setHex(0x69acf2);
  const mixed = compare(70, 'changing material sources in a moving view');
  console.log('mixed orbit', mixed.projectedSpanDraws);
  assert.ok(mixed.projectedSpanDraws >= n - 8);
  compare(77, 'both representatives can move');
  accent.dispose();
  compare(83, 'one of the two programs changed');
  assert.equal(r.frame.describe().memory.aliasViolations, 0);
}
function measure() {
  const meter = r._nativeDrawing.resident.timer = new RenderMeter();
  const samples = [];
  let reordered = 0;
  const before = stream.batchStats.projected ?? 0;
  for (let i = -65; i < 160; ++i) {
    const at = stream.batchStats.projected ?? 0;
    draw(i);
    const stages = meter.take();
    if (i >= 0) {
      samples.push({ stages });
      reordered += (stream.batchStats.projected ?? 0) - at;
    }
  }
  const t = stageTimings(samples);
  console.log('result', JSON.stringify({ count: n, draws: n * samples.length, reordered, project: t.project, submit: t.submit,
    samples: samples.length, warm: (stream.batchStats.projected ?? 0) - before - reordered }));
}
try { if (bench) measure(); else exercise(); }
finally {
  for (const o of meshes) o.geometry.dispose();
  surface.dispose(); accent.dispose();
  await r.dispose();
}
const receipt = native.gpuValidationReceipt(false);
assert.equal(receipt.counts.error + receipt.counts.corruption, 0);
assert.equal(receipt.outstanding.total + receipt.liveHandles + receipt.unreleasedAtShutdown.total, 0);
assert.equal(receipt.observed.deviceLost, false);
console.log('projection-order-check: ok', receipt.observed, receipt.counts);
