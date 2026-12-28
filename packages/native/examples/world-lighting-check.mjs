import assert from 'node:assert/strict';
import { createEngine, THREE as T } from 'threedog-native/core';

const profile = {
  exposure: 'fixed', toneMapping: 'none', ao: false,
  sun: { color: 0xff0000, direction: [0, 0, 1], intensity: 1.8 },
  ambient: { sky: 0x0000ff, ground: 0x0000ff, intensity: 0.8 },
  fog: { color: 0x00ff00, near: 5, far: 10 },
};
const e = createEngine({ tools: true, width: 160, height: 120, headless: true, renderProfile: profile,
  quality: { preset: 'high', rt: false, ddgi: false, upscaler: 'off' }, saveDir: './out/world-lighting' });
const panel = e.gfx.mesh(new T.PlaneGeometry(24, 24), { color: 0xffffff, roughness: 1 });
async function sample(depth) {
  e.camera.position.z = depth;
  for (let i = 0; i < 8; i++) await e.dev.step(1 / 60);
  const i = 4 * (60 * 160 + 80);
  const rgb = Array.from(e.renderer.readPixels().slice(i, i + 3));
  const { sun, ambient, fog } = e.inspectLighting();
  console.log(JSON.stringify({ depth, rgb, sun, ambient, fog, gain: await e.quality.readExposure() }));
  assert.deepEqual(ambient, profile.ambient);
  assert.deepEqual(fog, profile.fog);
  assert.equal(sun?.intensity ?? 0, e.gfx.lights.sun.intensity);
  return rgb;
}
try {
  e.scene.add(panel);
  e.camera.position.set(0, 0, 3);
  e.camera.lookAt(0, 0, 0);
  await e.start();
  const lit = await sample(3);
  e.gfx.lights.sun.intensity = 0;
  const fill = await sample(3), far = await sample(12);
  assert.ok(lit[0] > 100 && lit[1] < 10 && lit[2] > 60);
  assert.ok(fill[0] < 10 && Math.abs(fill[2] - lit[2]) < 5);
  assert.ok(far[1] > 220 && far[0] < 10 && far[2] < 10);
} finally {
  await e.dispose();
  panel.geometry.dispose();
  panel.material.dispose();
}
