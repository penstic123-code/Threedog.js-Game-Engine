// Direct diffuse can be reshaped independently of moving shadows and scene fog.
import assert from 'node:assert/strict';
import { createEngine, THREE as T } from 'threedog-native/core';

const width = 192, height = 128;
const e = createEngine({ tools: true, headless: true, width, height, warp: !process.argv.includes('--hardware'),
  saveDir: './out/material-light', renderProfile: { exposure: 'fixed', toneMapping: 'none', lighting: 'none', ao: false },
  quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false } });
const surface = new T.MeshStandardNodeMaterial({ roughness: 1 });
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
  e.gfx.applyEffects(surface, { clouds: false, patches: [{
    name: 'bands', slot: 'lighting',
    tsl: ({ directDiffuse }) => ({ directDiffuse: directDiffuse.mul(2).floor().div(2) }),
  }] });
  await e.start();
  const a = await frame();
  sun.intensity = 4.6;
  const b = await frame();
  sun.intensity = 1.6;
  const c = await frame();
  sun.intensity = 3;
  sun.position.x = -8;
  const d = await frame();
  fog.near = 1;
  fog.far = 10;
  const f = await frame();
  console.log(JSON.stringify({a,b,c,d,f}));
  assert.ok(a[1][0] > 160 && a[0][0] < 65, 'lit and shadow');
  assert.ok(Math.abs(a[1][0] - b[1][0]) <= 5 && c[1][0] < 65, 'plateau and threshold');
  assert.ok(d[0][0] > 160 && d[1][0] < 65, 'shadow moved');
  assert.ok(f.every(rgb => rgb[2] > 225 && rgb[0] < 25), 'fog after lighting');
  console.log('PASS independent diffuse response, moving shadows, fog');
} finally {
  for (const mesh of [ground, box]) { mesh.material.dispose(); mesh.geometry.dispose(); }
  sun.dispose();
  await e.dispose();
}

