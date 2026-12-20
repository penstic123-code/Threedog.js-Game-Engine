import '../src/register.js';
import assert from 'node:assert/strict';
const { Scene, DirectionalLight, DataUtils } = await import('three/webgpu');
const { staticDaylight } = await import('../tools/staticDaylight.mjs');
const { createAtmosphere } = await import('../../engine/modules/sky/atmosphere.js');

const scene = new Scene(), sun = new DirectionalLight();
assert.throws(() => staticDaylight(scene), /one directional/);
scene.add(sun);
sun.position.set(0, 0, 0);
assert.throws(() => staticDaylight(scene), /undefined/);
sun.position.set(1, 1, 0);
const a = staticDaylight(scene).map;
assert.equal(scene.environment, a);
assert.equal(scene.background, a);
assert.ok(Math.abs(createAtmosphere().sunAt(Math.PI / 4).illuminance - sun.intensity) < 1e-6);
sun.position.set(0, 1, 1);
const b = staticDaylight(scene).map;
const { data, width, height } = a.image;
let changed = 0;
for (let i = 0; i < data.length; i++) {
  const v = DataUtils.fromHalfFloat(data[i]);
  assert.ok(Number.isFinite(v) && v >= 0);
  const row = Math.floor(i / (width * 4)) * width * 4;
  const j = row + (i - row + width) % (width * 4);
  assert.ok(Math.abs(v - DataUtils.fromHalfFloat(b.image.data[j])) <= Math.max(1e-5, v * 0.002));
  if (data[i] !== b.image.data[i]) changed++;
}
assert.ok(changed > width * height / 4);
scene.add(new DirectionalLight());
assert.throws(() => staticDaylight(scene), /one directional/);
assert.equal(scene.environment, b);
a.dispose();
b.dispose();
console.log('static daylight passed');
