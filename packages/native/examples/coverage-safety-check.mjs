// CPU-only regression for the shared coverage model and shadow tile projection.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three/webgpu');
const { meshBounds, positionBounds } = await import('../src/scene/opaqueInputs.js');
const { CascadeReuse } = await import('../src/scene/cascadeReuse.js');
const { updateRegions } = await import('../src/scene/shadowRegions.js');
const { instanceRange } = await import('../src/scene/instanceRange.js');

const g = new T.BoxGeometry(.1, .1, .1);
const actor = new T.Mesh(g.clone(), new T.MeshBasicMaterial());
const p = actor.geometry.attributes.position;
let reads = 0;
p.getX = function (i) { reads++; return this.array[3*i] + 3; };
const camera = new T.OrthographicCamera(-4, 4, 4, -4, .1, 20);
const target = { width: 512, height: 512 };
const objects = [actor, ...Array.from({ length: 24 }, () => new T.Mesh(g, actor.material))];
const spare = objects.at(-1);
spare.position.x = -3;
for (const o of objects) {
  o.castShadow = true;
  o.frustumCulled = false;
  o.position.z = -5;
  o.updateMatrixWorld();
}
const gather = { serial: 0, objects, workCount: 0, n: objects.length };
const cache = new CascadeReuse(), entry = {};
function change(x) {
  actor.position.x = x;
  actor.updateMatrixWorld();
  const reuse = gather.serial++ > 0;
  const inputs = cache.inputsFor(gather, false);
  assert.ok(inputs);
  return updateRegions(entry, inputs, gather, target, camera, reuse);
}
function covers(rects, x, y) {
  for (let j = 0; j < rects.length; j += 4)
    if (rects[j] <= x && x < rects[j+2] && rects[j+1] <= y && y < rects[j+3]) return true;
  return false;
}
assert.equal(change(0), null);
const dirty = change(.5);
assert.ok(dirty && covers(dirty.rects, 256, 256), 'clear the old raw vertex footprint');
assert.ok(covers(dirty.rects, 288, 256), 'redraw the new raw vertex footprint');
assert.ok(!dirty.skip.has(objects[1]) && dirty.skip.has(spare), 'overlapping background must also redraw');
assert.equal(reads, 0, 'the GPU never consumed the CPU getter');
assert.ok(positionBounds(p).equals(positionBounds(g.attributes.position)));
actor.geometry.getAttribute = () => { throw Error('no speculative reads'); };
assert.equal(meshBounds(actor), null, 'an overridden geometry can bind a different stream');
delete actor.geometry.getAttribute;
assert.equal(meshBounds(actor), positionBounds(p));

const backing = new Float32Array([1e6, 4, -3, 5, 2, -1, 0, -1e6]);
const attr = new T.BufferAttribute(backing.subarray(1, 7), 3);
const b = positionBounds(attr);
assert.deepEqual(b.min.toArray(), [2, -3, 0]);
assert.deepEqual(b.max.toArray(), [4, -1, 5]);
assert.equal(positionBounds(attr), b);
attr.setX(0, 9); attr.needsUpdate = true;
assert.equal(positionBounds(attr).max.x, 9);
attr.array = new Float32Array([0, 1, 2, 3, 4, 5]);
assert.equal(positionBounds(attr).max.x, 3);
for (const [key, value] of Object.entries({ normalized: true, count: 1, itemSize: 2, isStorageBufferAttribute: true,
  isGLBufferAttribute: true, isInstancedBufferAttribute: true, isInterleavedBufferAttribute: true })) {
  const before = attr[key]; attr[key] = value;
  assert.equal(positionBounds(attr), null, 'unsupported ' + key + ' cannot use a cached box');
  attr[key] = before;
}
for (const a of [new Float32Array(0), new Float32Array(4), new Int32Array(3),
  new Float32Array([Infinity, 1, 1]), new Float32Array([0, NaN, 1])])
  assert.equal(positionBounds(new T.BufferAttribute(a, 3)), null);
const batch = new T.InstancedMesh(actor.geometry, actor.material, 2);
batch.setMatrixAt(1, new T.Matrix4().makeTranslation(2, 0, 0));
assert.ok(meshBounds(batch).max.x < 2.1);
batch.instanceMatrix.count = 3;
assert.equal(meshBounds(batch), null, 'reject an invalid instance layout even on a cache hit');
batch.instanceMatrix.count = 2;
batch.instanceMatrix.array[12] = NaN;
batch.instanceMatrix.needsUpdate = true;
assert.equal(meshBounds(batch), null);
console.log('PASS raw coverage bounds, typed layouts and caster tile overlap');

// Large, opposing translations disappear in a double precision VP product.
// Three's default view * model and projection are separate float32 operations.
actor.geometry = new T.BoxGeometry(.26, .6, .6);
const f = Math.fround;
for (const shift of [3.21, 2 ** 22 + .21]) {
  camera.left = shift - 4;
  camera.right = shift + 4;
  camera.position.x = -shift;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
  entry.tiles = null;
  assert.equal(change(.18), null);
  const viewX = f(f(camera.matrixWorldInverse.elements[12]) + f(actor.position.x));
  const projection = camera.projectionMatrix.elements;
  const screenX = x => 256 * (1 + f(f(f(viewX + f(x)) * f(projection[0])) + f(projection[12])));
  const left = screenX(-.13), right = screenX(.13);
  const region = change(-2);
  if (shift < 4) assert.ok(region?.skip.has(spare), 'ordinary off-axis projection still retains tiles');
  else assert.deepEqual([left, right], [240, 256]);
  for (let x = Math.ceil(left); x < Math.floor(right); x++)
    assert.ok(!region || covers(region.rects, x, 256), 'old float32 shadow not cleared at x=' + x);
}
console.log('PASS off-axis shadow coverage across cancelling camera translations');

// r188 reads these slots on the classic material too. Uniform writes do
// not change material.version, so a retained depth image would be stale.
const { uniform, vec3, vec4 } = await import('three/tsl');
const renderer = Object.create(T.Renderer.prototype);
renderer._cacheShadowNodes = new WeakMap();
for (const key of ['maskShadowNode', 'castShadowPositionNode', 'colorNode']) {
  const value = uniform(.2), m = new T.MeshStandardMaterial({ alphaTest: .5 });
  m[key] = key === 'maskShadowNode' ? value.greaterThan(.5) : key === 'colorNode' ? vec4(1, 1, 1, value) : vec3(value, 0, 0);
  const nodes = renderer._getShadowNodes(m);
  assert.ok(key === 'castShadowPositionNode' ? nodes.positionNode : nodes.colorNode);
  actor.material = m; gather.serial++;
  const first = cache.inputsFor(gather, false)?.generation;
  value.value = .9; gather.serial++;
  const next = cache.inputsFor(gather, false);
  assert.ok(!next || first !== next.generation, key + ' uniform changes must redraw the map');
}
actor.material = spare.material; gather.serial++;
assert.ok(cache.inputsFor(gather, false), 'ordinary casters can resume');
console.log('PASS classic shadow position, mask and alpha nodes');

// An instance or dense section may be inside the GPU clip volume even when
// the float64 camera-relative translation is outside. The whole draw is visible.
{
  const r = { _currentRenderBundle: null, records: { enabled: true }, backend: { _stream: {} },
    info: { frame: 1 }, frame: { views: { reusedSurfaceRanges: 0 } }, _renderEpoch: 1, _renderDepth: 1 };
  const mat = new T.MeshBasicMaterial(), box = new T.BoxGeometry(.5, .5, .5, 5, 5, 5);
  const instanced = new T.InstancedMesh(box, mat, 8);
  const dense = new T.BufferGeometry();
  dense.setAttribute('position', new T.Float32BufferAttribute([
    -.2, -.2, 0, .2, -.2, 0, 0, .2, 0, -3.2, -.2, 0, -2.8, -.2, 0, -3, .2, 0], 3));
  const ids = new Uint16Array(128 * 768);
  for (let i = 0; i < ids.length; ++i) ids[i] = i % 3 + (i < ids.length / 2 ? 0 : 3);
  dense.setIndex(new T.BufferAttribute(ids, 1));
  const surface = new T.Mesh(dense, mat);
  for (const g of [box, dense]) g.computeBoundingSphere();
  const failures = [];
  for (const [system, reversed] of [[T.WebGPUCoordinateSystem, true], [T.WebGPUCoordinateSystem, false], [T.WebGLCoordinateSystem, false]]) {
    const c = new T.PerspectiveCamera(60, 1, .1, 9);
    c.coordinateSystem = system; c._reversedDepth = reversed; c.updateProjectionMatrix();
    for (const [o, z] of [[instanced, false], [surface, false], [instanced, true]]) {
      if (o === instanced) {
        for (let i = 0; i < o.count; ++i) o.setMatrixAt(i, new T.Matrix4().makeTranslation(i && !z ? -3 : 0, 0, i && z ? 2 : 0));
        o.instanceMatrix.needsUpdate = true;
        o.computeBoundingSphere();
      }
      for (const offset of [0, z ? 100000003 : 100000000, 0]) {
        c.position.set(z ? 0 : offset, 0, z ? offset : 0);
        o.position.set(z ? 0 : offset + 3, 0, z ? offset - 10 : -3);
        c.updateMatrixWorld(); o.updateMatrixWorld();
        const cpu = new T.Matrix4().multiplyMatrices(c.projectionMatrix, c.matrixWorldInverse);
        assert.ok(new T.Frustum().setFromProjectionMatrix(cpu, system, reversed).intersectsObject(o));
        const f32 = m => new T.Matrix4().fromArray(Float32Array.from(m.elements));
        const gpu = f32(c.projectionMatrix).multiply(f32(c.matrixWorldInverse).multiply(f32(o.matrixWorld)));
        const point = new T.Vector3().applyMatrix4(gpu);
        const inside = Math.abs(point.x) < 1 && point.z > (system === T.WebGLCoordinateSystem ? -1 : 0) && point.z < 1;
        assert.equal(inside, offset !== 0);
        const ro = { object: o, material: mat, geometry: o.geometry, camera: c, renderer: r };
        const window = instanceRange(ro, o.geometry.index.count, o.count);
        const keptFirst = !window || (window.count && !window.first && (!window.surface || !window.ranges[2]));
        if (!!keptFirst !== inside) failures.push([system, reversed, o.constructor.name, z, offset]);
        r._renderEpoch++;
      }
    }
  }
  const many = new T.InstancedMesh(box, mat, 4096);
  const c = new T.OrthographicCamera(-1, 1, 1, -1, .1, 10);
  c.position.z = 3; c.updateMatrixWorld();
  const select = () => instanceRange({ object: many, geometry: box, material: mat, renderer: r, camera: c }, box.index.count, many.count);
  const move = x => {
    many.setMatrixAt(0, new T.Matrix4().makeTranslation(x, 0, 0));
    many.instanceMatrix.needsUpdate = true;
    r.info.frame++;
  };
  move(3);
  assert.equal(select().first, 1);
  r.info.frame += 5;
  move(0);
  assert.equal(select().first, 0, 'isolated edits still get an exact selection');
  for (let i = 0; i < 3; i++) { move(i); assert.equal(select(), null, 'no repeated full scan of an edited stream'); }
  r.info.frame += 2;
  assert.equal(select().first, 1, 'stable instance stream re-enters the selector');
  c.position.x = 1e11; c.updateMatrixWorld();
  assert.equal(select(), null, 'unbounded projection keeps the full draw');
  many.dispose(); instanced.dispose(); box.dispose(); dense.dispose(); mat.dispose();
  assert.deepEqual(failures, [], 'keep the first primitive only when its GPU projection can be visible');
  console.log('PASS range selection under float32 translation cancellation');
}

{
  const g = new T.SphereGeometry(.25, 20, 10);
  const m = new T.MeshBasicMaterial(), o = new T.InstancedMesh(g, m, 8);
  const camera = new T.OrthographicCamera(-1, 1, 1, -1, .1, 10);
  camera.position.z = 3; camera.updateMatrixWorld();
  o.setMatrixAt(0, new T.Matrix4().makeTranslation(3, 0, 0));
  o.computeBoundingSphere();
  const ro = { object: o, geometry: g, material: m, camera, renderer: { _currentRenderBundle: null } };
  const select = () => instanceRange(ro, g.index.count, o.count);
  assert.deepEqual(select(), { first: 1, count: 7 });
  const p = g.attributes.position, original = p.clone(), sphere = g.boundingSphere.clone();
  for (let i = 0; i < p.count; i++) p.setX(i, p.getX(i) - 3);
  p.needsUpdate = true;
  assert.equal(select(), null, 'the original geometry sphere no longer contains the visible first instance');
  assert.ok(g.boundingSphere.equals(sphere));
  g.computeBoundingSphere();
  assert.deepEqual(select(), { first: 0, count: 1 }, 'the corrected author sphere restores trimming');
  g.boundingSphere.radius *= .5;
  assert.equal(select(), null, 'manual edits invalidate the containment proof too');
  g.setAttribute('position', original);
  assert.equal(select(), null, 'attribute replacement invalidates the old sphere');
  g.computeBoundingSphere();
  assert.deepEqual(select(), { first: 1, count: 7 });
  o.dispose(); m.dispose(); g.dispose();
  console.log('PASS stale geometric sphere recovery without mutating authored bounds');
}
