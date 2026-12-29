// Clustered light index storage is produced once per view. Verify replay against Three on every change.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { NativeLighting } = await import('../src/lighting.js');
const renderer = await new NativeRenderer({ width: 96, height: 96 }).init();
renderer.lighting = new NativeLighting({ analyticSlots: 0 });
const scene = new T.Scene(), camera = new T.PerspectiveCamera(50, 1, 0.1, 50);
camera.position.z = 6;
const light = new T.PointLight(0xff8822, 24, 12);
light.position.set(-2, 1, 3);
scene.add(light);
const mat = new T.MeshStandardMaterial(), geometry = new T.BoxGeometry(0.9, 1, 1);
for (let i = 0; i < 4; i++) {
  const mesh = new T.Mesh(geometry, mat);
  mesh.position.x = (i - 1.5) * 1.1;
  scene.add(mesh);
}
function picture() {
  renderer.beginFrame();
  renderer.render(scene, camera);
  return Buffer.from(renderer.readPixels());
}
function check() {
  picture(); picture();
  const a = picture(), stats = renderer.records.summary();
  console.log(stats);
  assert.ok(stats.fast >= 3);
  renderer.records.enabled = false;
  const b = picture();
  renderer.records.enabled = true;
  assert.ok(a.equals(b), 'replayed pixels match Three');
  return a;
}
try {
  // Debug stepping normally bypasses replay. Prove that route first, then keep the
  // D3D12 validation layer active while testing the same replay assertions as Release.
  if (renderer.backend._stream.step) {
    picture(); picture();
    const stats = renderer.records.summary();
    assert.equal(stats.fast, 0);
    assert.ok(stats.reasons.some(r => r.reason === 'stream step mode' && r.count > 0));
    renderer.backend._stream.step = false;
  }
  const a = check();
  light.position.x = 2;
  assert.ok(!a.equals(check()), 'lighting changed');
  renderer.setSize(224, 192);
  check();
  renderer.records.probe = true;
  picture(); picture();
  assert.deepEqual(renderer.records.probeLog, []);
  renderer.records.probe = false;

  // User storage must not inherit the renderer's exemption.
  const { instancedArray, uniform, vec3, texture } = await import('three/tsl');
  const custom = new T.MeshBasicNodeMaterial();
  const fake = instancedArray(new Float32Array([0.5]), 'float');
  custom.colorNode = vec3(fake.element(0));
  for (const mesh of scene.children) if (mesh.isMesh) mesh.material = custom;
  picture(); picture();
  assert.ok(renderer.records.summary().reasons.some(x => x.reason === 'binding NodeStorageBuffer' && x.count === 4));
  // A user mat3 is not a UV transform, even on a material with a map.
  const user = new T.MeshBasicNodeMaterial();
  const matrix = uniform(new T.Matrix3()).onObjectUpdate(({ object }) => new T.Matrix3().makeScale(object.position.x, 1));
  const map = new T.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
  map.needsUpdate = true;
  user.colorNode = matrix.mul(texture(map).rgb);
  for (const mesh of scene.children) if (mesh.isMesh) mesh.material = user;
  picture(); picture();
  assert.ok(renderer.records.summary().reasons.some(x => x.reason === 'object node UniformNode' && x.count === 4));
} finally {
  await renderer.dispose();
}
