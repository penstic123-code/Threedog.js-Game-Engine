// A camera leaves a dark room for a bright backdrop. Check the subject and backdrop independently.
import assert from 'node:assert/strict';
import { createEngine, runFrames, THREE as T } from 'threedog-native/core';
const e = createEngine({ headless: true, warp: !process.argv.includes('--hardware'), width: 128, height: 96,
  saveDir: './out/exposure-areas', renderProfile: { lighting: 'none', exposure: 'auto', toneMapping: 'none', ao: false },
  quality: { preset: 'low', upscaler: 'off', rt: false, ddgi: false, log: false } });
const wall = new T.Mesh(new T.PlaneGeometry(100, 100), new T.MeshBasicMaterial());
const box = { min: [-5, -5, 1], max: [5, 5, 5] };
const areas = e.gfx.areas;
async function frame(label, z) {
  e.camera.position.set(0, 0, z);
  e.camera.lookAt(0, 0, 0);
  await runFrames(e, 1);
  const pixels = e.renderer.readPixels();
  const gain = await e.quality.readExposure();
  const state = { label, z: e.camera.position.z, weights: areas.list(), gain, subject: pixels[4 * (48 * 128 + 64)], sky: pixels[4 * (48 * 128 + 2)],
    ...e.inspectLighting().exposure.metering };
  console.log(JSON.stringify(state));
  return state;
}
try {
  wall.material.color.setScalar(0.005);
  e.scene.add(wall);
  e.scene.background = new T.Color().setScalar(8);
  e.camera.position.z = 6;
  await e.start();
  e.quality.resetExposure();
  const dark = await frame('room', 6);
  wall.scale.x = 0.016;
  wall.material.color.setScalar(0.18);
  const zone = areas.add({ box, blend: 2, exposure: { min: 0.5, max: 1.25 } });
  const outside = await frame('exit', 3);
  zone.set({ exposure: { min: 2, max: 3 } });
  const entering = await frame('enter', 3);
  zone.remove();
  const base = areas.add({ box, blend: 0, exposure: { min: 4, max: 8 } });
  const cap = areas.add({ box, blend: 2, exposure: { max: 1 } });
  const half = await frame('overlap halfway', 4);
  const full = await frame('overlap inside', 3);
  cap.remove();
  const back = await frame('overlap restored', 3);
  base.remove();
  const floor = areas.add({ box, blend: 0, exposure: { min: 1, max: 2 } });
  const raise = areas.add({ box, blend: 2, exposure: { min: 8 } });
  const inverse = await frame('minimum halfway', 4);
  raise.remove();
  floor.remove();
  const lock = areas.add({ box, blend: 0, exposure: { min: 1.25, max: 1.25 } });
  const pinned = await frame('fractional lock', 3);
  lock.remove();
  assert.ok(pinned.pinned && pinned.gain === 1.25);
  assert.ok(dark.gain > 3);
  assert.ok(outside.gain <= 1.25001 && outside.sky === 255 && outside.subject < 140);
  assert.ok(entering.gain >= 1.99999 && entering.gain <= 3);
  assert.ok(Math.abs(half.min - 2) < 1e-5 && Math.abs(half.max - Math.sqrt(8)) < 1e-5);
  assert.ok(full.pinned && full.gain === 1);
  assert.ok(back.min === 4 && back.max === 8 && back.gain >= 4);
  assert.ok(Math.abs(inverse.min - Math.sqrt(8)) < 1e-5 && inverse.max === 4);
} finally {
  wall.geometry.dispose();
  wall.material.dispose();
  await e.dispose();
}
