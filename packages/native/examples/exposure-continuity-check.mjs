// Sweep a flat lit field through a histogram boundary with and without adaptation.
import assert from 'node:assert/strict';
import { createEngine, runFrames, THREE as T } from 'threedog-native/core';
const e = createEngine({ headless: true, width: 128, height: 96, warp: !process.argv.includes('--hardware'),
  saveDir: './out/exposure-continuity', renderProfile: { exposure: 'auto', toneMapping: 'none', lighting: 'none', ao: false },
  quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false } });
const mat = new T.MeshBasicMaterial();
const plane = new T.Mesh(new T.PlaneGeometry(30, 30), mat);
async function sample(ev, snap) {
  mat.color.setScalar(2 ** ev);
  if (snap) e.quality.resetExposure();
  await runFrames(e, 1);
  return Math.log2(await e.quality.readExposure());
}
try {
  e.scene.add(plane);
  e.camera.position.z = 5;
  await e.start();
  const errors = [];
  for (const boundary of [-3.25, -1.71875]) {
    for (const offset of [-0.03, -0.01, 0.01, 0.03]) {
      const ev = boundary + offset;
      const actual = await sample(ev, true);
      const expected = (Math.log2(0.18) - ev) * (ev < Math.log2(0.18) ? 0.45 : 0.8);
      console.log({ ev, actual, expected });
      errors.push(Math.abs(actual - expected));
    }
  }
  const first = await sample(-1.72875, true);
  let last = first;
  for (let i = 0; i < 30; i++) last = await sample(-1.70875, false);
  console.log({ maxErrorEV: Math.max(...errors), adaptedDeltaEV: last - first });
  assert.ok(Math.max(...errors) < 0.005);
  assert.ok(last < first - 0.002 && last > first - 0.02);
} finally {
  mat.dispose();
  plane.geometry.dispose();
  await e.dispose();
}
