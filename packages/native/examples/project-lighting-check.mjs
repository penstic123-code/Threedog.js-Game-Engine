// Verify the public terms lifecycle and the actual rendered response on a live material.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';
import { createEngine, runFrames, THREE as T, TSL } from 'threedog-native/core';
const { terrainMaterial } = await import('../../engine/render/materials.js');
const { cloneMaterial, materialPatches, patchesOf } = await import('../../engine/render/patches.js');
let liveScope, engineExitDisposals;
const e = createEngine({ headless: true, assets: { bake: false }, width: 128, height: 96, warp: !process.argv.includes('--hardware'),
  saveDir: './out/project-lighting', renderProfile: { exposure: 'fixed', toneMapping: 'none', lighting: 'none', ao: false },
  quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false } });
const { applyEffects, terms } = e.gfx;
const material = new T.MeshLambertNodeMaterial();
const root = new T.Group();
const geometry = new T.BoxGeometry();
const second = new T.MeshStandardMaterial();
const sign = new T.MeshBasicMaterial();
const slots = [material, sign, second, material];
const nested = new T.Group();
nested.add(new T.Mesh(geometry, slots));
root.add(nested);
assert.equal(applyEffects(root, { clouds: false }), root);
assert.equal(nested.children[0].material, slots);
const copy = cloneMaterial(material);
const ground = terrainMaterial(new T.MeshStandardMaterial(), e);
const outside = new T.MeshStandardMaterial();
const local = outside.clone();
const toon = new T.MeshToonNodeMaterial();
const surface = new T.Mesh(new T.PlaneGeometry(12, 12), material);
const light = new T.DirectionalLight(0xffffff, 2);
const enrolled = m => materialPatches(m).includes('projectDiffuseResponse');
const read = async () => {
  await runFrames(e, 3);
  return e.renderer.readPixels()[4 * (48 * 128 + 64)];
};
const zero = n => n.mul(0);
try {
  light.position.set(2, 0, 4);
  e.scene.add(surface, light);
  e.camera.position.set(0, 0, 5);
  e.camera.lookAt(0, 0, 0);
  await e.start();
  const plain = await read();
  const twin = new T.Mesh(surface.geometry, material);
  const outsideTwin = new T.Mesh(surface.geometry, material);
  const sticker = new T.Mesh(surface.geometry, sign);
  twin.visible = sticker.visible = false;
  e.scene.add(twin, sticker);
  assert.throws(() => terms.overrideDiffuseResponse({bands: 1}, {root:e.scene}), /bands/);
  const grouped = terms.overrideDiffuseResponse({bands:3}, {root:e.scene});
  assert.equal(surface.material, twin.material);
  assert.notEqual(surface.material, outsideTwin.material);
  assert.equal(sticker.material,sign);
  const quantized = await read();
  assert.ok(quantized > plain + 3, JSON.stringify({plain,quantized}));
  twin.material = second;
  grouped.remove();
  assert.equal(surface.material,material);
  assert.equal(twin.material,second);
  assert.equal(await read(),plain);
  e.scene.remove(twin, sticker);
  console.log({plain,quantized});
  assert.throws(() => terms.overrideDiffuseResponse({surface: c => c.cosine}), /vec3/);
  const pass = terms.overrideDiffuseResponse({surface: c => c.direct.add(c.indirect)});
  assert.ok(Math.abs(await read() - plain) < 2);
  const mask = terms.overrideDiffuseResponse({surface: c => c.albedo.mul(0)}, {mesh:surface});
  assert.ok(await read() < 3);
  mask.remove();
  assert.ok(Math.abs(await read() - plain) < 2);
  pass.remove();
  mkdirSync(resolve('out'), { recursive: true });
  const file = join(mkdtempSync(resolve('out', '3dog-curve-')), 'surface.obj');
  writeFileSync(file, 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
  const imported = await e.assets.model(file, { raw: true });
  const original = imported.getObjectByProperty('isMesh', true).material;
  assert.ok(!enrolled(original));
  const first = terms.overrideDiffuseResponse(zero);
  assert.ok([material, copy, ground, original, second].every(enrolled));
  assert.deepEqual(materialPatches(sign), []);
  assert.deepEqual(materialPatches(second), ['projectDiffuseResponse']);
  const broken = new T.Group();
  const fresh = new T.MeshStandardNodeMaterial();
  const bad = new T.MeshStandardNodeMaterial();
  const { patchMaterial } = await import('../../engine/render/patches.js');
  patchMaterial(bad, [{ name: 'projectDiffuseResponse', slot: 'color', tsl: c => c.color }]);
  broken.add(new T.Mesh(geometry, [fresh, bad]));
  assert.throws(() => applyEffects(broken, { wind: 0.1 }), /reserved/);
  assert.deepEqual(materialPatches(fresh), []);
  assert.deepEqual(materialPatches(bad), ['projectDiffuseResponse']);
  assert.throws(() => applyEffects(new T.Mesh(geometry, sign)), /no eligible/i);
  assert.ok(await e.assets.reload(file));
  const replacement = imported.getObjectByProperty('isMesh', true).material;
  assert.notEqual(replacement, original);
  assert.ok(enrolled(replacement));
  surface.material = replacement;
  const importedDark = await read();
  surface.material = material;
  assert.ok(materialPatches(ground).includes('season'));
  applyEffects(toon, { clouds: false });
  assert.ok(!enrolled(toon));
  applyEffects(local, { clouds: false });
  assert.ok(enrolled(local) && !enrolled(outside));
  const dark = await read();
  const before = patchesOf(material);
  assert.throws(() => terms.overrideDiffuseResponse(() => TSL.vec3(1)), /float node/);
  assert.throws(() => applyEffects(material, { wind: 0.2, patches: [
    { name: 'projectDiffuseResponse', slot: 'color', tsl: c => c.color },
  ] }), /reserved/);
  assert.deepEqual(patchesOf(material), before);
  applyEffects(local, { clouds: false, lighting: { diffuseResponse: n => n } });
  assert.ok(!enrolled(local));
  const latest = terms.overrideDiffuseResponse(n => n.mul(0.5));
  first.remove();
  assert.ok(!enrolled(fresh));
  fresh.dispose();
  bad.dispose();
  const half = await read();
  assert.ok(!enrolled(local) && enrolled(ground));
  latest.remove();
  latest.remove();
  const restored = await read();
  const mate = new T.Mesh(surface.geometry, material);
  mate.position.set(2, 0, 0);
  const map = new T.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  map.needsUpdate = true;
  const countDispose = m => {
    let n = 0;
    m.addEventListener('dispose', () => { n++; });
    return () => n;
  };
  const mapDisposals = countDispose(map);
  const sourceDisposals = countDispose(material);
  material.map = map;
  material.needsUpdate = true;
  e.scene.add(mate);
  const readPair = async () => {
    await runFrames(e, 3);
    const pixels = e.renderer.readPixels();
    return [surface, mate].map(o => {
      const p = o.position.clone().project(e.camera);
      return pixels[4 * (48 * 128 + Math.floor((p.x * 0.5 + 0.5) * 128))];
    });
  };
  // Narrow planes keep their samples in disjoint screen regions.
  const pairGeometry = new T.PlaneGeometry(1, 1);
  const oldGeometry = surface.geometry;
  surface.geometry = mate.geometry = pairGeometry;
  const channel = (m, k) => patchesOf(m).find(p => p.name === 'projectDiffuseResponse')?.tsl.lighting[k];
  try {
    const litPair = await readPair();
    const scoped = terms.overrideDiffuseResponse(zero, { mesh: surface });
    const temporary = surface.material;
    const tempDisposals = countDispose(temporary);
    try {
      assert.notEqual(temporary, material);
      assert.equal(temporary.map, map);
      assert.equal(mate.material, material);
      assert.throws(() => terms.overrideDiffuseResponse(zero, { mesh: surface }), /remove the mesh response/);
      const scopedPair = await readPair();
      assert.ok(litPair[0] > 100 && litPair[1] > 100);
      assert.ok(scopedPair[0] < 5 && Math.abs(scopedPair[1] - litPair[1]) <= 2);
      const direct = n => n.mul(0.5), indirect = rgb => rgb.mul(0.75);
      const shared = terms.overrideDiffuseResponse({ direct, indirect });
      try {
        assert.equal(channel(temporary, 'diffuseResponse'), zero);
        assert.equal(channel(temporary, 'indirectResponse'), indirect);
        assert.equal(channel(material, 'diffuseResponse'), direct);
        assert.equal(channel(temporary, 'diffuseResponse'), zero);
      } finally { shared.remove(); }
    } finally { scoped.remove(); }
    scoped.remove();
    assert.equal(surface.material, material);
    assert.equal(mate.material, material);
    assert.equal(tempDisposals(), 1);
    assert.equal(mapDisposals(), 0);
    assert.equal(sourceDisposals(), 0);
    const returnedPair = await readPair();
    assert.ok(returnedPair.every((value, i) => Math.abs(value - litPair[i]) <= 2));
    const mesh = nested.children[0];
    const otherSlots = new T.Mesh(geometry, slots);
    const acrossSlots = terms.overrideDiffuseResponse(zero, { mesh });
    try {
      const next = mesh.material;
      assert.notEqual(next, slots);
      assert.equal(next[0], next[3]);
      assert.equal(next[1], sign);
      assert.notEqual(next[2], second);
      assert.equal(otherSlots.material, slots);
      next[1] = outside;
    } finally { acrossSlots.remove(); }
    assert.deepEqual(mesh.material, [material, outside, second, material]);
    mesh.material = slots;
    const externalTakeover = terms.overrideDiffuseResponse(zero, { mesh });
    mesh.material = [outside];
    externalTakeover.remove();
    assert.deepEqual(mesh.material, [outside]);
    mesh.material = slots;
    // Reserved patch on a later slot fails after the first copy was staged.
    const invalid = new T.MeshStandardMaterial();
    try {
      patchMaterial(invalid, [{ name: 'projectDiffuseResponse', slot: 'color', tsl: c => c.color }]);
      const beforeSlots = [material, invalid];
      mesh.material = beforeSlots;
      assert.throws(() => terms.overrideDiffuseResponse(zero, { mesh }), /reserved/);
      assert.equal(mesh.material, beforeSlots);
      assert.deepEqual(patchesOf(material), []);
    } finally { mesh.material = slots; invalid.dispose(); }
  } finally {
    e.scene.remove(mate);
    surface.geometry = oldGeometry;
    pairGeometry.dispose();
    material.map = null;
    material.needsUpdate = true;
    map.dispose();
  }


  surface.material = replacement;
  const importedLit = await read();
  // A dielectric still reflects the light with zero diffuse. Isolate that contribution independently.
  const albedo = replacement.color.clone();
  replacement.color.setRGB(0, 0, 0);
  const specular = await read();
  replacement.color.copy(albedo);
  surface.material = material;
  console.log(JSON.stringify({ plain, dark, half, restored, importedDark, importedLit, specular, type: replacement.type }));
  assert.ok(Math.abs(importedDark - specular) <= 2 && importedLit > specular + 80, 'reloaded classic material follows project curve');
  assert.ok(plain > 100 && dark < 5 && half > 30 && half < plain - 20 && Math.abs(plain - restored) <= 2);
  assert.ok([material, copy, ground, replacement].every(m => !enrolled(m)));
  assert.ok(materialPatches(local).includes('lighting'));
  e.assets.release(imported);
  terms.overrideDiffuseResponse(zero);
  liveScope = terms.overrideDiffuseResponse(false, { mesh: surface });
  engineExitDisposals = countDispose(surface.material);
  assert.ok(!enrolled(surface.material) && enrolled(material));

} finally {
  await e.dispose();
  surface.geometry.dispose();
  geometry.dispose();
  second.dispose();
  sign.dispose();
  for (const m of [material, copy, ground, outside, local, toon]) m.dispose();
  light.dispose();
}
assert.ok(!enrolled(material) && !enrolled(copy));
assert.equal(surface.material, material);
assert.equal(engineExitDisposals(), 1);
liveScope.remove();
assert.equal(engineExitDisposals(), 1);

console.log('PASS project diffuse response lifecycle');
