import '../src/register.js';
const { registerSceneMethods } = await import('../src/control/sceneMethods.js');
const { PerspectiveCamera, OrthographicCamera, Group, WebGPUCoordinateSystem } = await import('three/webgpu');
import assert from 'node:assert/strict';

const failures = [];
for (const camera of [new PerspectiveCamera(60, 2, 1, 10), new OrthographicCamera(-2, 2, 1, -1, 1, 10)]) {
  const rig = new Group();
  rig.add(camera);
  const methods = new Map();
  registerSceneMethods({ onDispose() {}, register: (key, spec) => methods.set(key, spec.handler) }, { camera, width: 200, height: 100 }, {});
  const project = point => methods.get('entity.project')({ point });
  for (const gpu of [false, true]) {
    if (gpu) camera.coordinateSystem = WebGPUCoordinateSystem;
    camera.updateProjectionMatrix();
    rig.position.x = gpu ? 4 : 0;
    for (const [x, z, front, screen] of [[0, -4, true, true], [0, 4, false, false], [0, -0.5, false, false],
      [0, -20, false, false], [30, -4, true, false], [0, 0, false, false]]) {
      const p = project([rig.position.x + x, 0, z]);
      if (p.inFront !== front || p.onScreen !== screen || (screen && p.x !== 100))
        failures.push({ camera: camera.type, gpu, x, z, p });
    }
  }
}
console.log('projection errors', failures.length, JSON.stringify(failures.slice(0, 3)));
assert.equal(failures.length, 0);

