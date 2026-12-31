// GPU: a headless DLSS frame advances Streamline once, even across readback submissions.
import assert from 'node:assert/strict';
import '../src/register.js';
const THREE = await import('three');
const { RenderPipeline } = await import('three/webgpu');
const { pass } = await import('three/tsl');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { upscale, upscaleMRT } = await import('../src/upscale/UpscaleNode.js');
const { native } = await import('../src/addon.js');
const renderer = await new NativeRenderer({ width: 640, height: 360, warp: process.argv.includes('--warp') }).init();
const stats = () => native.slTiming(true);
const pipes = [];
try {
  renderer.beginFrame();
  renderer.beginFrame();
  assert.equal(stats().headlessPresents, 0);
  if (renderer.backend.probeUpscale({ dlss: true }).dlss !== true) {
    console.log('SKIP DLSS unsupported, idle headless frames passed');
  } else {
    const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 30);
    camera.position.z = 3;
    scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()));
    for (let j = 0; j < 2; ++j) {
      const pipeline = new RenderPipeline(renderer), view = pass(scene, camera);
      view.setMRT(upscaleMRT('dlss'));
      pipeline.outputNode = upscale(view, { mode: 'dlss', quality: 'quality' });
      pipes.push(pipeline);
    }
    // Two owners, two actual submissions within the same host frame.
    for (const p of pipes) { p.render(); renderer.readPixels(); }
    assert.equal(stats().headlessPresents, 0);
    assert.equal(stats().headlessPending, true);
    renderer.beginFrame();
    assert.equal(stats().headlessPresents, 1);
    renderer.beginFrame();
    assert.equal(stats().headlessPresents, 1, 'idle frame');
    for (let j = 0; j < 12; ++j) {
      pipes[0].render();
      renderer.beginFrame();
    }
    const result = stats();
    assert.equal(result.headlessPresents + result.headlessBusy, 13);
    assert.equal(result.headlessFailures, 0);
    assert.ok(result.headlessPresents >= 2);
    console.log('Headless Streamline checks passed', result);
  }
} finally {
  for (const p of pipes) p.dispose();
  await renderer.dispose();
}
