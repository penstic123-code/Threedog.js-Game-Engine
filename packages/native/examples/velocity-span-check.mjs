// A separate camera and ordinary Three dispatch provide independent motion history.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three');
const { mrt, output, velocity } = await import('three/tsl');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');
const r = await new NativeRenderer({ width: 128, height: 64 }).init();
const stream = r.backend._stream;
stream.step = false;
const target = new T.RenderTarget(128, 64, { count: 2, type: T.HalfFloatType });
target.textures[0].name = 'output';
target.textures[1].name = 'velocity';
const scene = new T.Scene(), camera = new T.OrthographicCamera(-4, 4, 2, -2, .1, 30);
camera.position.z = 5;
const reference = camera.clone(), material = new T.MeshBasicMaterial();
const geometry = [new T.PlaneGeometry(.5, .5), new T.PlaneGeometry(.625, .5)];
const objects = Array.from({ length: 32 }, (_, i) => {
  const o = new T.Mesh(geometry[i % 2], material);
  o.position.set(i % 8 - 3.5, (i >> 3) - 1.5, 0);
  o.renderOrder = i + 1;
  scene.add(o);
  return o;
});
const read = () => r.readRenderTargetPixelsAsync(target, 0, 0, 128, 64, 1);
const world = process.argv.includes('--resident') ?
  (await import('../src/scene/residentViews.js')).attachRenderWorld(r, scene) : null;
function move(i, x, y) {
  const o = objects[i], position = o.position.clone().add(new T.Vector3(x, y, 0));
  if (world) world.edit(o).setTransform({ position });
  else o.position.copy(position);
}
function show(i, visible) {
  if (world) world.edit(objects[i]).setVisible(visible);
  else objects[i].visible = visible;
}
async function check(label, moving, expectedSpans) {
  reference.position.copy(camera.position);
  r.beginFrame();
  r.records.enabled = false;
  try { r.render(scene, reference); }
  finally { r.records.enabled = true; }
  const expected = await read();
  const before = stream.batchStats.spanDraws;
  const submit = stream.submit;
  let encoded = 0;
  stream.submit = function (...args) { ++encoded; return submit.apply(this, args); };
  try { r.render(scene, camera); }
  finally { stream.submit = submit; }
  const actual = await read();
  assert.ok(actual.every((v, i) => v === expected[i]), label + ' velocity pixels');
  assert.equal(actual.some((v, i) => i % 4 < 2 && (v & 0x7fff) !== 0), moving, label + ' motion');
  if (world) {
    const w = r.frame.describe().scene.renderWorld;
    if (label === 'step') assert.equal(w.draws, 0);
    if (['steady', 'pan', 'late mover', 'still again', 'first and last move'].includes(label)) {
      assert.equal(w.draws, objects.length, label + ' ' + JSON.stringify(w));
      const histories = { 'late mover': 1, 'still again': 1, 'first and last move': 2 };
      assert.equal(w.historyInputs, histories[label] ?? 0, label + ' history');
    }
  } else if (expectedSpans !== undefined) {
    const spanned = stream.batchStats.spanDraws - before;
    console.log(label, { spanned, encoded });
    assert.equal(spanned, expectedSpans, label + ' committed span members');
    if (expectedSpans) assert.equal(encoded, 1, 'only the representative is encoded individually');
  }
}
try {
  r.setRenderTarget(target);
  r.setMRT(mrt({ output, velocity }));
  for (let j = 0; j < 6; j++) await check('warm', false);
  await check('steady', false, 31);
  camera.position.x = .125;
  await check('pan', true, 31);
  move(29, 0, .125);
  await check('late mover', true, 0);
  await check('still again', false, 31);
  move(1, .125, 0);
  move(31, -.125, 0);
  await check('first and last move', true, 0);
  show(7, false);
  await check('hidden', false);
  move(7, 0, -.125);
  show(7, true);
  await check('reappears', true, 0);
  stream.step = true;
  await check('step', false, 0);
} finally {
  r.setRenderTarget(null); r.setMRT(null);
  target.dispose(); material.dispose();
  for (const g of geometry) g.dispose();
  await r.dispose();
}
const receipt = native.gpuValidationReceipt(false);
assert.equal(receipt.counts.error + receipt.counts.corruption, 0);
assert.equal(receipt.outstanding.total + receipt.liveHandles + receipt.unreleasedAtShutdown.total, 0);
assert.equal(receipt.observed.deviceLost, false);
console.log('velocity-span-check: ok', receipt.adapter, receipt.counts);
