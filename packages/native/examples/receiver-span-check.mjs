// Native Quality, textured PBR receivers and a real cascaded sun. Pending
// render-level work remains owned by Three's NodeFrame.
import '../src/register.js';
import assert from 'node:assert/strict';
const { createEngine, runFrames, THREE: T } = await import('../src/index.js');
const { native } = await import('../src/addon.js');
const ddgi = process.argv.includes('--ddgi');
const e = createEngine({ headless: true, width: 288, height: 176, batching: false, urlState: false,
  renderProfile: { lighting: 'default', exposure: 'fixed' }, autoExposure: false,
  quality: { preset: 'high', rt: false, ddgi, upscaler: 'off', log: false } });
const { scene, camera, renderer: r } = e;
const geo = new T.BoxGeometry(.95, .2, .96), map = new T.DataTexture(new Uint8Array([238,175,156,255]),1,1);
map.needsUpdate = true;
const m = new T.MeshStandardMaterial({ color: 0xffedde, map });
const block = new T.Mesh(new T.BoxGeometry(.8, 2, .9), new T.MeshStandardMaterial());
block.castShadow = true;
block.position.y = 1;
scene.add(block);
const objects = Array.from({ length: 48 }, (_, i) => {
  const o = new T.Mesh(geo, m);
  o.receiveShadow = true;
  o.position.set(i%8 - 3.5, 0, Math.floor(i/8)-2.5);
  o.renderOrder = 1 + i;
  scene.add(o);
  return o;
});
camera.position.set(2, 6, 10); camera.lookAt(0, 0, 0);
async function draw() {
  await runFrames(e, 1);
  const f = r.frame.describe(true);
  assert.equal(f.memory.aliasViolations, 0);
  return f.scene;
}
try {
  await e.start();
  r.backend._stream.step = false;
  await runFrames(e, 28);
  const initial = await draw();
  const actual = Buffer.from(r.readPixels());
  console.log('receiver', { ddgi: !!r.engineGI?.ddgi, lights: e._cascades?.lights.length, main: initial.mainDraws,
    spans: initial.nativeSpanDraws, guide: initial.guideSpanDraws, fast: initial.fast, js: initial.js, reasons: initial.reasons });
  assert.equal(!!r.engineGI?.ddgi, ddgi);
  assert.ok(e._cascades?.lights.length > 1);
  assert.ok(initial.nativeSpanDraws - initial.guideSpanDraws - initial.shadowSpanDraws >= objects.length-1,
    'shared shadow receivers can submit together');
  assert.ok(initial.guideSpanDraws >= objects.length-1, 'the real AO override also shares the ordered draw path');
  assert.ok(!initial.reasons.some(x => x.reason === 'render callback'), 'the stock AO override is not a custom material hook');
  if (!ddgi) {
    r.records.enabled = false;
    try { await draw(); assert.ok(Buffer.from(r.readPixels()).equals(actual), 'original renderer pixels'); }
    finally { r.records.enabled = true; }
  }
  block.position.x = 1.8;
  map.image.data[1] = 80; map.needsUpdate = true;
  const updated = await draw();
  assert.ok(updated.shadowDraws > 0);
  const changed = Buffer.from(r.readPixels());
  assert.ok(!actual.equals(changed));
  if (!ddgi) {
    r.records.enabled = false;
    try { await draw(); assert.ok(Buffer.from(r.readPixels()).equals(changed), 'current shadow and changed texture'); }
    finally { r.records.enabled = true; }
  }
} finally {
  scene.remove(block, ...objects);
  block.geometry.dispose(); block.material.dispose(); geo.dispose(); m.dispose(); map.dispose();
  await e.dispose();
}
const v = native.gpuValidationReceipt(false);
assert.equal(v.counts.corruption + v.counts.error + v.liveHandles + v.outstanding.total + v.unreleasedAtShutdown.total, 0);
assert.equal(v.observed.deviceLost, false);
console.log('receiver-span-check: ok', v.observed, v.counts);
