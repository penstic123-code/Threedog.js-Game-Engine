// CPU only. Probe the same list used by ordered spans and by MeshRuns.take.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import '../src/register.js';

const { Group, Mesh, MeshBasicMaterial, PlaneGeometry } = await import('three/webgpu');
const { output } = await import('three/tsl');
const { canUseRuns, MeshRuns, runCandidate } = await import('../src/scene/meshRuns.js');

function fixture(t) {
  const geometry = new PlaneGeometry(), material = new MeshBasicMaterial(), parent = new Group();
  const list = Array.from({ length: 64 }, () => {
    const object = new Mesh(geometry, material);
    parent.add(object);
    return { object, geometry, material, group: null, clippingContext: null };
  });
  const runs = new MeshRuns(), scan = { skipTo: 0, singleTo: 0 };
  const outputs = { output };
  const r = { getMRT: () => ({ outputNodes: outputs }), backend: {}, _renderEpoch: 1,
    drawnAt: new WeakMap(), info: { frame: 1 }, frame: { mergedDraws: 0 } };
  t.after(() => { runs.dispose(); geometry.dispose(); material.dispose(); });
  return { geometry, material, parent, list, outputs, r, runs, scan,
    candidate: i => runCandidate(list, i, scan), take: i => runs.take(r, list, i, scan) };
}

test('a rejected run leaves the contiguous suffix to replay until a hook restores batching', t => {
  const { parent, list, take, candidate, runs, scan } = fixture(t);
  parent.userData.batch = false;
  const hook = list[20].object;
  hook.onBeforeRender = function () { delete this.onBeforeRender; delete parent.userData.batch; };
  assert.equal(take(0), null);
  for (let i = 1; i <= 20; i++) assert.equal(candidate(i), false);
  assert.equal(runs.pools.size, 0);
  assert.equal(scan.skipTo, 0);
  Object.defineProperty(parent.userData, 'batch', { configurable: true, get() { assert.fail('speculative batch getter'); } });
  assert.ok(candidate(21), 'unknown policy hands control back to take');
  const data = parent.userData;
  parent.userData = new Proxy(data, { getOwnPropertyDescriptor() { assert.fail('speculative proxy trap'); } });
  assert.ok(candidate(21));
  parent.userData = data;
  hook.onBeforeRender();
  assert.ok(candidate(21));
  assert.equal(take(21).count, 43);
});

test('live material and object restrictions release a candidate without speculative callbacks', t => {
  const { material, geometry, list, take, candidate } = fixture(t);
  material.lightMap = {};
  assert.equal(take(0), null);
  assert.equal(candidate(1), false);
  Object.defineProperty(material, 'onBeforeCompile', { configurable: true, get() { assert.fail('repeated shareable check'); } });
  for (let i = 1; i <= 32; i++) assert.equal(take(i), null);
  delete material.onBeforeCompile;
  Object.defineProperty(material, 'lightMap', { configurable: true, get() { assert.fail('speculative material getter'); } });
  assert.ok(candidate(1));
  Object.defineProperty(material, 'lightMap', { value: null, writable: true });
  const o = list[1].object;
  o.matrixWorld.elements[0] = -1;
  assert.equal(take(1), null);
  o.matrixWorld.elements[0] = 1;
  o.matrixWorld.determinantAffine = () => assert.fail('custom determinant');
  assert.equal(take(1), null);
  delete o.matrixWorld.determinantAffine;
  geometry.getAttribute = () => assert.fail('custom attribute');
  assert.equal(take(1), null);
  delete geometry.getAttribute;
  assert.ok(candidate(1));
  assert.equal(take(1).count, 63);
});

test('ray identity is rechecked only when a run is ready to commit', t => {
  const { r, list, take, candidate } = fixture(t);
  assert.ok(canUseRuns(r, list, {}));
  let reads = 0;
  r.raytracing = { get shadows() { reads++; return true; } };
  assert.ok(candidate(0));
  assert.equal(reads, 0);
  list[24].object.onBeforeRender = () => { r.raytracing = null; };
  assert.equal(take(0), null);
  assert.equal(reads, 1);
  list[24].object.onBeforeRender();
  assert.equal(take(25).count, 39);
});

test('additional MRT guides installed after admission veto a run until the next hook', t => {
  const { r, list, outputs, runs, take } = fixture(t);
  assert.ok(canUseRuns(r, list, {}));
  const first = list[0].object, restore = list[26].object;
  first.onBeforeRender = () => { outputs.guide = output; };
  restore.onBeforeRender = () => { delete outputs.guide; };
  first.onBeforeRender();
  assert.equal(canUseRuns(r, list, {}), false);
  assert.equal(take(1)?.count ?? 0, 0);
  assert.equal(runs.pools.size, 0);
  assert.equal(r.frame.mergedDraws, 0);
  restore.onBeforeRender();
  assert.equal(take(27).count, 37);
});
