// Hold an authored surface and the lights still. Sweep only the fraction of bright sky in view.
import assert from 'node:assert/strict';
import { createEngine, THREE as T } from 'threedog-native/core';
import { fileURLToPath } from 'node:url';

export function buildSurface(e) {
  const patch = e.gfx.mesh(new T.PlaneGeometry(1.4, 1.4), { color: 0xe08040, roughness: 0.86 });
  const backdrop = new T.Mesh(new T.PlaneGeometry(40, 40), new T.MeshBasicMaterial());
  backdrop.position.z = -4;
  e.scene.add(patch, backdrop);
  e.camera.position.set(0, 0, 4);
  e.camera.lookAt(0, 0, 0);
  return { patch, backdrop };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const auto = process.argv.includes('--auto');
  const profile = { exposure: auto ? 'auto' : 'fixed', toneMapping: 'neutral', antialias: true };
  const e = createEngine({ tools: true, lights: true, width: 256, height: 144, headless: true, renderProfile: profile,
    quality: { preset: 'high', rt: false, ddgi: false, upscaler: 'off' }, saveDir: './out/surface-exposure' });
  const { patch, backdrop } = buildSurface(e);
  async function measure(value) {
    backdrop.material.color.setScalar(value);
    for (let i = 0; i < 90; i++) await e.dev.step(1 / 60);
    const i = 4 * (72 * 256 + 128);
    const rgb = Array.from(e.renderer.readPixels().slice(i, i + 3));
    const gain = await e.quality.readExposure();
    console.log(JSON.stringify({ value, rgb, gain, profile, gpu: e.describe().renderer.gpu }));
    return { rgb, gain };
  }
  try {
    await e.start();
    const dark = await measure(0.025), bright = await measure(2);
    const delta = Math.max(...dark.rgb.map((v, k) => Math.abs(v - bright.rgb[k])));
    assert.ok(dark.rgb[0] > dark.rgb[1] && dark.rgb[1] > dark.rgb[2]);
    if (auto) assert.ok(dark.gain > bright.gain, 'meter should react to a brighter field');
    else {
      assert.ok(delta <= 3, 'unchanged surface shifted ' + delta + ' levels as backdrop changed');
      assert.ok(Math.abs(dark.gain - bright.gain) < 0.001);
    }
  } finally {
    await e.dispose();
    for (const m of [patch, backdrop]) { m.geometry.dispose(); m.material.dispose(); }
  }
}
