// Dispatch and upload counters are measured separately from draw count.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');
const { RenderMeter, stageTimings } = await import('../src/scene/renderMeter.js');
const bench = process.argv.includes('--bench');
const r = await new NativeRenderer({ width: 224, height: 144 }).init();
const stream = r.backend._stream;
if (bench && process.argv.includes('--no-spans')) stream.spans = false;
stream.step = false;
const scene = new T.Scene(), camera = new T.OrthographicCamera(-4, 4, 3, -3, .2, 40);
camera.position.z = 8;
const sun = new T.DirectionalLight(0xffffee, 2);
sun.position.set(-2, 4, 3);
scene.add(sun, new T.AmbientLight(0xeeeeff, .8));
const basic = new T.MeshBasicMaterial({ color: 0x35829d });
const lit = new T.MeshStandardMaterial({ color: 0xe4ac64, roughness: .8 });
const second = new T.MeshStandardMaterial({ color: 0xb14254, roughness: .24 });
const items = [], cols = bench ? 40 : 8, rows = bench ? 24 : 4;
const geometries = [new T.BoxGeometry(.65,.7,.35), new T.BoxGeometry(.4,.55,.55)];
for (let i = 0; i < cols * rows; ++i) {
  const interleaved = bench && process.argv.includes('--interleaved');
  const o = new T.Mesh(geometries[interleaved ? 0 : i % 2], interleaved ? (i % 2 ? lit : second) : i < cols * rows / 2 ? lit : basic);
  o.position.set(((i % cols + .5) / cols - .5) * 7.5, (Math.floor(i / cols) + .5 - rows / 2) / rows * 5.5, 0);
  o.scale.setScalar(7.5 / cols);
  if (!interleaved) o.renderOrder = i + 1; // explicitly ordered draws in the first part
  scene.add(o);
  items.push(o);
}
const f = () => { r.beginFrame(); r.render(scene, camera); };
const pixels = () => { f(); return Buffer.from(r.readPixels()); };
function compare(label) {
  const a = pixels();
  const { drawCalls, triangles } = r.info.render;
  r.records.enabled = false;
  try {
    assert.ok(a.equals(pixels()), label);
    assert.equal(r.info.render.drawCalls, drawCalls);
    assert.equal(r.info.render.triangles, triangles);
  } finally { r.records.enabled = true; }
  return a;
}
function exercise() {
  for (let k = 0; k < 6; ++k) f();
  const queue = r._queueObject, submit = stream.submit;
  let queued = 0, encoded = 0;
  r._queueObject = function (o, ...args) { if (items.includes(o)) queued++; return queue.call(this, o, ...args); };
  stream.submit = function (...args) { encoded++; return submit.apply(this, args); };
  let info;
  try {
    pixels();
    const frame = r.info.frame;
    info = r.frame.describe(true).scene;
    for (const o of items) assert.equal(r.drawnAt.get(o), frame, 'source draw stamp');
  } finally { r._queueObject = queue; stream.submit = submit; }
  console.log('steady', JSON.stringify({ queued, encoded, fast: info.fast, js: info.js, spans: info.nativeSpans,
    spanDraws: info.nativeSpanDraws, words: info.nativeSpanWords, descriptors: info.uniformDescriptorReuses, bindings: info.uniformResidentHits }));
  assert.equal(queued, 2, 'only the two representatives enter per-object dispatch');
  assert.ok(encoded <= 3, 'no per-member JS command encoding');
  assert.equal(info.nativeSpans, 2);
  assert.ok(info.jsListItems >= items.length, 'Three list still built for these spans');
  assert.equal(info.nativeSpanDraws, items.length - 2);
  assert.ok(info.nativeSpanWords > info.nativeSpanDraws * 3);
  assert.ok(info.uniformUploadBytes + info.uniformReuseBytes + info.uniformResidentBytes > 0);
  assert.ok(info.uniformDescriptorReuses + info.uniformResidentHits >= items.length);
  assert.equal(r.frame.describe().scene.optimizations.paths.replay.evidence.nativeSpanDraws, info.nativeSpanDraws);
  camera.position.x = .12;
  lit.color.setHex(0xadde92);
  items[5].rotation.y = .32;
  compare('moving camera, material and mesh');
  const o = items[9];
  o.position.y += .4; o.scale.x *= -1;
  compare('front face changed');
  o.layers.disableAll();
  compare('hidden member');
  o.layers.enable(0);
  const seen = [];
  items[2].onAfterRender = () => { seen.push(2); items[11].matrixWorld.elements[12] = -2; };
  items[7].onBeforeRender = () => { seen.push(7); };
  compare('callbacks split cached payloads');
  assert.deepEqual(seen, [2,7,2,7]);
  delete items[2].onAfterRender; delete items[7].onBeforeRender;
  for (let j = 0; j < 5; ++j) f();
  const g = o.geometry;
  g.setDrawRange(0,6);
  compare('draw range edit');
  g.setDrawRange(0,Infinity);
  const original = g.getAttribute('position');
  g.setAttribute('position', original.clone().applyMatrix4(new T.Matrix4().makeScale(.8,1,1)));
  compare('attribute replacement');
  g.dispose();
  compare('recycled resources');
  items[5].material = basic;
  compare('material replacement');
  items[5].material = lit;
  lit.dispose();
  compare('material recompile');
  r.setOpaqueSort((a,b) => b.renderOrder - a.renderOrder);
  compare('changed order');
  r.setOpaqueSort(null);
  stream.templateEpoch++;
  stream.published = stream.templateWords = 0;
  compare('new template bank');
  stream.step = true;
  compare('single-step mode');
  stream.step = false;
  for (let i = 0; i < 6; i++) f();
  assert.ok(r.frame.describe(true).scene.nativeSpanDraws > 0);
  // A later callback may destroy an earlier mesh's resources. Decode
  // commands referring to those handles before they leave the native table.
  const last = items.at(-1);
  let retired = 0;
  last.onBeforeRender = () => {
    assert.ok(stream.pendingGpu, 'previous draw is still queued');
    retired++;
    items[0].geometry.dispose();
    delete last.onBeforeRender;
  };
  const beforeRetire = pixels();
  assert.equal(retired, 1);
  assert.ok(beforeRetire.equals(pixels()), 'disposed earlier geometry did not disturb queued draws');
  o.scale.x *= -1; // restore the front face changed above
  items.forEach((o, i) => { o.material = i % 2 ? lit : basic; });
  for (let j = 0; j < 9; j++) f();
  const programs = r.frame.describe(true).scene;
  console.log('lit and unlit', { spans: programs.nativeSpans, members: programs.nativeSpanDraws });
  assert.equal(programs.nativeSpanDraws, items.length - 2, 'two independently validated programs can alternate');
  const shaded = compare('opaque lit and unlit alternate');
  basic.color.setHex(0xea4491);
  assert.ok(!shaded.equals(compare('unlit binding changed independently')));
  basic.color.setHex(0x35829d);
  items.forEach((o, i) => { o.material = i % 2 ? lit : second; });
  for (let j = 0; j < 9; j++) f();
  const alternating = r.frame.describe(true).scene;
  console.log('interleaved', { spans: alternating.nativeSpans, members: alternating.nativeSpanDraws });
  assert.equal(alternating.nativeSpanDraws, items.length - 2, 'two live representatives can alternate without re-encoding');
  const colored = compare('separate material bindings');
  second.color.setHex(0x10b12a);
  assert.ok(!colored.equals(compare('second binding changed')));
  o.scale.x *= -1;
  for (let j = 0; j < 5; j++) f();
  assert.equal(r.frame.describe(true).scene.nativeSpanDraws, items.length - 3);
  compare('mirrored mesh splits interleaved draws');
  o.scale.x *= -1;
  items[0].visible = false;
  compare('replaced only one of the representatives');
  items[0].visible = true;
  // Three's observer compares shared properties once per render. Use
  // separate materials to express the expected change at exactly item 14.
  const untouched = pixels();
  const after = second.clone();
  after.roughness = .73;
  let expected;
  r.records.enabled = false;
  try {
    for (let i = 14; i < items.length; i += 2) items[i].material = after;
    expected = pixels();
  } finally {
    for (let i = 14; i < items.length; i += 2) items[i].material = second;
    after.dispose();
    r.records.enabled = true;
  }
  assert.ok(!untouched.equals(expected), 'the change affects the reference');
  for (let j = 0; j < 5; j++) f();
  items[14].onBeforeRender = () => { second.roughness = .73; };
  for (let j = 0; j < 3; j++) {
    second.roughness = .24;
    assert.ok(pixels().equals(expected), 'material changed inside callback ' + j);
  }
  delete items[14].onBeforeRender;
  second.roughness = .24;
  for (let i = 0; i < 16; i += 2) items[i].visible = false;
  compare('a temporary value must not survive a new representative');
  for (let i = 0; i < 16; i += 2) items[i].visible = true;
  assert.ok(pixels().equals(untouched), 'material restored after callback');
  for (const o of items) { o.geometry = geometries[0]; o.renderOrder = 0; }
  for (let i = 0; i < 7; ++i) f();
  const shared = r.frame.describe(true).scene;
  console.log('shared geometry', { merged: shared.mergedDraws, replay: shared.nativeSpanDraws });
  assert.equal(shared.mergedDraws, 0);
  assert.equal(shared.nativeSpanDraws, items.length - 2, 'a rejected merge must not block ordered replay');
  compare('same geometry and alternating materials, default order');
  for (let i = 16; i < items.length; ++i) items[i].material = second;
  for (let i = 0; i < 6; ++i) f();
  const tail = r.frame.describe(true).scene;
  assert.equal(tail.mergedDraws, 15, 'the compatible suffix keeps instance priority');
  assert.equal(tail.nativeSpanDraws, 14);
  const grouped = pixels();
  r.setRenderObjectFunction(function (o, ...args) { this.renderObject(o, ...args); });
  try { assert.ok(pixels().equals(grouped), 'compatible suffix agrees with separate draws'); }
  finally { r.setRenderObjectFunction(null); }
  assert.equal(r.frame.describe().memory.aliasViolations, 0);
}
function measure() {
  const meter = new RenderMeter();
  r._nativeDrawing.resident.timer = meter;
  const samples = [];
  for (let i = -65; i < 160; ++i) {
    camera.position.x = Math.sin(i * .045) * .08;
    items[3].rotation.y = i * .013;
    f();
    const stages = meter.take();
    if (i >= 0) samples.push({ stages });
  }
  const scene = r.frame.describe(true).scene;
  console.log('result', JSON.stringify({ ...stageTimings(samples).submit, count: items.length,
    fast: scene.fast, js: scene.js, spanDraws: scene.nativeSpanDraws, words: scene.nativeSpanWords,
    uniforms: [scene.uniformUploadBytes, scene.uniformReuseBytes, scene.uniformDescriptorReuses, scene.uniformResidentBytes, scene.uniformResidentHits] }));
}
try { if (bench) measure(); else exercise(); }
finally {
  basic.dispose(); lit.dispose(); second.dispose();
  for (const g of geometries) g.dispose();
  await r.dispose();
}
const receipt = native.gpuValidationReceipt(false);
assert.equal(receipt.counts.corruption + receipt.counts.error, 0);
assert.equal(receipt.outstanding.total + receipt.liveHandles, 0);
assert.equal(receipt.unreleasedAtShutdown.resHandles + receipt.unreleasedAtShutdown.uniforms, 0);
assert.equal(receipt.observed.deviceLost, false);
console.log('resident-span-check: ok', receipt.adapter, receipt.observed, receipt.counts);
