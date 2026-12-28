// Three equal walls with local lights between each wall and the camera-side pane.
// The left wall is bare. The others exercise neutral and stacked colored sheets.
// --no-restir checks the forward path. --stack tests RGB transmission through two sheets.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three');
const { createEngine } = await import('../src/engine.js');
const stacked = process.argv.includes('--stack');
const restir = !process.argv.includes('--no-restir');
const e = createEngine({ tools: true,
  headless: true, width: 480, height: 180, lights: false, autoExposure: false, urlState: false,
  quality: { preset: 'high', rt: true, restir: restir ? 'reference' : 'off', log: false },
});
const pane = new T.PlaneGeometry(1.4, 2);
const centers = [-2, 0, 2];
function add(x, z, material) {
  const mesh = new T.Mesh(pane, material);
  mesh.position.set(x, 0, z);
  e.scene.add(mesh);
}
for (const x of centers) {
  add(x, 0, new T.MeshStandardMaterial({ roughness: 1 }));
  const light = new T.PointLight(0xffffff, 1, 1.2);
  light.position.set(x, 0, 0.55);
  e.scene.add(light);
  if (stacked && x === 2) {
    for (const [z, r, g, b] of [[1.2, 0.5, 1, 0.25], [1, 0.5, 0.5, 1]]) {
      add(x, z, new T.MeshPhysicalMaterial({ color: new T.Color(r, g, b), roughness: 0.01, transmission: 1 }));
    }
  } else if (x !== -2) add(x, 1, new T.MeshPhysicalMaterial({
    color: new T.Color().setScalar(0.25), roughness: x === 0 ? 0 : 0.01, transmission: 1,
  }));
}
await e.start();
if (e.quality.caps.path !== 'rays') {
  await e.dispose();
  console.log('skip: requires ray reconstruction');
  process.exit(0);
}
const cam = e.camera = new T.PerspectiveCamera(40, 480 / 180, 0.1, 100);
cam.position.set(0, 0, 5);
cam.updateMatrixWorld();
e.quality.linearView(true);
const step = () => e.dev.step(1 / 60);
async function sample() {
  const { data, width, height } = await e.quality.readLinear();
  return centers.map(x => {
    const center = Math.round((new T.Vector3(x, 0, 0).project(cam).x + 1) * width / 2);
    const sum = [0, 0, 0];
    for (let y = -6; y < 6; y++) {
      const row = (Math.floor(height / 2) + y) * width;
      for (let dx = -6; dx < 6; dx++) for (let c = 0; c < 3; c++) sum[c] += data[(row + center + dx) * 4 + c];
    }
    return sum.map(v => v / 144);
  });
}
try {
  for (let i = 0; i < 32; i++) await step();
  const still = await sample();
  for (let i = 1; i <= 12; i++) {
    cam.position.x = i * 0.01;
    cam.updateMatrixWorld();
    await step();
  }
  const moved = await sample();
  console.log(JSON.stringify({ still, moved }));
  assert.equal(e.quality.describe().levers.localLights === 'restir', restir);
  for (const [bare, clear, stack] of [still, moved]) {
    for (let c = 0; c < 3; c++) {
      assert(bare[c] > 0.01);
      assert(Math.abs(clear[c] / bare[c] - 0.25) < 0.06, 'neutral transmission');
      if (stacked) assert(Math.abs(stack[c] / bare[c] - [0.25, 0.5, 0.25][c]) < 0.08, 'stacked RGB transmission');
      else assert(Math.abs(stack[c] - clear[c]) / bare[c] < 0.03, 'roughness discontinuity');
    }
  }
} finally {
  await e.dispose();
}
