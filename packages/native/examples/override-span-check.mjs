// Each opaque PBR object owns a material. Their auxiliary passes still
// share one solid override, until a real coverage or hook boundary.
import '../src/register.js';
import assert from 'node:assert/strict';
const { createEngine, runFrames, THREE: T } = await import('../src/index.js');
const { native } = await import('../src/addon.js');
const e = createEngine({ headless: true, width: 224, height: 144, urlState: false,
  renderProfile: { lighting: 'default', exposure: 'fixed' }, autoExposure: false,
  quality: { preset: 'high', rt: false, ddgi: false, upscaler: 'off', log: false } });
const { renderer: r, scene, camera } = e;
const map = new T.DataTexture(new Uint8Array([255,229,207,255, 118,133,167,0]),2,1);
map.needsUpdate = true;
const geo = new T.BoxGeometry(.76, 1, .76);
const parts = Array.from({ length: 36 }, (_, i) => {
  const props = { map, color: 0x607080 + i*0x020104 };
  const material = i % 3 ? new T.MeshStandardMaterial(props) : new T.MeshBasicMaterial(props);
  const o = new T.Mesh(geo, material);
  o.position.set(i % 6 - 2.5, .55, Math.floor(i/6) - 2.5);
  o.receiveShadow = o.castShadow = true;
  o.renderOrder = i + 1;
  scene.add(o);
  return o;
});
const ground = new T.Mesh(new T.BoxGeometry(10, .1, 9), new T.MeshStandardMaterial());
ground.receiveShadow = true;
scene.add(ground);
camera.position.set(1, 7, 10);
camera.lookAt(0, 0, 0);
const step = async () => {
  // Exercise submissions even when all depths could be reused.
  for (const l of e._cascades.lights) if (l.shadow.map)
    r._nativeDrawing.cascades.written(l.shadow.map.depthTexture);
  await runFrames(e, 1);
  const f = r.frame.describe(true);
  assert.equal(f.memory.aliasViolations, 0);
  return f.scene;
};
const pixels = () => [Buffer.from(r.readPixels()), ...e._cascades.lights.map(({ shadow }) => {
  const { width, height, depthTexture } = shadow.map;
  return Buffer.from(native.readTexture(r.backend.get(depthTexture).id, width, height, { width, height, raw: true }));
})];
async function compare(label) {
  const actual = await step();
  const original = pixels();
  r.records.enabled = false;
  try {
    const ref = await step();
    console.log(label, JSON.stringify({ lists: actual.jsListItems, dispatch: actual.jsObjectDispatches,
      checks: actual.jsDrawChecks, guide: actual.guideSpanDraws, shadow: actual.shadowSpanDraws,
      js: actual.js, fast: actual.fast, reference: ref.jsObjectDispatches, reasons: actual.reasons }));
    assert.equal(actual.shadowDraws, ref.shadowDraws);
    assert.equal(actual.mainDraws, ref.mainDraws);
    assert.equal(actual.aoGuideDraws, ref.aoGuideDraws);
    for (const [i, p] of pixels().entries()) assert.ok(original[i].equals(p), label + ' image/depth ' + i);
    assert.equal(ref.nativeSpanDraws, 0);
    assert.equal(actual.jsObjectDispatches + actual.jsSpanItems, ref.jsObjectDispatches);
  } finally { r.records.enabled = true; }
  return actual;
}
try {
  await e.start();
  r.backend._stream.step = false;
  await runFrames(e, 16);
  for (let i = 0; i < 4; ++i) await step();
  const warm = await compare('distinct sources');
  assert.ok(warm.guideSpanDraws >= parts.length - 1, 'solid guide spans cross material changes');
  assert.ok(warm.shadowSpanDraws >= parts.length - 1, 'solid shadow spans cross material changes');
  assert.ok(warm.jsObjectDispatches < warm.jsListItems / 2, 'fewer per-object JS dispatches');
  const pivot = parts[18], other = parts[9];
  pivot.material.alphaTest = .5;
  pivot.material.needsUpdate = true;
  other.material.shadowSide = T.BackSide;
  let hits = 0;
  parts[27].onBeforeShadow = () => { hits++; };
  await compare('cutout and shadow hook');
  assert.equal(hits, 2 * e._cascades.lights.length, 'each shadow hook ran once per cascade in both modes');
  pivot.material.alphaTest = 0;
  pivot.material.needsUpdate = true;
  other.material.shadowSide = null;
  delete parts[27].onBeforeShadow;
  for (let i = 0; i < 5; ++i) await step();
  const restored = await compare('restored');
  assert.ok(restored.guideSpanDraws >= parts.length - 1 && restored.shadowSpanDraws >= parts.length - 1);
} finally {
  scene.remove(ground, ...parts);
  ground.material.dispose(); ground.geometry.dispose();
  for (const o of parts) o.material.dispose();
  geo.dispose(); map.dispose();
  await e.dispose();
}
const v = native.gpuValidationReceipt(false);
assert.equal(v.counts.corruption + v.counts.error + v.liveHandles + v.outstanding.total + v.unreleasedAtShutdown.total, 0);
assert.equal(v.observed.deviceLost, false);
console.log('override-span-check: ok', v.observed, v.counts);
