// Camera grading must not be baked into the lighting subsequently graded by the view.
import assert from 'node:assert/strict';
import { createEngine, runFrames, THREE as T } from 'threedog-native/core';
const e = createEngine({ headless: true, width: 128, height: 96, warp: !process.argv.includes('--hardware'),
  saveDir: './out/probe-response', renderProfile: { exposure: 'fixed', toneMapping: 'none', lighting: 'none', ao: false },
  quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false } });
const mat = e.gfx.applyEffects(new T.MeshLambertNodeMaterial({ side: T.BackSide }), { clouds: false });
const room = new T.Mesh(new T.BoxGeometry(10,10,10), mat);
const ambient = new T.AmbientLight(0xffffff, 1);
const scale = e.gfx.areas.scale(ambient);
const box = { min: [-1,-1,-1], max: [1,1,1] };
async function measure() {
  await runFrames(e, 3);
  const view = e.renderer.readPixels()[(48 * 128 + 64) * 4];
  const grid = await e.gfx.probes.bake({ bounds: box, spacing: 2, resolution: 8, refine: 1 });
  try { return { view, dc: grid.sample(new T.Vector3()).coefficients[0].x, light: ambient.intensity }; }
  finally { grid.remove(); }
}
try {
  e.scene.add(room, ambient);
  e.camera.position.set(0, 0, 0);
  await e.start();
  const base = await measure();
  const zone = e.gfx.areas.add({ box, ambient: 0.5 });
  const area = await measure();
  zone.remove();
  const style = e.gfx.terms.overrideDiffuseResponse({ indirect: rgb => rgb.mul(0.25) });
  const styled = await measure();
  style.remove();
  const restored = await measure();
  const point = new T.PointLight(0xffffff, 25);
  e.scene.add(point);
  ambient.intensity = 0;
  const direct = await measure();
  const suppress = e.gfx.terms.overrideDiffuseResponse(n => n.mul(0));
  const suppressed = await measure();
  suppress.remove();
  point.dispose();
  console.log(JSON.stringify({ base, area, styled, restored, direct, suppressed }));
  assert.ok(direct.view > 60 && suppressed.view < 5 && direct.dc > 0.1);
  assert.ok(Math.abs(suppressed.dc / direct.dc - 1) < 0.01, 'direct response leaked into probe');
  assert.ok(base.dc > 0.1 && base.view > area.view && area.view > styled.view && area.light === 0.5);
  assert.ok(Math.abs(restored.view - base.view) <= 2);
  for (const sample of [area, styled, restored]) assert.ok(Math.abs(sample.dc / base.dc - 1) < 0.01, 'view leaked into probe');
  e.scene.remove(point);
  const sun = new T.DirectionalLight(0xffffff, 0.4);
  sun.position.set(1, 2, 3);
  e.scene.add(sun);
  e.camera.lookAt(3, 0, -5);
  const clean = await measure();
  e.gfx.applyEffects(mat, { clouds: false, lighting: { rim: { color: 0xffffff, strength: 1, power: 1 } } });
  const rim = await measure();
  console.log(JSON.stringify({ clean, rim }));
  sun.dispose();
  assert.ok(rim.view > clean.view + 20 && clean.dc > 0.01);
  assert.ok(Math.abs(rim.dc / clean.dc - 1) < 0.01, 'rim leaked into probe');
  console.log('PASS independent probe lighting');
} finally {
  scale.remove();
  room.geometry.dispose();
  mat.dispose();
  await e.dispose();
}
