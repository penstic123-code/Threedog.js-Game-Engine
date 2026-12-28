// Compare a world-space marker with the rendered geometry and the CPU camera independently.
import assert from 'node:assert/strict';
import { createEngine, THREE as T, TSL } from 'threedog-native/core';

async function check(camera) {
  const e = createEngine({ tools: true, headless: true, warp: process.argv.includes('--warp'), width: 240, height: 160,
    saveDir: './out/project', renderProfile: 'unlit-flat',
    quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false } });
  const mesh = new T.Mesh(new T.PlaneGeometry(0.4, 0.4), new T.MeshBasicMaterial({ color: 0xff0000 }));
  const point = TSL.uniform(mesh.position);
  try {
    e.camera = camera;
    camera.position.z = 5;
    mesh.position.set(0.4, 0.6, 0);
    e.scene.background = new T.Color(0);
    e.scene.add(mesh);
    e.gfx.post.add({ name: 'marker', slot: 'ldr', node(c, ctx) {
      const hit = ctx.projectWorld(point);
      const mark = ctx.uv.sub(hit.uv).div(ctx.pixelSize).length().lessThan(4).and(hit.onScreen);
      return TSL.vec4(c.r, TSL.select(mark, 1, 0), hit.depth.div(10), 1);
    } });
    await e.start();
    async function measure(visible = true) {
      await e.dev.step(1 / 60);
      const px = e.renderer.readPixels(), { width, height } = e;
      const ndc = mesh.position.clone().project(e.camera);
      const x = width * (ndc.x + 1) / 2, y = height * (1 - ndc.y) / 2;
      let n = 0, sx = 0, sy = 0;
      for (let i = 0; i < width * height; i++) if (px[4 * i + 1] > 127) {
        n++; sx += i % width + 0.5; sy += Math.floor(i / width) + 0.5;
      }
      console.log(camera.type, width, height, n, x, y, sx / n, sy / n);
      if (!visible) return assert.equal(n, 0);
      assert.ok(n >= 44 && n <= 56 && Math.hypot(x - sx / n, y - sy / n) < 0.5);
      const i = (Math.floor(y) * width + Math.floor(x)) * 4;
      assert.ok(px[i] > 127 && px[i + 1] > 127);
      assert.ok(Math.abs(px[i + 2] - 25.5 * (e.camera.position.z - mesh.position.z)) <= 1);
    }
    await measure();
    e.camera.position.x = 0.7;
    await measure();
    e.camera = e.camera.clone();
    e.camera.zoom = 1.3;
    e.camera.updateProjectionMatrix();
    mesh.position.set(0.1, -0.2, 1);
    await measure();
    e.renderer.setSize(160, 240);
    await measure();
    mesh.position.set(0.7, 0, 6);
    await measure(false);
    mesh.position.z = -12;
    await measure(false);
    mesh.position.z = 0;
    e.camera.far = 4;
    e.camera.updateProjectionMatrix();
    await measure(false);
  } finally {
    mesh.geometry.dispose();
    mesh.material.dispose();
    await e.dispose();
  }
}
await check(new T.PerspectiveCamera(50, 1.5, 0.1, 10));
await check(new T.OrthographicCamera(-3, 3, 2, -2, 0.1, 10));
