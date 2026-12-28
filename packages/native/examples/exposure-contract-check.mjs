// Compare a constant linear patch before and after metering, fixed EV and output trim.
import assert from 'node:assert/strict';
import { createEngine, runFrames, THREE as T } from 'threedog-native/core';
const { decoder, measureExposure, pixel } = await import('../src/control/pixel.js');

// AO readback is a single normalized byte per pixel, also for subarray views.
const decodeAO = decoder(new Uint8Array([17, 0, 128, 255]).subarray(1), 'r8unorm');
assert.deepEqual([0, 1, 2].map(decodeAO), [[0], [128 / 255], [1]]);

for (const exposure of [1, null, { value: 2 }, { ev100: '10' }, { ev100: 2048 }, { ev100: -2048 }]) {
  assert.throws(() => createEngine({ quality: { exposure } }), /quality.exposure/);
}

assert.throws(() => createEngine({ quality: { rt: 'false' } }), /quality.rt expects a boolean/);
for (const preset of ['toString', '__proto__', ['high']]) {
  assert.throws(() => createEngine({ quality: { preset } }), /unknown preset/);
}

async function check(ev100) {
  const engine = createEngine({
    headless: true, autoExposure:true, warp: !process.argv.includes('--hardware'), width: 128, height: 128,
    saveDir: './out/exposure-contract', quality: {
      preset: 'low', upscaler: 'off', rt: false, ddgi: false,
      ...(ev100 == null ? {} : { exposure: { ev100 } }),
    },
  });
  const mat = new T.MeshBasicMaterial({ color: new T.Color().setScalar(0.18) });
  const plane = new T.Mesh(new T.PlaneGeometry(20, 20), mat);
  const draw = async (steps = 3) => {
    await runFrames(engine, steps);
    return engine.renderer.readPixels()[4 * (64 * 128 + 64)];
  };
  try {
    engine.scene.add(plane);
    engine.camera.position.set(0, 0, 4);
    engine.camera.lookAt(0, 0, 0);
    await engine.start();
    const mid = await draw();
    const meter = engine.gfx.post.byRole('exposure', 'autoExposure')[0];
    const active = () => engine.describe('capabilities').capabilities.active;
    const report = engine.inspectLighting();
    assert.deepEqual(report.exposure, active().exposure);
    assert.equal(report.materials.MeshBasicMaterial, 1);
    assert.equal(report.color.profile, 'pbr-daylight');
    assert.equal(report.color.toneMapping, 'agx');
    assert.deepEqual(report.color.autoExposure, engine.describe('picture').picture.autoExposure);
    assert.equal(engine.describe('renderer').renderer.method.running.rt, false);
    const other = plane.clone();
    engine.scene.add(other);
    assert.equal(engine.inspectLighting().materials.MeshBasicMaterial, 1);
    other.layers.set(3);
    assert.equal(engine.inspectLighting().meshes, report.meshes);
    engine.scene.remove(other);
    if (ev100 != null) {
      assert.equal(report.exposure.mode, 'fixed');
      assert.match(report.color.autoExposure.held, /ev100/);
      assert.equal(report.exposure.ev100, ev100);
      assert.ok(!active().post.includes(meter.name));
      assert.match(active().postHeld.find(x => x.name === meter.name).reason, /ev100/);
      meter.set({ min: 2, max: 2 });
      assert.equal(await draw(), mid);
      assert.equal(await engine.quality.readExposure(), report.exposure.value);
      const sample = pixel(engine, { x: 64, y: 64 });
      const read = engine.renderer.readRenderTargetPixelsAsync;
      engine.renderer.readRenderTargetPixelsAsync = () => assert.fail('fixed EV must not read a meter texture');
      try {
        const { current } = await measureExposure(engine, sample);
        assert.equal(current.gpuExposure, report.exposure.value);
        assert.equal(current.exposureReadSource, 'fixed-ev100');
      } finally { engine.renderer.readRenderTargetPixelsAsync = read; }
      console.log('fixed', ev100, report.exposure.value, mid);
      return report.exposure.value;
    }
    assert.equal(report.exposure.mode, 'auto');
    assert.ok(Math.abs(await engine.quality.readExposure() - 1) < 0.05);
    assert.ok(mid > 100 && mid < 155);
    mat.color.setScalar(0.005);
    const dark = await draw(35);
    assert.ok(await engine.quality.readExposure() > 1.2);
    meter.enabled = false;
    assert.ok(await draw() < dark);
    assert.equal(await engine.quality.readExposure(), 1);
    assert.equal(active().exposure.mode, 'off (exposure 1)');
    assert.equal(engine.inspectLighting().color.autoExposure.on, false);
    assert.equal(engine.inspectLighting().exposurePriority.controller, 'post.autoExposure.enabled');
    mat.color.setScalar(0.18);
    const unity = await draw();
    meter.enabled = true;
    meter.set({ min: 2, max: 2 });
    const doubled = await draw();
    assert.ok(doubled > unity);
    assert.equal(active().exposure.metering.pinned, true);
    assert.equal(await engine.quality.readExposure(), 2);
    engine.renderer.toneMappingExposure = 0.5;
    const trimmed = await draw();
    assert.ok(Math.abs(trimmed - unity) <= 1);
    assert.equal(active().exposure.trim, 0.5);
    console.log('gray, dark adapted, unity, doubled, trimmed', mid, dark, unity, doubled, trimmed);
  } finally {
    plane.geometry.dispose();
    mat.dispose();
    await engine.dispose();
  }
}

await check(null);
assert.equal(await check(10), 2 * await check(11));

// Unlit bypasses lighting. Matching an authored sRGB palette also needs the output curve and meter off.
for (const renderProfile of ['unlit-flat', { toneMapping: 'none', exposure: 'fixed' }]) {
  const e = createEngine({ headless: true, tools: true, warp: !process.argv.includes('--hardware'),
    width: 128, height: 128, renderProfile, saveDir: './out/exposure-contract',
    quality: { preset: 'low', upscaler: 'off', rt: false, ddgi: false } });
  const patch = new T.Mesh(new T.PlaneGeometry(3, 3), new T.MeshBasicNodeMaterial());
  try {
    e.camera.position.set(0, 0, 4);
    e.camera.lookAt(0, 0, 0);
    e.scene.add(patch);
    await e.start();
    assert.equal(e.inspectLighting().color.toneMapping, 'none');
    assert.equal(e.inspectLighting().color.trim, null);
    for (const color of [0x196ae7, 0xf54012, 0x162032]) {
      patch.material.color.setHex(color);
      await runFrames(e, 1);
      const center = 4 * (64 * 128 + 64);
      const rgb = Array.from(e.renderer.readPixels().slice(center, center + 3));
      console.log(renderProfile, color.toString(16), rgb);
      for (const [i, shift] of [16, 8, 0].entries()) assert.ok(Math.abs(rgb[i] - ((color >> shift) & 255)) <= 1);
    }
    const fx = e.gfx.post.add({ name: 'customOutput', slot: 'tone', node: input => input });
    assert.equal(e.inspectLighting().color.owner, 'post');
    assert.equal(e.inspectLighting().color.toneEffect, fx.name);
    assert.equal(e.inspectLighting().color.toneMapping, null);
    const menu = () => e.dev.catalog('picture');
    const output = () => menu().rows.find(row => row.id === fx.name);
    assert.equal(menu().env.outputOwner, 'post');
    assert.equal(output().on, true);
    const hold = e.gfx.post.take();
    assert.equal(e.inspectLighting().color.owner, 'game');
    assert.equal(menu().env.outputOwner, 'game');
    assert.equal(output().on, false);
    assert.equal(e.describe('render').render.toneMapping.writer, 'game');
    hold.remove();
    fx.remove();
    assert.equal(e.inspectLighting().color.owner, 'renderer');
  } finally {
    patch.geometry.dispose();
    patch.material.dispose();
    await e.dispose();
  }
}
console.log('PASS exposure and lighting contracts');
