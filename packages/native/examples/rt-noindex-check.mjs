#!/usr/bin/env node
import { startRays } from './ray-path.mjs';
// Ray tracing on high, raster control on WARP over a mesh WITHOUT an index buffer (FBX / OBJ soup, toNonIndexed()) must not crash and must
// look the same as the indexed mesh. Low runs on WARP (the software adapter bakes its probes with software DXR); high runs on the real GPU and is skipped where the tier is unavailable.
import '../src/register.js';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');

async function render(tier, warp, indexed, count) {
  const engine = createEngine({ tools: true, title: 'rt-noindex', name: 'rt-noindex', width: 192, height: 192, headless: true, lights: false, warp, quality: { preset: tier, rt: !warp } });
  try {
    if (warp) await engine.start();
    else if (!await startRays(engine)) return null;
    engine.scene.background = new THREE.Color(0x000000);
    engine.scene.add(new THREE.DirectionalLight(0xffffff, 3), new THREE.HemisphereLight(0xbbccff, 0x664422, 1));
    const shapes = [new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.CylinderGeometry(0.15, 0.15, 0.4, 8), new THREE.PlaneGeometry(1.2, 1.2).rotateX(-Math.PI / 2)];
    shapes.slice(0, count).forEach((g, i) => {
      const geo = indexed ? g : g.toNonIndexed();
      const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: [0xcc4444, 0x44aa44, 0xaaaaaa][i], roughness: 0.6 }));
      m.position.set([-0.25, 0.25, 0][i], i === 2 ? 0 : 0.25, 0);
      engine.scene.add(m);
    });
    engine.camera.position.set(0, 1, 2); engine.camera.lookAt(0, 0.2, 0); engine.camera.updateMatrixWorld();
    for (let i = 0; i < 12; i++) await engine.dev.step(1 / 60);
    if (!warp) {
      const { describeRaytracingScene } = await import('../src/raytracing.js');
      const d = describeRaytracingScene(engine.renderer.backend);
      if (!d?.tlasId || d.instCount !== count) throw new Error(`expected ${count} TLAS instances, got ${d?.instCount}`);
    }
    const pixels = Uint8Array.from(engine.renderer.readPixels());
    if (pixels.length !== 192 * 192 * 4 || !pixels.some((v, i) => i % 4 !== 3 && v > 20)) throw new Error('empty image');
    return pixels;
  } finally { await engine.dispose(); }
}

let failed = false;
// shortcut: low on WARP draws one mesh: a scene with two different geometries removes the software adapter's device (DXGI_ERROR_DEVICE_REMOVED, also with indexed meshes and before this change); upgrade (low count 3, like high) once WARP stops losing the device on a two-geometry scene
for (const [tier, warp, count] of [['low', true, 1], ['high', false, 3]]) {
  const a = await render(tier, warp, true, count);
  if (!a) continue;
  const b = await render(tier, warp, false, count);
  if (!b) throw new Error('lost ray support during comparison');
  let sum = 0, n = 0;
  for (let i = 0; i < a.length; i += 4) for (let c = 0; c < 3; c++) { sum += Math.abs(a[i + c] - b[i + c]); n++; }
  const mean = sum / n / 255;
  console.log(`${tier}: indexed vs non-indexed mean diff ${mean.toFixed(5)}`);
  if (!(mean < 0.005)) { console.error(`FAIL ${tier}: pictures differ (mean ${mean})`); failed = true; }
}
process.exit(failed ? 1 : 0);
