// The same plane at known view distances must agree across projections, including reversed Z.
import { createEngine, runFrames, THREE } from 'threedog-native/core';
import assert from 'node:assert/strict';

async function check(camera, other) {
  const engine = createEngine({
    name: 'projection-depth', saveDir: './out/projection-depth', headless: true, warp: true,
    width: 128, height: 128, renderProfile: 'unlit-flat',
    quality: { rt: false, upscaler: 'off', ddgi: false, preset: 'low', log: false },
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial());
  try {
    engine.camera = camera;
    camera.position.z = 6;
    engine.scene.add(mesh);
    engine.gfx.post.add({
      name: 'depthCheck', slot: 'ldr',
      node: (_, { scenePass, tsl }) => tsl.vec4(
        scenePass.getLinearDepthNode().x, scenePass.getViewZNode().x.negate().div(10), 0, 1),
    });
    await engine.start();
    assert.throws(() => { engine.camera = other; }, /native-quality-camera-type/);
    engine.camera = camera.clone();
    for (const z of [0, 2, -3]) {
      mesh.position.z = z;
      await runFrames(engine, 4);
      const start = 4 * (64 * 128 + 64);
      const [linear, distance] = engine.renderer.readPixels().subarray(start, start + 2);
      const viewDistance = 6 - z;
      assert.ok(Math.abs(linear - 255 * (viewDistance - camera.near) / (camera.far - camera.near)) <= 1,
        camera.type + ' incorrect linear depth at ' + viewDistance + ': ' + linear);
      assert.ok(Math.abs(distance - 25.5 * viewDistance) <= 1,
        camera.type + ' incorrect view distance at ' + viewDistance + ': ' + distance);
    }
    console.log('PASS', camera.type, 'linear depth, view Z and camera replacement');
  } finally {
    mesh.geometry.dispose();
    mesh.material.dispose();
    await engine.dispose();
  }
}
const orthographic = () => new THREE.OrthographicCamera(-2, 2, 2, -2, 1, 11);
const perspective = () => new THREE.PerspectiveCamera(45, 1, 1, 11);
await check(orthographic(), perspective());
await check(perspective(), orthographic());
