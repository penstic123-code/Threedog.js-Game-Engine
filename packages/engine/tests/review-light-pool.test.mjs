import test from 'node:test';
import assert from 'node:assert/strict';
import { Scene, MeshStandardMaterial, Object3D } from 'three';
import { createLightPool } from '../../native/src/lightPool.js';
import { addSource, isGlowMaterial } from '../modules/lights/sources.js';
import { Areas } from '../render/areas.js';

test('areas retain a scene only while its ambient light is scaled', () => {
  const scene = new Scene(), engine = { scene, onBeforeDraw: () => ({ remove() {} }) };
  const areas = new Areas(engine), camera = new Object3D();
  const area = areas.add({ box: { min: [-1,-1,-1], max: [1,1,1] }, ambient: 0.5 });
  areas._frame(camera);
  assert.equal(scene.environmentIntensity, 0.5);
  area.remove();
  areas._frame(camera);
  assert.equal(scene.environmentIntensity, 1);
  engine.scene = new Scene();
  areas._frame(camera);
  assert.notEqual(areas._env?.scene, scene);
  areas.dispose();
});

function fixture(t, config) {
  const pool = createLightPool(new Scene(), { point: 1, every: 0, fade: 1, ...config });
  t.after(() => pool.dispose());
  return pool;
}

test('removed browser light cannot acquire a glow owner again', () => {
  const pool = { groups: [{ type: 'point' }], sources: [], seq: 1, lit: s => s.intensity };
  const m = new MeshStandardMaterial();
  const light = addSource(pool, [0,0,0], { glow: m });
  assert.ok(isGlowMaterial(m));
  light.remove();
  assert.equal(light.set({ glow: m }), light);
  light.remove();
  assert.ok(!isGlowMaterial(m));
  m.dispose();
});

test('removed source fades at the last position and clears its steady GI intensity', t => {
  const pool = fixture(t);
  const a = pool.add([1,0,0], { intensity: 4 });
  pool.add([20,0,0]);
  pool.update(1);
  const light = a.light;
  assert.equal(light.position.x, 1);
  a.remove();
  pool.update(0.5);
  assert.equal(light.position.x, 1);
  assert.equal(light.intensity, 2);
  pool.update(0.5);
  assert.equal(light.intensity, 0);
  assert.equal(light.userData.steadyIntensity, 0);
  pool.update(1);
  assert.equal(light.position.x, 20);
  pool.setRestir(true);
  assert.equal(light.userData.steadyIntensity, 0);
  pool.setRestir(false);
  pool.update(1);
  assert.equal(light.userData.steadyIntensity, 1);
});

test('released slot does not keep a steady GI light', t => {
  const pool = fixture(t);
  const a = pool.add([0,0,0]);
  pool.update(1);
  const l = a.light;
  a.remove();
  pool.update(1);
  assert.equal(l.userData.steadyIntensity, 0);
});

test('released native handle cannot overwrite a reused record', t => {
  const pool = fixture(t);
  const a = pool.add([1,0,0]);
  a.remove();
  const b = pool.add([2,0,0]);
  a.set({ position: [9,0,0] }).remove();
  assert.equal(pool.store.raw[0], 2);
  b.set({ position: [3,0,0] });
  assert.equal(pool.store.raw[0], 3);
});

test('rejected adds retain neither store records nor glow or update subscriptions', t => {
  const pool = fixture(t);
  const glow = new MeshStandardMaterial();
  assert.throws(() => pool.add(null, { glow }), /position/);
  assert.throws(() => pool.add([0,0,0], { glow, flicker() { throw Error('bad flicker'); } }), /bad flicker/);
  assert.equal(pool.count, 0);
  assert.equal(pool.store.n, 0);
  assert.ok(!isGlowMaterial(glow));
  pool.update(1);
  glow.dispose();
});

test('spot follows a moving target without a moving source, then stops following', t => {
  const pool = fixture(t, { spot: 1 });
  const target = new Object3D();
  target.position.x = 1;
  const a = pool.add([0,0,0], { type: 'spot', target });
  pool.update(1);
  assert.equal(a.light.target.position.x, 1);
  target.position.set(0,0,1);
  pool.update(1);
  assert.equal(a.light.target.position.z, 1);
  a.set({ target: null });
  target.position.set(1,0,0);
  pool.update(1);
  assert.equal(a.light.target.position.y, -1);
});

test('a flicker callback may replace its own source without corrupting the successor', t => {
  const pool = fixture(t);
  let a;
  a = pool.add([1,0,0], { flicker() {
    if (a) { a.remove(); pool.add([7,0,0]); }
    return 1;
  } });
  pool.update(1);
  assert.equal(pool.store.raw[0], 7);
  assert.equal(pool.count, 1);
});

test('spotlights sharing a target read its world position once per update', t => {
  const pool = fixture(t, { spot: 2 });
  let reads = 0;
  const target = new Object3D();
  target.getWorldPosition = function(out) { reads++; return superPosition.call(this, out); };
  const superPosition = Object3D.prototype.getWorldPosition;
  const a = pool.add([0,0,0], { type: 'spot', target });
  const b = pool.add([0,1,0], { type: 'spot', target });
  target.position.set(0,0,1);
  reads = 0;
  pool.update(1);
  assert.equal(reads, 1);
  assert.equal(a.light.target.position.z, 1);
  assert.ok(b.light.target.position.z > 0);
});
