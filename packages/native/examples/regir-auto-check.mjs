import assert from 'node:assert/strict';
import '../src/register.js';
import { isolateTestSession, tempProject } from './fixtures/tempProject.mjs';

isolateTestSession();
const root = tempProject('regir-auto-');
const { createEngine, THREE: T } = await import('../src/core.js');
const { describeRegir } = await import('../src/raytracing.js');
const disabled = process.env.THREEDOG_NATIVE_RT_DISABLE === '1';
const e = createEngine({
  headless: true, width: 128, height: 96, saveDir: root, devRoot: root, dev: false, tools: true,
  name: 'regir-auto', lights: false, quality: { preset: 'low', rt: false, ddgi: true, upscaler: 'off', log: false },
});
const mesh = new T.Mesh(new T.BoxGeometry(2, 1, 2), new T.MeshStandardMaterial());
try {
  await e.start();
  e.scene.add(mesh);
  e.camera.position.set(2, 2, 4);
  e.camera.lookAt(0, 0, 0);
  const pool = Array.from({ length: 13 }, (_, i) => {
    const light = new T.PointLight(0xffffff, 3, 4);
    light.position.set(i * 0.3 - 2, 2, 0);
    e.scene.add(light);
    return light;
  });
  for (const count of [12, 13, 13, 12]) {
    pool.forEach((light, i) => { light.visible = i < count; });
    await e.dev.step(1 / 60);
    e.renderer.readPixels();
    const grid = describeRegir(e.renderer.backend);
    console.log(count, grid.why);
    assert.equal(e.faults.describe().count, 0);
    assert.equal(grid.on, count > 12 && !disabled);
    assert.equal(grid.slots > 0, grid.on);
    if (disabled && count > 12) assert.match(grid.why, /native-rt unavailable/);
  }
} finally {
  mesh.geometry.dispose();
  mesh.material.dispose();
  await e.dispose();
}
