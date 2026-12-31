// A native draw may skip off-screen ends of a static instance buffer. Neither
// the source buffer nor its IDs may change, even as a record changes views.
import assert from 'node:assert/strict';
import '../src/register.js';
const T = await import('three/webgpu');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { instanceRange } = await import('../src/scene/instanceRange.js');
const { surfaceRange } = await import('../src/scene/surfaceRange.js');
const { native } = await import('../src/addon.js');
assert.equal(typeof native.instanceEdges, 'function');
assert.throws(() => native.instanceEdges(new Float32Array(15), new Float64Array(21), 1), /instanceEdges/);
assert.throws(() => native.instanceEdges(new Float32Array(16), new Float32Array(21), 1), /instanceEdges/);
assert.throws(() => native.instanceEdges(new Float32Array(16), new Float64Array(20), 1), /instanceEdges/);
const ids = new Float32Array(16), output = new Uint32Array(8);
const clip = new Float64Array(21);
new T.Matrix4().toArray(clip);
// Two visible triangles at opposite ends, separated by a large block of
// clipped triangles. The packed windows must stay in original source order.
const block = 256 * 3, size = 512 * block, tail = size - block;
const points = Float32Array.of(-.7,-.6,.5, 0,-.6,.5, -.35,.6,.5, 30,0,.5, .05,-.6,.5, .75,-.6,.5, .4,.6,.5);
const indices = new Uint16Array(size).fill(3);
indices.set([0, 1, 2]); indices.set([4, 5, 6], size - 3);
const pieces = new Uint32Array(16), bounds = new Float64Array(513 * 6);
const sections = (m, count, ...a) => native.surfaceRanges(bounds, clip, m, count, size, pieces, ...a);
assert.equal(sections(null, 1, points, indices), 2);
assert.deepEqual([...pieces.slice(0, 8)], [0,1,0,block, 0,1,tail,block]);
const poses = new Float32Array(48);
for (const [i, x] of [0, 100, .1].entries()) new T.Matrix4().makeTranslation(x, 0, 0).toArray(poses, i*16);
assert.equal(sections(poses, 3), 4);
assert.deepEqual([...pieces], [0,1,0,block, 0,1,tail,block, 2,1,0,block, 2,1,tail,block]);
assert.equal(sections(null, 1, points, Uint32Array.from(indices)), 2);
const flat = new Float32Array(3 * size);
for (let i = 0; i < indices.length; ++i) {
  const j = indices[i]*3;
  flat[3*i] = points[j]; flat[3*i+1] = points[j+1]; flat[3*i+2] = points[j+2];
}
assert.equal(sections(null, 1, flat, null), 2);
// Probe a dense interior. Exactly 256 invisible blocks cannot justify a
// split. A gap one block longer must be found even away from the centre.
const shifted = new Uint16Array(size);
shifted.fill(3, 201*block, 457*block);
assert.equal(sections(null, 1, points, shifted), 1);
assert.deepEqual([...pieces.slice(0, 4)], [0,1,0,size]);
shifted.fill(3, 457*block, 458*block);
assert.equal(sections(null, 1, points, shifted), 2);
assert.deepEqual([...pieces.slice(0, 8)], [0,1,0,201*block, 0,1,458*block,54*block]);
assert.throws(() => sections(null, 2), /surfaceRanges/);
assert.throws(() => sections(poses.subarray(1), 3), /surfaceRanges/);
assert.throws(() => sections(null, 1, points, indices.subarray(1)), /surfaceRanges/);
assert.throws(() => native.surfaceRanges(bounds, clip, null, 1, size, new Uint32Array(bounds.buffer)), /surfaceRanges/);
assert.equal(sections(null, 1, points.subarray(0, 6), indices), 0, 'bad index preserves the original draw');
{
  const geo = new T.BufferGeometry(), material = new T.MeshStandardMaterial();
  geo.setAttribute('position', new T.BufferAttribute(points, 3));
  geo.setIndex(new T.BufferAttribute(indices, 1));
  const object = new T.InstancedMesh(geo, material, 3);
  object.instanceMatrix.array.set(poses);
  const views = { reusedSurfaceRanges: 0 };
  const renderer = { _renderDepth: 2, _renderEpoch: 10, info: { frame: 4 }, frame: { views } };
  const ro = { renderer, object, geometry: geo, material };
  const select = (p = clip, n = 3) => surfaceRange(ro, size, n, p);
  try {
    const reflected = clip.slice();
    reflected[12] = -30;
    assert.equal(select().spans, 4);
    select(reflected);
    assert.equal(select(clip.slice()).spans, 4);
    assert.equal(views.reusedSurfaceRanges, 1, 'same view survives an intervening reflection');
    assert.equal(select(clip, 1).spans, 2);
    object.setMatrixAt(2, new T.Matrix4().makeTranslation(100, 0, 0));
    object.instanceMatrix.needsUpdate = true;
    assert.equal(select().spans, 2);
    assert.equal(views.reusedSurfaceRanges, 1, 'a changed transform cannot reuse the saved selection');
    renderer._renderEpoch++;
    assert.equal(select().spans, 2);
    assert.equal(views.reusedSurfaceRanges, 1);
    assert.equal(select().spans, 2);
    assert.equal(views.reusedSurfaceRanges, 2);
    geo.index.needsUpdate = true;
    assert.equal(select(), null, 'edits back off even on StaticDrawUsage');
    ++renderer.info.frame;
    assert.equal(select(), null);
    ++renderer.info.frame;
    assert.equal(select().spans, 2, 'the unchanged mesh rejoins the static path');
    geo.dispose();
    assert.equal(select().spans, 2);
    assert.equal(views.reusedSurfaceRanges, 2, 'disposal drops cached ranges');
    geo.getAttribute = () => { throw Error('no speculative reads'); };
    assert.equal(select(), null, 'the cached surface may not be the bound stream');
    delete geo.getAttribute;
    assert.equal(select().spans, 2);
  } finally {
    object.dispose(); geo.dispose(); material.dispose();
  }
}
assert.equal(native.instanceRanges(ids, clip, 0, 1, output), 1);
assert.deepEqual([...output.slice(0, 2)], [0, 0]);
assert.throws(() => native.instanceRanges(ids, clip, 1, 0, output), /instanceRanges/);
assert.throws(() => native.instanceRanges(ids, clip, 1, 1, output.subarray(1)), /instanceRanges/);
assert.throws(() => native.instanceRanges(ids, clip, 1, 1, new Uint32Array(ids.buffer)), /instanceRanges/);
const huge = new Float32Array(513 * 16);
assert.throws(() => native.instanceRanges(huge, clip, 513, 1, output, new Float64Array(huge.buffer), true), /instanceRanges/);
assert.throws(() => native.instanceRanges(huge, clip, 513, 1, output, new Float64Array(96), false), /instanceRanges/);
{
  const g = new T.SphereGeometry(.36, 24, 16);
  g.computeBoundingSphere();
  const o = new T.InstancedMesh(g, new T.MeshBasicMaterial(), 5);
  for (let i = 0; i < 5; i++) o.setMatrixAt(i, new T.Matrix4().makeTranslation((i - 2) * 20, 0, -3));
  const ro = { object: o, material: o.material, geometry: g, camera: new T.OrthographicCamera(-4,4,2,-2,.1,50),
    renderer: { _currentRenderBundle: null } };
  const pick = () => instanceRange(ro, g.index.count, o.count);
  assert.deepEqual(pick(), { first: 2, count: 1 });
  g.getAttribute = () => { throw Error('no speculative reads'); };
  assert.equal(pick(), null, 'custom position stream cannot be trimmed with the original sphere');
  delete g.getAttribute;
  assert.deepEqual(pick(), { first: 2, count: 1 });
  Object.defineProperty(o.material, 'positionNode', { configurable: true, get() { throw Error('speculative read'); } });
  assert.equal(pick(), null);
  delete o.material.positionNode;
  assert.deepEqual(pick(), { first: 2, count: 1 });
  o.dispose(); o.material.dispose(); g.dispose();
}
const r = await new NativeRenderer({ width: 224, height: 128 }).init();
const scene = new T.Scene(), camera = new T.OrthographicCamera(-4, 4, 2, -2, .1, 50);
scene.add(new T.HemisphereLight(0xffffff, 0xaaaaff, 1.8));
const geometry = new T.SphereGeometry(.36, 24, 16);
const basic = new T.MeshBasicMaterial(), lit = new T.MeshStandardMaterial();
const batches = [basic, basic, lit, lit].map((mat, row) => {
  const m = new T.InstancedMesh(geometry, mat, 48);
  m.position.y = row - 1.5;
  for (let i = 0; i < m.count; i++) {
    const x = 30 * (Math.floor(i / 16) - 1) + (i % 16 - 7.5) * .45;
    m.setMatrixAt(i, new T.Matrix4().makeTranslation(x, 0, 0));
    m.setColorAt(i, new T.Color().setHSL(i / 48, 1, .5));
  }
  scene.add(m);
  return m;
});
const calls = [], update = r.info.update;
let drawCalls = 0;
r.info.update = function (obj, n, k) {
  drawCalls++;
  if (obj.isInstancedMesh) calls.push(k);
  return update.call(this, obj, n, k);
};
function render(x, cull) {
  calls.length = 0;
  drawCalls = 0;
  for (const m of batches) m.frustumCulled = cull;
  camera.position.set(x, 0, 8);
  r.beginFrame(); r.render(scene, camera);
  return Buffer.from(r.readPixels());
}
function compare(x, expected) {
  const reference = render(x, false);
  assert.deepEqual(calls, batches.map(m => m.count));
  assert.equal(r.frame.describe().scene.trimmedInstances, 0);
  assert.ok(render(x, true).equals(reference), 'instance data, colours and order match full draws');
  assert.deepEqual(calls, expected.filter(n => n > 0), 'one draw per nonempty batch, only the visible span');
  assert.equal(r.frame.describe().scene.trimmedInstances, batches.reduce((n, m, i) => n + m.count - expected[i], 0));
  return reference;
}
try {
  const before = batches.map(m => m.instanceMatrix.array.slice());
  const center = compare(0, [16, 16, 16, 16]);
  if (!r.backend._stream.step) assert.ok(r.records.summary().fast >= 2, 'also covers replay');
  assert.ok(!compare(30, [16, 16, 16, 16]).equals(center));
  compare(14, [0, 0, 0, 0]);
  r.records.probe = true;
  compare(-30, [16, 16, 16, 16]);
  assert.deepEqual(r.records.probeLog, []);
  r.records.probe = false;
  for (const [i, m] of batches.entries()) {
    assert.equal(m.count, 48);
    assert.deepEqual(m.instanceMatrix.array, before[i]);
    m.setMatrixAt(0, new T.Matrix4().makeTranslation(0, 0, 1));
    m.instanceMatrix.needsUpdate = true;
    m.computeBoundingSphere();
  }
  compare(0, [32, 32, 32, 32]);
  const shear = new T.Matrix4().set(1, 1, 1, 4.6, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
  batches[0].setMatrixAt(0, shear);
  batches[0].instanceMatrix.needsUpdate = true;
  batches[0].computeBoundingSphere();
  compare(0, [32, 32, 32, 32]);   // support in X is sqrt(3) times the radius
  // A handful of high detail trees can cost more than hundreds of boxes.
  const small = new T.InstancedMesh(geometry, basic, 5);
  try {
    const tr = new T.Matrix4();
    for (let i = 0; i < 5; i++) small.setMatrixAt(i, tr.makeTranslation((i - 2) * 20, 0, 0));
    const ro = { object: small, material: basic, geometry, camera, renderer: r };
    assert.deepEqual(instanceRange(ro, geometry.index.count, small.count), { first: 2, count: 1 });
    assert.equal(instanceRange(ro, 36, small.count), null, 'small cheap batches still skip the pretest');
    small.frustumCulled = false;
    assert.equal(instanceRange(ro, geometry.index.count, small.count), null);
  } finally { small.dispose(); }
  const many = new T.InstancedMesh(geometry, basic, 16384);
  try {
    const mat = new T.Matrix4();
    for (let i = 0; i < many.count; i++) many.setMatrixAt(i, mat.makeTranslation(i % 2 ? -30 : 30, 0, 0));
    const ro = { object: many, material: basic, geometry, camera, renderer: r };
    const span = instanceRange(ro, geometry.index.count, many.count);
    assert.ok(span.first > 0 && span.count >= many.count - 2048, 'bound the CPU work on sparse large buffers');
    many.frustumCulled = false;
    assert.equal(instanceRange(ro, geometry.index.count, many.count), null);
    many.frustumCulled = true;
    assert.equal(instanceRange({ ...ro, material: new T.MeshBasicNodeMaterial() }, geometry.index.count, many.count), null);
  } finally { many.dispose(); }
  // A single dense, fully invisible interior island is worth a second
  // submission. Check that firstInstance still selects the right colours.
  const dense = new T.SphereGeometry(.4, 192, 96);
  const mixed = [0, 1].map(j => {
    const m = new T.InstancedMesh(dense, basic, 7), tr = new T.Matrix4();
    for (const [i, x] of [-30, -2, -1, 30, 28, .4, 30].entries()) {
      m.setMatrixAt(i, tr.makeTranslation(x, j * 1.3 - .6, 0));
      m.setColorAt(i, new T.Color().setHSL(i / 7, 1, .6));
    }
    scene.add(m);
    return m;
  });
  for (const m of batches) m.visible = false;
  try {
    const step = r.backend._stream.step;
    r.backend._stream.step = false;
    const sparse = new T.InstancedMesh(geometry, basic, 1024);
    try {
      const tr = new T.Matrix4();
      const ro = { object: sparse, material: basic, geometry, camera, renderer: r };
      for (let i = 0; i < 9; i++) sparse.setMatrixAt(i, tr.makeTranslation(i % 2 ? 30 : 0, 0, 0));
      const split = instanceRange(ro, 196608, 9);
      assert.equal(split.spans, 4, 'bounded even when four gaps qualify');
      assert.deepEqual([...split.ranges], [0, 1, 2, 1, 4, 1, 6, 3]);
      for (let i = 0; i < sparse.count; i++) sparse.setMatrixAt(i, tr.makeTranslation(i >= 64 && i < 960 ? 30 : 0, 0, 0));
      sparse.instanceMatrix.needsUpdate = true;
      const spans = () => {
        const s = instanceRange(ro, 3072, sparse.count);
        return [...s.ranges.subarray(0, s.spans * 2)];
      };
      assert.deepEqual(spans(), [0, 64, 960, 64]);
      sparse.setMatrixAt(500, tr.identity());
      sparse.instanceMatrix.needsUpdate = true;
      assert.deepEqual(spans(), [0, 64, 500, 1, 960, 64], 'matrix edits rebuild block bounds');
      sparse.count = 513;
      assert.deepEqual(spans(), [0, 64, 500, 1], 'partial final block');
      const radius = geometry.boundingSphere.radius;
      try {
        geometry.boundingSphere.radius = 40;
        assert.deepEqual(instanceRange(ro, 3072, sparse.count), { first: 0, count: 513 });
      } finally { geometry.boundingSphere.radius = radius; }
    } finally { sparse.dispose(); }
    const reference = render(0, true);
    assert.deepEqual(calls, [2, 1, 2, 1], 'cold split');
    assert.equal(r.frame.describe().scene.trimmedInstances, 8);
    assert.equal(r.frame.describe().scene.extraSpans, 2);
    for (let n = 0; n < 2; n++) {
      assert.ok(render(0, true).equals(reference));
      assert.deepEqual(calls, [2, 1, 2, 1], 'prepared and replayed split');
      assert.equal(r.frame.describe().scene.nativeDraws, drawCalls, 'counts both spans and output draw');
    }
    assert.ok(r.records.summary().fast > 0);
    for (const m of mixed) m.frustumCulled = false;
    assert.ok(render(0, false).equals(reference), 'split vs. complete instances, including colour');
    assert.deepEqual(calls, [7, 7]);
    for (const m of mixed) m.frustumCulled = true;
    r.records.probe = true;
    assert.ok(render(0, true).equals(reference));
    assert.deepEqual(calls, [5, 5], 'probe compares one contiguous draw');
    assert.deepEqual(r.records.probeLog, []);
    r.records.probe = false;
    for (const m of mixed) m.visible = false;
    // A renderer-generated run has already survived object culling.
    // Its own frustum flag must not suppress eligible sub-mesh trimming.
    const chunk = new T.BufferGeometry(), head = indices.slice(0, block * 128);
    chunk.setAttribute('position', new T.BufferAttribute(points, 3));
    chunk.setIndex(new T.BufferAttribute(head, 1));
    const copies = Array.from({ length: 16 }, (_, i) => {
      const o = new T.Mesh(chunk, lit);
      o.position.x = (i - 7.5) * .32;
      scene.add(o);
      return o;
    });
    try {
      copies[5].frustumCulled = false;
      const full = render(0, false);
      assert.equal(r.frame.describe().scene.optimizations.paths.ranges.reasons
        .find(reason => reason.code === 'cullingDisabled')?.example.id, copies[5].id, 'explain the original opt-out');
      assert.equal(r.frame.describe(true).scene.trimmedTriangles, 0);
      copies[5].frustumCulled = true;
      for (let j = 0; j < 2; ++j) {
        assert.ok(render(0, true).equals(full));
        const state = r.frame.describe().scene;
        assert.equal(state.mergedDraws, 15);
        assert.equal(state.trimmedTriangles, 16 * (head.length - block) / 3);
        assert.equal(state.optimizations.paths.ranges.status, 'active');
      }
      copies[7].intersectsFrustum = () => true;
      assert.ok(render(0, true).equals(full));
      assert.equal(r.frame.describe(true).scene.trimmedTriangles, 0);
    } finally {
      scene.remove(...copies);
      chunk.dispose();
    }
    const heavy = new T.BufferGeometry();
    heavy.setAttribute('position', new T.BufferAttribute(points, 3));
    heavy.setIndex(new T.BufferAttribute(indices, 1));
    const row = new T.InstancedMesh(heavy, basic, 3);
    row.instanceMatrix.array.set(poses);
    row.setMatrixAt(0, new T.Matrix4().makeTranslation(-1.3, 0, 0));
    row.setMatrixAt(2, new T.Matrix4().makeTranslation(1.3, 0, 0));
    row.instanceMatrix.needsUpdate = true;
    row.setColorAt(0, new T.Color(0xff0000));
    row.setColorAt(2, new T.Color(0x00ff00));
    scene.add(row);
    try {
      row.frustumCulled = false;
      const all = render(0, false);
      row.frustumCulled = true;
      for (let j = 0; j < 3; ++j) {
        assert.ok(render(0, true).equals(all), 'base instance and indexed section start match a full draw');
        assert.deepEqual(calls, [1,1,1,1]);
        const counters = r.frame.describe(true).scene;
        assert.equal(counters.extraSpans, 3);
        assert.equal(counters.trimmedInstances, 1);
        assert.equal(counters.trimmedTriangles, 2*(size - 2*block)/3);
      }
      const away = render(30, true);
      assert.ok(!away.equals(all));
      assert.ok(render(0, true).equals(all), 'camera changes never replace the immutable packet');
      // Keep a newly visible middle triangle even though the buffer identity
      // and the draw size have not changed.
      indices.set([0, 1, 2], size/2);
      heavy.index.needsUpdate = true;
      render(0, true);
      assert.ok(r.frame.describe(true).scene.trimmedTriangles < 2*(size - 2*block)/3);
    } finally {
      scene.remove(row); row.dispose(); heavy.dispose();
    }
    r.backend._stream.step = step;
  } finally {
    for (const m of mixed) { scene.remove(m); m.dispose(); }
    for (const m of batches) m.visible = true;
    dense.dispose();
  }
  r.records.enabled = false;
  compare(30, [16, 16, 16, 16]);
  for (const m of batches) m.instanceMatrix.setUsage(T.DynamicDrawUsage);
  compare(0, [48, 48, 48, 48]);
  assert.equal(r.frame.describe().memory.aliasViolations, 0);
  console.log('Native instance range OK');
} finally {
  for (const m of batches) m.dispose();
  geometry.dispose(); basic.dispose(); lit.dispose();
  await r.dispose();
}
