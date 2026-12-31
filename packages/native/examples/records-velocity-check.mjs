// Instance.js updates previousInstanceMatrix *after* drawing. Its version may
// already be new while the GPU buffer still contains the previous frame.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three/webgpu');
const { mrt, output, velocity } = await import('three/tsl');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const r = await new NativeRenderer({ width: 96, height: 64 }).init();
const target = new T.RenderTarget(96, 64, { count: 2, type: T.HalfFloatType });
target.textures[0].name = 'output';
target.textures[1].name = 'velocity';
r.setRenderTarget(target);
r.setMRT(mrt({ output, velocity }));
const scene = new T.Scene(), camera = new T.PerspectiveCamera(60, 1.5, .1, 40);
camera.position.z = 6;
const geometry = new T.BoxGeometry(.45, .55, .5);
const basic = new T.MeshBasicMaterial(), standard = new T.MeshStandardMaterial();
scene.add(new T.AmbientLight(0xffffff, 2));
const items = [basic, basic, standard, standard].map((material, i) => {
  const mesh = new T.InstancedMesh(geometry, material, 12);
  mesh.position.y = i - 1.5;
  mesh.renderOrder = i;
  mesh.count = 2;
  mesh.setMatrixAt(1, new T.Matrix4().makeTranslation(1, 0, 0));
  mesh.instanceMatrix.needsUpdate = true;
  scene.add(mesh);
  return mesh;
});
const draw = () => { r.beginFrame(); r.render(scene, camera); };
try {
  if (r.backend._stream.step) { draw(); r.backend._stream.step = false; }
  draw(); draw(); draw();
  assert.ok(r.records.summary().fast >= 2, JSON.stringify(r.records.summary()));
  for (const item of items) {
    item.setMatrixAt(0, new T.Matrix4().makeTranslation(-1, 0, 0));
    item.instanceMatrix.needsUpdate = true;
    item.computeBoundingSphere();
  }
  draw();
  const previous = items.map(item => {
    const rec = r.records._byObject.get(item).find(row => row.material === item.material);
    const prev = rec.ro.getVertexBuffers().find(a => a !== item.instanceMatrix && a.itemSize === 16);
    assert.ok(prev, 'the scene has a previous-instance vertex stream');
    assert.equal(prev.version, item.instanceMatrix.version);
    return prev;
  });
  assert.ok(previous.some(a => r._attributes.get(a).version !== a.version), 'a new upload is due next frame');
  draw();
  for (const a of previous) assert.equal(r._attributes.get(a).version, a.version, 'previous matrices reached the GPU before replay');
  draw();
  assert.ok(r.records.summary().fast >= 2, 'stable streams resume automatic replay');
  assert.equal(r.frame.describe().memory.aliasViolations, 0);
  console.log('records-velocity-check: lit and unlit previous matrices OK');
} finally {
  r.setRenderTarget(null); r.setMRT(null);
  for (const item of items) item.dispose();
  geometry.dispose(); basic.dispose(); standard.dispose(); target.dispose();
  await r.dispose();
}
