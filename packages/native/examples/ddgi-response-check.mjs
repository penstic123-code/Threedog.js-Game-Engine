// Compare the same indoor lighting pulse before and after exposure.
// For a matched pair run --upscale fsr3 with and without --fixed. With no
// explicit upscaler retain both historical baselines (fixed off, auto FSR3).
import '../src/register.js';
import assert from 'node:assert/strict';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');
const { build } = await import('../scene/bedroom.js');

const { fixedExposure } = await import('../src/quality/exposurePost.js');
const fixed = process.argv.includes('--fixed');
const option = process.argv.indexOf('--upscale');
const upscaler = option < 0 ? (fixed ? 'off' : 'fsr3') : process.argv[option + 1];
assert.ok(['off', 'fsr3'].includes(upscaler), '--upscale expects off or fsr3');
const on = 60, off = 300;
const samples = new Set([15, 34, 59, 60, 61, 90, 183, 299, 300, 301, 330, 360, 420, 539]);
const linear = Float64Array.from({ length: 256 }, (_, i) => {
  const v = i / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
});
function meanLight(rgba, decode) {
  let sum = 0;
  for (let i = 0; i < rgba.length; i += 4) sum += .2126 * decode(rgba[i]) + .7152 * decode(rgba[i + 1]) + .0722 * decode(rgba[i + 2]);
  return sum / (rgba.length / 4);
}
async function capture(cd) {
  const engine = createEngine({ headless: true, lights: false, autoExposure: !fixed, width: 320, height: 180,
    quality: { preset: 'medium', rt: false, upscaler, ...(fixed ? { exposure: fixedExposure(1) } : {}), log: false } });
  try {
    await engine.start();
    const q = engine.quality, clock = { time: 0 };
    q.clock = clock;
    const room = build();
    await room.beforeRender(engine.renderer);
    const { scene, camera } = room;
    const lamp = new THREE.PointLight(0xffeed8, 0, 5, 2);
    scene.add(lamp);
    await q.prepare(scene, camera);
    assert.equal(q.upscaleMode, upscaler === 'off' ? null : upscaler);
    const view = camera.quaternion.clone().multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.45, Math.PI * 0.8, 0, 'YXZ')));
    lamp.position.set(0, 0, -1.25).applyQuaternion(view).add(camera.position);
    const rows = {};
    for (let frame = 0; frame < 540; frame++) {
      lamp.intensity = frame >= on && frame < off ? cd : 0;
      camera.quaternion.copy(view);
      camera.updateMatrixWorld();
      clock.time += 1 / 60;
      engine.renderer.beginFrame();
      q.render(scene, camera);
      const pixels = engine.renderer.readPixels();
      if (!samples.has(frame)) continue;
      const { path, gi } = q.describe();
      assert.equal(path.rayUse, 'ddgi-probes');
      assert.equal(gi.ddgi.clears, 0, 'local light invalidated all probes');
      assert.equal(pixels.length, 320 * 180 * 4);
      const target = upscaler === 'off' ? q.scenePass.renderTarget : q.upscaler._outputTarget;
      const hdr = await engine.renderer.readRenderTargetPixelsAsync(target, 0, 0, target.width, target.height);
      assert.ok(hdr instanceof Uint16Array || hdr instanceof Float32Array);
      assert.equal(hdr.length, target.width * target.height * 4);
      const incident = meanLight(hdr, hdr instanceof Uint16Array ? THREE.DataUtils.fromHalfFloat : v => v);
      const screen = meanLight(pixels, v => linear[v]), gain = fixed ? q.describe().exposure.value : await q.readExposure();
      if (fixed) assert.ok(Math.abs(gain - 1) < 1e-5);
      assert.ok([incident, screen, gain].every(v => Number.isFinite(v) && v > 0));
      rows[frame] = { incident, screen, gain };
    }
    return rows;
  } finally { await engine.dispose(); }
}

const dark = await capture(0), lit = await capture(8);
const gap = frame => Math.abs(lit[frame].screen - dark[frame].screen);
const result = { fixed, upscaler, coldDrift: dark[183].screen / dark[34].screen - 1, afterOneSecond: gap(360), afterTwoSeconds: gap(420), dark, lit };
console.log(JSON.stringify(result));
assert.ok(lit[299].incident > dark[299].incident, 'lamp must raise pre-exposure luminance');
assert.ok(gap(59) < gap(299), 'lamp must affect the picture');
// A fast meter can hide stale light. Check the probe response before tone mapping too.
for (const frame of [360, 420]) {
  const residual = Math.abs(lit[frame].incident / dark[frame].incident - 1);
  assert.ok(residual < 0.05, 'pre-exposure lamp residual at frame ' + frame + ': ' + residual);
}
assert.ok(gap(299) > gap(360) && gap(360) > gap(420) && gap(420) > gap(539), 'light difference must decay');
// Regression limits for this camera. Measure both overshoot and residual light
// relative to the effect of the lamp, since the meter changes its contrast.
assert.ok(gap(360) < gap(299) * (fixed ? 1 / 3 : 1 / 10), 'excess lamp response after one second');
assert.ok(gap(420) < gap(299) * (fixed ? 1 / 5 : 1 / 20), 'excess lamp response after two seconds');
assert.ok(Math.abs(Math.log2(1 + result.coldDrift)) < 0.25, 'stationary startup drift reached a quarter stop');
