// CPU only. Real proxy retention and Three matrix data, no graphics device.
import assert from 'node:assert/strict';
import '../src/register.js';
const { Mesh, MeshBasicMaterial, PlaneGeometry } = await import('three/webgpu');
const { MeshRuns } = await import('../src/scene/meshRuns.js');
const { updateRuns, reconcileRuns } = await import('../src/scene/viewRuns.js');

const geometry = new PlaneGeometry(), material = new MeshBasicMaterial();
const bindings = { valid: true, buffers: new Map(), entries: new Map(),
  exclusiveBuffer(key) { return this.buffers.get(key) === 1; },
  invalidateResource() { this.valid = false; } };
const view = { bindings, runs: new Map() }, uploads = [];
const attributes = new Map(), backend = new Map(), runs = new MeshRuns();
const r = { _meshRuns: runs, _attributes: attributes, backend, getMRT: () => null,
  _renderEpoch: 1, drawnAt: new WeakMap(), info: { frame: 1 }, frame: { mergedDraws: 0 } };
attributes.update = a => {
  uploads.push(a.updateRanges.map(({ start, count }) => [start, count]));
  attributes.get(a).version = a.version;
  a.clearUpdateRanges();
};
function install(head) {
  const sources = Array.from({ length: 64 }, () => new Mesh(geometry, material));
  const list = sources.map(object => ({ object, geometry, material, group: null, clippingContext: null }));
  const mesh = runs.take(r, list, 0, { skipTo: 0, singleTo: 0 });
  const release = runs.retain(mesh), a = mesh.instanceMatrix;
  view.runs.set(head, { mesh, sources, release });
  const buffer = { id: head + 1, viewReaders: new Set([bindings]) };
  backend.set(a, buffer);
  attributes.set(a, { version: a.version, generation: 1 });
  const rec = { ro: { object: mesh }, state: {}, cls: {}, attrs: [a, a.version, 1], instanceCount: 64,
    draw: [5, 0, 1, 6, 64, 0, 0, 0, 0, 1, 0, buffer.id] };
  bindings.buffers.set(buffer, 1);
  bindings.entries.set(head, { merged: true, rec, buffers: [{}, buffer], state: rec.state });
  return { sources, rec, a, buffer, release };
}
try {
  const first = install(0), second = install(64);
  const patch = (...pairs) => updateRuns(r, view, Uint32Array.of(...pairs));
  for (const i of [0, 1, 4]) first.sources[i].matrixWorld.makeTranslation(1, 0, 0);
  const original = first.a.array.slice();
  second.sources[1].matrixWorld.makeScale(-1, 1, 1);
  assert.equal(patch(0, 0, 64, 1), 64);
  assert.deepEqual(first.a.array, original, 'later rejection leaves earlier proxy untouched');
  second.sources[1].matrixWorld.identity().elements[4] = .5;
  assert.equal(patch(64, 1), 64, 'shear');
  first.rec.cls.velocity = {};
  assert.equal(patch(0, 0), 0, 'velocity');
  first.rec.cls.velocity = null;
  first.rec.draw[4]--;
  assert.equal(patch(0, 0), 0, 'partial instance range');
  first.rec.draw[4]++;
  first.buffer.viewReaders.add({});
  assert.equal(patch(0, 0), 0, 'shared buffer');
  first.buffer.viewReaders = new Set([bindings]);
  assert.deepEqual(uploads, []);
  assert.equal(patch(0, 0, 0, 1, 0, 4), undefined);
  assert.deepEqual(uploads, [[[0, 32], [64, 16]]]);
  assert.equal(first.a.array[12], 1);
  first.sources[0].matrixWorld.elements[12] += Number.EPSILON;
  assert.equal(patch(0, 0), undefined);
  assert.equal(uploads.length, 1, 'rounding to identical float32 requires no write');
  view.runHeads = new WeakMap();
  bindings.remove = slot => bindings.entries.delete(slot);
  assert.deepEqual([...reconcileRuns(view, { partial: true, retire: new Set([0]) })], [0],
    'a clipped head must only retire its own group');
  assert.ok(view.runs.has(64) && runs.retained.has(second.release));
  assert.deepEqual([...bindings.entries.keys()], [64]);
  assert.equal(patch(0, 0), 0, 'released proxy');
} finally {
  runs.dispose();
  geometry.dispose();
  material.dispose();
}
console.log('resident run motion OK');
