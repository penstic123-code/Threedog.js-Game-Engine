// Different source materials, same AO / shadow pass. Validate the bytes of
// every replay against Three, including alpha-cutout and moving geometry.
import assert from 'node:assert/strict';
import '../src/register.js';
import { exposureToEv100 } from '../../engine/render/units.js';
const T = await import('three/webgpu');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { Quality, presetSettings } = await import('../src/quality.js');
const r = await new NativeRenderer({ width: 240, height: 160 }).init();
r.shadowMap.enabled = true;
const q = new Quality(r, { rt: false, ddgi: false, upscaler: 'off', settings: () => presetSettings('low'),
  log: false, exposure: { ev100: exposureToEv100(1) } });
const scene = new T.Scene(), camera = new T.PerspectiveCamera(55, 1.5, .1, 40);
camera.position.set(0, 3, 6); camera.lookAt(0, 0, 0);
const sun = new T.DirectionalLight(0xffffff, 2);
sun.position.set(2, 5, 3); sun.castShadow = true;
scene.add(sun, sun.target, new T.HemisphereLight(0xffffcc, 0x667788, 1));
const geo = new T.BoxGeometry(), boxes = [];
for (let i = 0; i < 8; i++) {
  const Mat = i === 5 ? T.MeshBasicMaterial : T.MeshStandardMaterial;
  const m = new T.Mesh(geo, new Mat({ color: 0x992222 + i * 0x1111 }));
  m.position.set((i % 4 - 1.5) * 1.3, 0, i < 4 ? -1 : 1);
  m.castShadow = m.receiveShadow = true;
  if (i >= 6) { m.material.alphaTest = 0.5; m.material.opacity = i === 6 ? 0.2 : 0.9; }
  boxes.push(m); scene.add(m);
}
const table = r.records, attempt = table.tryFast;
let ao, shadow, cutout;
table.tryFast = function (object, material, ...args) {
  const fast = attempt.call(this, object, material, ...args);
  if (fast && r._currentSourceMaterial) {
    if (r._currentSourceMaterial.alphaTest > 0) cutout++;
    else if (material.isShadowPassMaterial) shadow++;
    else if (material === q._aoPrePass.overrideMaterial) ao++;
  }
  return fast;
};
function draw() {
  ao = shadow = cutout = 0;
  r.beginFrame(); q.render(scene, camera);
  return Buffer.from(r.readPixels());
}
try {
  await q.prepare(scene, camera);
  draw(); draw();
  const before = draw();
  console.log({ ao, shadow, cutout });
  if (!r.backend._stream.step) {
    assert.ok(ao >= 4, 'reuse matrix-only AO across different sources');
    assert.ok(shadow >= 4, 'reuse opaque shadow draws across different sources');
    assert.equal(cutout, 0, 'cutout opacity stays source-specific');
  }
  boxes[3].rotation.y = .65;
  boxes[4].scale.x = -1;
  boxes[6].material.opacity = .95;
  boxes[7].material.opacity = .1;
  boxes[3].material.shadowSide = T.BackSide;
  const changed = draw();
  assert.ok(!changed.equals(before));
  table.enabled = false;
  assert.ok(draw().equals(changed), 'same pixels with replay disabled');
  table.enabled = true;
  table.probe = true;
  boxes[3].material.shadowSide = T.FrontSide;
  draw(); draw();
  assert.deepEqual(table.probeLog, [], 'uniform and draw bytes match Three');
  assert.equal(r.frame.describe().memory.aliasViolations, 0);
  console.log('Native override records OK');
} finally {
  await q.dispose(); await r.dispose();
}
