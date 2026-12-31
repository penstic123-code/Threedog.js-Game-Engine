// The standard instance transform and TSL readers must share vertex slots
// and still select the current object's live matrix after a shared draw.
import assert from 'node:assert/strict';
import '../src/register.js';
const T = await import('three/webgpu');
const { vec3, vec4 } = await import('three/tsl');
const { objectOrigin, instanceOffset } = await import('threedog/tsl');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');
const r = await new NativeRenderer({ width: 128, height: 64 }).init();
r.backend._stream.step = false;
const scene = new T.Scene(), camera = new T.OrthographicCamera(-2, 2, 1, -1, .1, 10);
camera.position.z = 3;
const g = new T.PlaneGeometry(.85, .85);
const mat = new T.MeshBasicNodeMaterial();
const offset = instanceOffset(vec3(1, .5, .25));
mat.colorNode = vec4(objectOrigin().x.add(2).mul(.25), offset.xy.add(2).mul(.25), 1);
const copies = [-1, 1].map(x => {
  const o = new T.InstancedMesh(g, mat, 1);
  o.position.x = x * .25;
  scene.add(o);
  return { x, o, reference: new T.MeshBasicNodeMaterial() };
});
const draw = () => {
  r.beginFrame(); r.render(scene, camera);
  return Buffer.from(r.readPixels());
};
try {
  let inputs;
  for (const direction of [1, -1, 1]) {
    for (const { o, x, reference } of copies) {
      const matrix = new T.Matrix4().makeRotationZ(x * direction * Math.PI / 2)
        .scale(new T.Vector3(.5, 1.5, 1)).setPosition(.75 * x, 0, 0);
      o.setMatrixAt(0, matrix);
      o.instanceMatrix.needsUpdate = true;
      o.material = mat;
      const v = new T.Vector3(1, .5, .25).applyMatrix3(new T.Matrix3().setFromMatrix4(matrix));
      reference.colorNode = vec4((x + 2) / 4, (v.x + 2) / 4, (v.y + 2) / 4, 1);
      reference.needsUpdate = true;
    }
    const actual = draw();
    for (const { o, reference } of copies) {
      const state = r.records._byObject.get(o).find(rec => rec.material === mat).ro.getNodeBuilderState();
      inputs = state.nodeAttributes.filter(a => a.node?.referenceNode?.property === 'instanceMatrix').length;
      o.material = reference;
    }
    const expected = draw();
    assert.ok(actual.equals(expected), 'live object origin, rotation and non-uniform scale match independent CPU values');
    const sample = x => actual.subarray(4 * (128 * 32 + x), 4 * (128 * 32 + x) + 3).join();
    assert.notEqual(sample(32), sample(96), 'both instances must be visible with different colors');
  }
  assert.equal(inputs, 4, 'only the four live matrix columns');
  assert.equal(r.frame.describe(true).memory.aliasViolations, 0);
} finally {
  for (const { o, reference } of copies) { o.dispose(); reference.dispose(); }
  g.dispose(); mat.dispose();
  await r.dispose();
}
const v = native.gpuValidationReceipt(false);
assert.equal(v.counts.error + v.counts.corruption + v.liveHandles + v.outstanding.total + v.unreleasedAtShutdown.total, 0);
assert.equal(v.observed.deviceLost, false);
console.log('instance-column-check: ok', v.observed, v.counts);
