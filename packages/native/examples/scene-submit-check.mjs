// A native draw list must preserve draw order across uniforms, callbacks and releases.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');
const r = await new NativeRenderer({ width: 192, height: 128 }).init();
const scene = new T.Scene(), camera = new T.PerspectiveCamera(50, 1.5, .1, 50);
camera.position.z = 6;
const key = new T.DirectionalLight(0xffddaa, 3);
key.position.set(-1, 2, 4);
scene.add(key, new T.AmbientLight(0xffffff, .5));
const geo = new T.BoxGeometry(.6, .8, .4);
const lit = new T.MeshStandardMaterial(), flat = new T.MeshBasicMaterial({ color: 0x517b90 });
const items = [];
for (let i = 0; i < 16; ++i) {
  const m = new T.Mesh(geo, i < 8 ? lit : flat);
  m.position.set((i % 8 - 3.5) * .8, i < 8 ? 1 : -1, 0);
  m.renderOrder = i; // preserve this test's per-object draws, including when automatic runs are enabled
  scene.add(m);
  items.push(m);
}
const stream = r.backend._stream;
function render() {
  r.beginFrame();
  r.render(scene, camera);
  return Buffer.from(r.readPixels());
}
function compare() {
  render(); render();
  const before = stream.batchStats?.draws;
  const a = render();
  const { fast, js } = r.records.summary(); // includes the output quad
  assert.equal(stream.batchStats?.draws - before, fast + js,
    'even representatives and objects with callbacks submit via the C++ list');
  assert.ok(stream.batchStats.maxLength >= 5, 'contiguous work is submitted as one run');
  const counters = r.frame.describe(true).scene;
  assert.equal(counters.nativeDraws, fast + js);
  assert.ok(counters.nativeLists < counters.nativeDraws);
  assert.equal(counters.sceneWalks, 1);
  assert.equal(counters.worldUpdates, 1);
  r.records.enabled = false;
  const b = render();
  assert.equal(r.frame.describe(true).scene.nativeDraws, 0, 'independent reference path');
  r.records.enabled = true;
  assert.ok(a.equals(b), 'native submission equals the full Three path');
  return a;
}
try {
  if (stream.step) {
    render();
    assert.equal(r.records.summary().fast, 0);
    stream.step = false; // keep the hardware validation layer active
  }
  const base = compare();
  render();
  const snapshot = r.frame.describe().scene;
  assert.ok(snapshot.resident.matrices >= 12, 'warm replay consumes resident model slots');
  assert.equal(snapshot.resident.drawables, 0);
  assert.equal(snapshot.resident.transforms, 0);
  assert.equal(snapshot.optimizations.paths.resident.status, 'active');
  assert.ok(snapshot.optimizations.paths.replay.evidence.nativeDraws >= 16);
  const compact = r.frame.describe(true, true);
  assert.equal(compact.recordingFrame, compact.cpuFrame + 1);
  assert.equal(compact.passes, undefined);
  assert.equal(r.frame.describe(true).gpuPassTimes, undefined, 'light counters skip pass labels');
  for (let f = 0; f < 8; ++f) { r.beginFrame(); r.render(scene, camera); }
  const timed = r.frame.describe(true, true);
  if (timed.gpuViewsMs) {
    assert.ok(timed.gpuPassNames.length > 0);
    assert.equal(timed.gpuPassTimes.length, 2 * timed.gpuPassNames.length);
    assert.ok(timed.gpuPassTimes.every(x => Number.isFinite(x) && x >= 0));
  }
  const changed = items[6];
  // A mid-pass edit must use the live matrix, even for a cached command.
  const beforeOverride = changed.matrixWorld.elements[12];
  items[1].onBeforeRender = () => { changed.matrixWorld.elements[12] = -2.3; };
  try {
    const edited = render();
    assert.ok(!edited.equals(base));
    assert.ok(r.frame.describe().scene.resident.inline > 0, 'a writable matrix override is inlined');
    r.records.enabled = false;
    assert.ok(render().equals(edited));
  } finally {
    r.records.enabled = true;
    delete items[1].onBeforeRender;
  }
  assert.ok(render().equals(base));
  assert.equal(changed.matrixWorld.elements[12], beforeOverride);
  assert.ok(r.frame.describe(true).scene.nativeSorts > 0, 'the stock opaque list consumes the C++ order');
  let comparisons = 0;
  r.setOpaqueSort((a, b) => { comparisons++; return b.id - a.id; });
  try {
    render();
    assert.ok(comparisons > 0);
    assert.equal(r.frame.describe(true).scene.nativeSorts, 0, 'the custom comparator still owns sorting');
    assert.ok(r.frame.describe().scene.optimizations.paths.resident.reasons.some(s => s.code === 'customSort'));
  } finally { r.setOpaqueSort(null); }
  const panes = [2, 1].map(z => {
    const pane = new T.Mesh(geo, new T.MeshBasicMaterial({
      transparent: true, opacity: .5, color: z === 2 ? 0xff0000 : 0x00ff00, depthWrite: false }));
    pane.position.z = z;
    return pane;
  });
  const seen = [];
  for (const o of panes) o.onBeforeRender = () => seen.push(o.position.z);
  scene.add(...panes);
  try {
    const mixed = render();
    assert.ok(r.frame.describe(true).scene.nativeSorts > 0);
    assert.deepEqual(seen, [1, 2], 'glass keeps the Three back-to-front order');
    r.records.enabled = false;
    assert.ok(render().equals(mixed));
  } finally {
    r.records.enabled = true;
    scene.remove(...panes);
    for (const o of panes) o.material.dispose();
  }
  // The group leaders still run the real node updates. They should not
  // rebuild RenderObjects or scan the full binding table every frame.
  render(); render();
  const slow = r._objects.get, full = r._bindings.updateForRender;
  let lookedUp = 0, rescanned = 0;
  r._objects.get = function (o, ...args) {
    if (items.includes(o)) lookedUp++;
    return slow.call(this, o, ...args);
  };
  r._bindings.updateForRender = function (ro) {
    if (items.includes(ro.object)) rescanned++;
    return full.call(this, ro);
  };
  render();
  r._objects.get = slow;
  r._bindings.updateForRender = full;
  assert.deepEqual([lookedUp, rescanned], [0, 0], 'warm leaders reuse their bindings and RenderObjects');
  geo.attributes.position.needsUpdate = true;
  geo.index.needsUpdate = true;
  assert.ok(render().equals(base));
  assert.ok(r.records.summary().fast >= 14, 'one upload of a shared attribute can serve later records');
  const { plain } = r._nativeDrawing.stats;
  const ordinary = render();
  assert.equal(r._nativeDrawing.stats.plain - plain, 16, 'plain meshes use the list path directly');
  let called = 0;
  r.setRenderObjectFunction(function (o, ...args) {
    if (items.includes(o)) called++;
    this.renderObject(o, ...args);
  });
  try { assert.ok(render().equals(ordinary)); }
  finally { r.setRenderObjectFunction(null); }
  assert.equal(called, 16, 'custom renderer callbacks still see every original mesh');
  assert.equal(r._nativeDrawing.stats.plain - plain, 16);
  items[9].receiveShadow = true;
  compare();
  items[9].receiveShadow = false;
  const saved = geo.getAttribute('position');
  geo.setAttribute('position', saved.clone().applyMatrix4(new T.Matrix4().makeScale(.7, 1, 1)));
  assert.ok(!compare().equals(base), 'replacement attributes still invalidate the packet');
  geo.setAttribute('position', saved);
  compare();
  items[2].position.y -= .5;
  items[3].scale.x = -1;
  items[13].visible = false;
  lit.color.setHex(0x76232c);
  assert.ok(!compare().equals(base));
  let log = [];
  items[4].onBeforeRender = () => { log.push('in'); flat.color.setHex(0x889944); };
  items[4].onAfterRender = () => { log.push('out'); };
  compare();
  assert.deepEqual(log, Array(4).fill(['in', 'out']).flat());
  geo.dispose();
  compare();
  const clip = new T.Group();
  scene.add(clip);
  clip.add(items[0], items[6]);
  clip.position.y = -.25;
  const grouped = compare();
  const tracked = () => [...r._objects._renderObjects].some(ro => ro.object === items[0]);
  assert.ok(tracked());
  scene.remove(clip);
  render();
  scene.add(clip); // reattached before the safe boundary
  assert.ok(render().equals(grouped));
  assert.ok(tracked());
  scene.remove(clip);
  render(); render();
  assert.equal(tracked(), false, 'retire detached subtree bindings even with shared geometry and material');
  scene.add(clip);
  assert.ok(compare().equals(grouped), 'recreate retired draws without changing assets');
  r.records.probe = true;
  render(); render();
  assert.deepEqual(r.records.probeLog, []);
  assert.equal(r.frame.describe().memory.aliasViolations, 0);
  console.log('native submission', stream.batchStats);
} finally {
  geo.dispose(); flat.dispose(); lit.dispose();
  await r.dispose();
}
const receipt = native.gpuValidationReceipt(false);
assert.equal(receipt.counts.corruption + receipt.counts.error, 0);
assert.equal(receipt.liveHandles, 0);
assert.equal(receipt.unreleasedAtShutdown.resHandles, 0);
assert.equal(receipt.unreleasedAtShutdown.uniforms, 0);
assert.equal(receipt.outstanding.total, 0);
assert.equal(receipt.observed.deviceLost, false);
console.log('scene-submit-check: ok', receipt.adapter, receipt.observed, receipt.counts);
