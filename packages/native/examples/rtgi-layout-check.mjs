// Exercise the extra render-group control that previously broke metal-gi high.
import '../src/register.js';
import assert from 'node:assert/strict';
import { isolateTestSession, tempProject } from './fixtures/tempProject.mjs';
isolateTestSession();
const { uniform, vec3 } = await import('three/tsl');
const { renderGroup } = await import('three/src/nodes/core/UniformGroupNode.js');
const { standaloneQuality } = await import('./fixtures/standaloneQuality.mjs');
const { runFrames } = await import('../src/scripted.js');
const { build } = await import('../scene/metal-gi.js');
const e = standaloneQuality({ headless: true, lights: false, width: 640, height: 360, saveDir: tempProject('3dog-rtgi-layout-'), quality: { preset: 'high', rt: true } });
try {
  await e.start();
  const { scene, camera } = build();
  e.scene = scene;
  e.camera = camera;
  assert.equal(e.quality.caps.path, 'rays', 'needs hardware ray tracing');
  const setup = e.quality._setupGI.bind(e.quality);
  let tested = false;
  e.quality._setupGI = s => {
    const result = setup(s);
    const gi = e.renderer.engineGI.perPixel;
    const extra = uniform(1, 'float').setGroup(renderGroup);
    gi.params.extra = extra;
    const children = [...gi.irradiance(vec3(0), vec3(0, 1, 0)).getChildren()];
    assert(children.includes(gi.params.bounces));
    assert(!children.includes(extra));
    tested = true;
    return result;
  };
  await e.quality.prepare(scene, camera);
  assert(tested);
  await runFrames(e, 120, { shot: 'out/rtgi-layout-check.png' });
  console.log('metal-gi high: extra uniform isolated, 120 frames passed');
} finally {
  await e.dispose();
}
