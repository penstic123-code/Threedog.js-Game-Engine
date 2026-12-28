// Pixel checks for unlit world-space shading and composable screen reads.
import assert from 'node:assert/strict';
import { createEngine, runFrames, THREE, TSL } from 'threedog-native/core';

import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let width = 192, height = 96;
const engine = createEngine({
  headless: true, warp: !process.argv.includes('--hardware'), width, height, saveDir: './out/sampling',
  renderProfile: 'unlit-flat', quality: { rt: false, upscaler: 'off', preset: 'low', ddgi: false },
});
const material = new THREE.MeshBasicNodeMaterial();
const geometry = new THREE.PlaneGeometry(4, 2);
const plane = new THREE.Mesh(geometry, material);
try {
  engine.camera = process.argv.includes('--perspective')
    ? new THREE.PerspectiveCamera(20, 2, 0.1, 20)
    : new THREE.OrthographicCamera(-2, 2, 1, -1, 0.1, 20);
  engine.camera.position.z = 4;
  engine.scene.add(plane);
  const shift = TSL.uniform(0);
  material.colorNode = TSL.vec3(TSL.step(shift, TSL.positionWorld.x), TSL.step(0, TSL.positionWorld.y), 0);
  const fx = engine.gfx.post.add({
    name: 'shift', slot: 'ldr', params: { dx: 1 },
    node(c, { sampleOffset, sample, uv, pixelSize, p }) {
      const right = sampleOffset(p.dx, 0);
      const down = sample(uv.add(TSL.vec2(0, pixelSize.y)));
      return TSL.vec4(right.r, down.g, c.r, c.a);
    },
  });
  await engine.start();
  const center = async () => {
    for (let i = 0; i < 3; ++i) await runFrames(engine, 1);
    const start = ((height / 2 - 1) * width + width / 2 - 1) * 4;
    return [...engine.renderer.readPixels().subarray(start, start + 3)];
  };
  // Standard AA blends the two sides of the discontinuity. A point-sampling
  // contract needs an explicit hard-pixel output, independent of the palette.
  assert.equal(engine.gfx.post.antialias, 'fxaa');
  const filtered = await center();
  assert.ok(filtered[1] > 0 && filtered[1] < 255, JSON.stringify(filtered));
  engine.gfx.post.antialias = 'off';
  assert.deepEqual(await center(), [255, 0, 0]);
  const resized = [];
  const sub = engine.onResize((w, h) => resized.push([w, h]));
  const dir = mkdtempSync(join(tmpdir(), '3dog-sampling-'));
  try {
    for (const [w, h] of [[96, 192], [320, 240], [192, 96]]) {
      engine.renderer.setSize(w, h);
      engine.renderer.setSize(w, h);
      width = w;
      height = h;
      assert.deepEqual([engine.width, engine.height], [w, h]);
      assert.deepEqual(await center(), [255, 0, 0]);
      for (const c of [engine.camera, engine.quality.camera]) {
        const aspect = c.isPerspectiveCamera ? c.aspect : (c.right - c.left) / (c.top - c.bottom);
        assert.ok(Math.abs(aspect - w / h) < 1e-6, c.type + ' aspect ' + aspect);
      }
      const file = join(dir, 'capture.png');
      engine.writePng(file);
      const png = readFileSync(file);
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [w, h]);
    }
    assert.deepEqual(resized, [[96, 192], [320, 240], [192, 96]]);
  } finally {
    sub.remove();
    rmSync(dir, { recursive: true, force: true });
  }
  fx.set({ dx: 0 });
  assert.deepEqual(await center(), [0, 0, 0]);
  shift.value = -0.25;
  assert.deepEqual(await center(), [255, 0, 255]);
  fx.remove();
  assert.deepEqual(await center(), [255, 255, 0]);
  const manual = engine.view.manual('aspect');
  engine.renderer.setSize(96, 192);
  const camera = engine.camera;
  const aspect = camera.isPerspectiveCamera ? camera.aspect : (camera.right - camera.left) / (camera.top - camera.bottom);
  assert.equal(aspect, 2, 'manual camera framing must survive a surface change');
  assert.equal(resized.length, 3, 'removed listener must not fire');
  manual.remove();
  console.log('PASS live resize, PNG dimensions, world coordinates, horizontal and vertical one-pixel sampling, uniforms and removal');
} finally {
  geometry.dispose();
  material.dispose();
  await engine.dispose();
}
