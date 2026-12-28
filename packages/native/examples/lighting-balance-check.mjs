// Exercise the same surface through light mixing, camera-area blending and exposure.
import assert from 'node:assert/strict';
import { createEngine, runFrames, THREE as T } from 'threedog-native/core';
const e = createEngine({ headless: true, width: 128, height: 96, warp: !process.argv.includes('--hardware'),
  saveDir: './out/light-balance', renderProfile: { exposure: 'auto', toneMapping: 'none', lighting: 'none', ao: false },
  quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false } });
const mat = e.gfx.applyEffects(new T.MeshLambertNodeMaterial({ color: new T.Color(0.6, 0.3, 0.15) }), { clouds: false });
const plane = new T.Mesh(new T.PlaneGeometry(30, 30), mat);
const ambient = new T.AmbientLight(0xffffff, 1);
const sun = new T.DirectionalLight(0xffffff, 1);
sun.position.set(0, 0, 5);
const { areas, terms } = e.gfx;
const box = { min: [-10, -10, 0], max: [10, 10, 10] };
const base = areas.add({ name: 'base', box, blend: 0, exposure: { min: 1, max: 1 } });
const scaled = areas.scale(ambient);
async function check(label, expected, factor, exposure, owner = 'project') {
  await runFrames(e, 3);
  const p = (48 * 128 + 64) * 4;
  const rgb = Array.from(e.renderer.readPixels().slice(p, p + 3));
  const report = e.inspectLighting();
  const gain = await e.quality.readExposure();
  console.log(JSON.stringify({ label, rgb, gain, areas: report.areas, response: report.projectDiffuse, meter: report.exposure.metering }));
  assert.ok(Math.abs(gain - exposure) < 0.001 && report.exposure.metering.pinned);
  assert.equal(report.areas.ambient, factor);
  const ref = mat.color.clone().multiplyScalar(expected * exposure / Math.PI).convertLinearToSRGB().toArray();
  assert.ok(rgb.every((x, i) => Math.abs(x - 255 * ref[i]) < 3), label);
  assert.equal(report.projectDiffuse.receivers[owner], 1);
}
try {
  e.scene.add(plane, ambient, sun);
  e.camera.position.set(0, 0, 5);
  e.camera.lookAt(0, 0, 0);
  await e.start();
  const zero = n => n.mul(0);
  terms.overrideDiffuseResponse(zero);
  await check('direct off still receives ambient', 1, 1, 1);
  const style = terms.overrideDiffuseResponse({ direct: zero, indirect: rgb => rgb.mul(0.5) });
  assert.throws(() => terms.overrideDiffuseResponse({ indirect: rgb => rgb.dot(rgb) }), /vec3/);
  await check('indirect only', 0.5, 1, 1);
  const zone = areas.add({ name: 'zone', box: { ...box, max: [10, 10, 6] }, blend: 2,
    ambient: 0.5, exposure: { min: 0.25, max: 0.25 } });
  assert.throws(() => zone.set({ ambient: 0, exposure: { compensation: NaN } }), /compensation/);
  assert.throws(() => zone.set({ exposure: { min: 1e40, max: 1e40 } }), /multipliers/);
  assert.throws(() => zone.set({ exposure: { min: 1e-50 } }), /multipliers/);
  await check('halfway', 0.375, 0.75, 0.5);
  e.camera.position.z = 4;
  await check('inside', 0.25, 0.5, 0.25);
  zone.remove();
  await check('restored', 0.5, 1, 1);
  style.remove();
  terms.overrideDiffuseResponse({ indirect: rgb => rgb.mul(0) });
  await check('direct only', 1, 1, 1);
  const local = diffuseResponse => e.gfx.applyEffects(mat, { clouds: false, lighting: { diffuseResponse } });
  local(n => n.mul(0.5));
  await check('local direct keeps project indirect', 0.5, 1, 1, 'mixed');
  const revised = terms.overrideDiffuseResponse({ direct: zero, indirect: rgb => rgb.mul(0.25) });
  await check('project edit preserves local direct', 0.75, 1, 1, 'mixed');
  local({ indirect: rgb => rgb.mul(0.4) });
  await check('local indirect keeps project direct', 0.4, 1, 1, 'mixed');
  revised.remove();
  await check('removing project retains local indirect', 1.4, 1, 1, 'local');
  terms.overrideDiffuseResponse({ direct: zero, indirect: rgb => rgb.mul(0) });
  e.gfx.applyEffects(mat, { clouds: false, lighting: { diffuseResponse: { direct: n => n, indirect: rgb => rgb } } });
  await check('local replaces project', 2, 1, 1, 'local');
  base.remove();
  const meter = async () => {
    e.quality.resetExposure();
    await runFrames(e, 3);
    assert.equal(e.inspectLighting().exposure.metering.pinned, false);
    return e.quality.readExposure();
  };
  const auto = await meter();
  const brighter = areas.add({ box, exposure: { compensation: 1 } });
  const plusOne = await meter();
  brighter.remove();
  const original = await meter();
  console.log(JSON.stringify({ auto, plusOne, original }));
  assert.ok(auto > 0 && Math.abs(plusOne / auto - 2) < 0.02 && Math.abs(original / auto - 1) < 0.02);
  // Isolate environment diffuse from environment reflection on the same surface.
  const lock = areas.add({ box, exposure: { min: 1, max: 1 } });
  const env = new T.DataTexture(new Float32Array(64 * 32 * 4).fill(0.45), 64, 32, T.RGBAFormat, T.FloatType);
  env.mapping = T.EquirectangularReflectionMapping;
  env.colorSpace = T.LinearSRGBColorSpace;
  env.minFilter = env.magFilter = T.LinearFilter;
  env.needsUpdate = true;
  const standard = e.gfx.applyEffects(new T.MeshStandardNodeMaterial({ roughness: 0.45 }), { clouds: false });
  const sample = async () => {
    await runFrames(e, 4);
    return e.renderer.readPixels()[(48 * 128 + 64) * 4];
  };
  try {
    plane.material = standard;
    sun.intensity = ambient.intensity = 0;
    e.scene.environment = env;
    const specularOnly = await sample();
    const normal = terms.overrideDiffuseResponse(n => n);
    const dielectric = await sample();
    standard.metalness = 1;
    const metal = await sample();
    normal.remove();
    terms.overrideDiffuseResponse({ indirect: rgb => rgb.mul(0) });
    const styledMetal = await sample();
    console.log(JSON.stringify({ specularOnly, dielectric, metal, styledMetal }));
    assert.ok(specularOnly > 3 && dielectric > specularOnly + 30, 'environment diffuse separated from specular');
    assert.ok(metal > 40 && Math.abs(metal - styledMetal) <= 2, 'metal reflections survive');
  } finally {
    lock.remove();
    plane.material = mat;
    e.scene.environment = null;
    env.dispose();
    standard.dispose();
  }
  console.log('PASS diffuse balance and area exposure');
} finally {
  base.remove();
  scaled.remove();
  mat.dispose();
  plane.geometry.dispose();
  sun.dispose();
  ambient.dispose();
  await e.dispose();
}
