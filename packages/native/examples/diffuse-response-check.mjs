// Direct diffuse can be reshaped independently of moving shadows and scene fog.
import assert from 'node:assert/strict';
import { createEngine, THREE as T } from 'threedog-native/core';

const width = 192, height = 128;
const e = createEngine({ tools: true, headless: true, width, height, warp: !process.argv.includes('--hardware'),
  saveDir: './out/material-light', renderProfile: { exposure: 'fixed', toneMapping: 'none', lighting: 'none', ao: false },
  quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false } });
const surface = new T.MeshLambertNodeMaterial({ color: new T.Color(0.24, 0.12, 0.06) });
const ground = new T.Mesh(new T.PlaneGeometry(30, 30).rotateX(-Math.PI / 2), surface);
const box = new T.Mesh(new T.BoxGeometry(2, 2, 2), new T.MeshStandardMaterial());
const sun = new T.DirectionalLight(0xffffff, 3);
const fog = new T.Fog(0x0000ff, 50, 60);
async function frame() {
  for (let i = 0; i < 3; i++) await e.dev.step(1 / 60);
  const data = e.renderer.readPixels();
  const sample = x => {
    const p = new T.Vector3(x, 0, 0).project(e.camera);
    const offset = 4 * (Math.floor((1 - p.y) * height / 2) * width + Math.floor((1 + p.x) * width / 2));
    return Array.from(data.slice(offset, offset + 3));
  };
  return [sample(-2.5), sample(2.5)];
}
try {
  sun.position.set(8, 6, 0);
  sun.castShadow = box.castShadow = ground.receiveShadow = true;
  box.position.y = 1;
  e.scene.add(ground, box, sun);
  e.scene.fog = fog;
  e.camera.position.set(0, 14, 0.5);
  e.camera.lookAt(0, 0, 0);
  e.gfx.applyEffects(surface, { clouds: false, lighting: {
    diffuseResponse: cosine => cosine.mul(2.5).floor().div(2),
  } });
  const toon = new T.MeshToonNodeMaterial();
  try {
    assert.throws(() => e.gfx.applyEffects(toon, { clouds: false, lighting: { diffuseResponse: n => n } }), /diffuseResponse requires/);
  } finally { toon.dispose(); }
  await e.start();
  const a = await frame();
  sun.position.set(8, 8, 0);
  const b = await frame();
  sun.position.set(8, 3, 0);
  const c = await frame();
  sun.position.set(-8, 6, 0);
  const d = await frame();
  fog.near = 1;
  fog.far = 10;
  const f = await frame();
  console.log(JSON.stringify({a,b,c,d,f}));
  const rgb = a[1];
  const expected = new T.Color(0.24, 0.12, 0.06).multiplyScalar(1.5 / Math.PI).convertLinearToSRGB().toArray();
  expected.forEach((v,i) => assert.ok(Math.abs(rgb[i] - 255*v) < 3, 'preserve surface color'));
  assert.ok(b[1].every((v,i) => Math.abs(v - rgb[i]) <= 3), 'angular plateau');
  assert.ok(c[1].every(v => v < 10), 'angular threshold');
  assert.ok(a[0][0] < 10 && d[0][0] > 80 && d[1][0] < 10, 'moving shadow');
  assert.ok(f.every(v => v[2] > 225 && v[0] < 25), 'fog after lighting');
  fog.near = 50;
  fog.far = 60;
  sun.position.set(8, 6, 0);
  const fill = new T.DirectionalLight(0xffffff, 1.5);
  fill.position.set(0, 8, 0);
  e.scene.add(fill);
  try {
    const both = await frame();
    console.log(JSON.stringify({ both }));
    assert.ok(both[0].every((v,i) => Math.abs(v - rgb[i]) <= 3), 'fill survives sun shadow');
    assert.ok(both[1][0] > rgb[0] + 20, 'independent light contributions');
  } finally {
    e.scene.remove(fill);
    fill.dispose();
  }
  sun.position.set(0, 8, 0.1);
  sun.intensity = 2;
  const glossy = new T.MeshStandardNodeMaterial({ roughness: 0.55 });
  const black = new T.MeshStandardNodeMaterial({ color: 0, roughness: 0.55 });
  try {
    ground.material = glossy;
    const plain = await frame();
    e.gfx.applyEffects(glossy, { clouds: false, lighting: { diffuseResponse: n => n.mul(0) } });
    const highlight = await frame();
    ground.material = black;
    const reference = await frame();
    console.log(JSON.stringify({ plain, highlight, reference }));
    assert.ok(plain[1][0] > highlight[1][0] + 20 && highlight[1][0] > 5, 'specular survives');
    assert.ok(highlight[1].every((v,i) => Math.abs(v - reference[1][i]) <= 2), 'unchanged specular');
  } finally {
    ground.material = surface;
    glossy.dispose();
    black.dispose();
  }
  console.log('PASS diffuse curve, albedo, moving shadows, fog, multiple lights and specular');
} finally {
  for (const mesh of [ground, box]) { mesh.material.dispose(); mesh.geometry.dispose(); }
  sun.dispose();
  await e.dispose();
}
