// Three real view identities of one dense instanced object. Compare every
// reused selection with the native selector, including actual cut windows.
import '../src/register.js';
import assert from 'node:assert/strict';
const { native } = await import('../src/addon.js');
const { surfaceRange } = await import('../src/scene/surfaceRange.js');
const T = await import('three/webgpu');
const block = 256 * 3, blocks = 320, vertices = block * blocks;
const g = new T.BufferGeometry(), mat = new T.MeshStandardMaterial();
const p = new T.BufferAttribute(Float32Array.of(-.4,0,.2, -.2,.1,.2, -.2,-.2,.2, 2,0,.2, 3.1,0,.2), 3);
const a = new T.BufferAttribute(new Uint16Array(vertices), 1);
for (let i = 0; i < blocks; ++i) a.array.fill(i < 18 ? 0 : i < 310 ? 3 : 4, i*block, (i+1)*block);
g.setAttribute('position', p); g.setIndex(a);
const object = new T.InstancedMesh(g, mat, 24);
for (let i = 0; i < object.count; i++)
  object.setMatrixAt(i, new T.Matrix4().makeTranslation((i%2)*.2, (i%5)*.1, 0));
const cameras = [new T.PerspectiveCamera(), new T.OrthographicCamera(), new T.PerspectiveCamera()];
const views = { reusedSurfaceRanges: 0 };
const renderer = { _renderDepth: 2, _renderEpoch: 1, info: { frame: 1 }, _attributes: { disposeVersion: 0 }, frame: { views } };
const ro = { renderer, object, geometry: g, material: mat };
const clips = cameras.map((_, i) => {
  const clip = new Float64Array(21);
  new T.Matrix4().makeTranslation(-i * 1.5, 0, 0).toArray(clip);
  return clip;
});
const advance = () => { ++renderer.info.frame; ++renderer._renderEpoch; };
const pick = i => {
  ro.camera = cameras[i];
  return surfaceRange(ro, vertices, object.count, clips[i]);
};
const expected = i => {
  const r = new Uint32Array(16);
  const n = native.surfaceRanges(new Float64Array((blocks + 1) * 6), clips[i], object.instanceMatrix.array,
    object.count, vertices, r, p.array, a.array);
  return Array.from(r.subarray(0, 4*n));
};
const check = i => {
  const s = pick(i);
  const actual = Array.from(s.ranges.subarray(0, 4*s.spans));
  assert.deepEqual(actual, expected(i));
  return actual;
};
function test() {
  const first = cameras.map((_, i) => check(i));
  assert.notDeepEqual(first[0], first[2]);
  for (let f = 0; f < 8; ++f) {
    advance();
    clips[0][12] -= .1; // only camera 0 moves
    for (const i of [0, 2, 1]) check(i);
  }
  assert.equal(views.reusedSurfaceRanges, 16, 'two stationary projections across eight changed frames');
  let n = views.reusedSurfaceRanges;
  function miss(label, change) {
    advance(); change(); check(2);
    assert.equal(views.reusedSurfaceRanges, n, label);
    advance(); check(2); assert.equal(views.reusedSurfaceRanges, ++n);
  }
  miss('matrix version', () => {
    object.setMatrixAt(1, new T.Matrix4().makeTranslation(30, 0, 0));
    object.instanceMatrix.needsUpdate = true;
  });
  miss('different instance array', () => { object.instanceMatrix.array = object.instanceMatrix.array.slice(); });
  miss('instance count', () => { object.count -= 2; });
  miss('depth convention', () => { clips[2][20] = 1; });
  miss('changed vertex', () => { p.setX(4, 50); p.needsUpdate = true; });
  advance(); advance(); advance();
  miss('new indices', () => { a.array.fill(3); a.needsUpdate = true; });
  miss('released attributes', () => { renderer._attributes.disposeVersion++; });
  miss('released geometry', () => g.dispose());
  console.log('PASS exact dense selection per camera, geometry, depth, attribute and instance version');
}
function bench() {
  const samples = [], moving = process.argv.includes('--move-all');
  let hits = 0, checksum = 0;
  for (let f = -65; f < 600; ++f) {
    advance();
    clips[0][12] = Math.sin(.07*f) * .5;
    if (moving) for (let i = 1; i < 3; i++) clips[i][12] = -1.5*i + clips[0][12];
    const prior = views.reusedSurfaceRanges;
    const start = performance.now();
    for (let i = 0; i < 3; ++i) {
      const s = pick(i);
      checksum += s.spans + s.ranges[3];
    }
    if (f >= 0) { samples.push(performance.now() - start); hits += views.reusedSurfaceRanges - prior; }
  }
  samples.sort((a,b) => a-b);
  console.log(JSON.stringify({ moving, frames: samples.length, checksum, hits, medianMs: samples[300], p95Ms: samples[570] }));
}
try { if (process.argv.includes('--bench')) bench(); else test(); }
finally { object.dispose(); mat.dispose(); g.dispose(); }
