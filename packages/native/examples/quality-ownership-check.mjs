// Native post and GI replacement contracts, without D3D12.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import '../src/register.js';
const addon = new URL('../src/addon.js', import.meta.url).href;
const hooks = registerHooks({ resolve(spec, ctx, next) {
  if (spec.endsWith('/addon.js') && new URL(spec, ctx.parentURL).href === addon)
    return { shortCircuit: true, url: 'data:text/javascript,export const native={},isDeviceLost=()=>false' };
  return next(spec, ctx);
} });
const [{ createPostTransactionManager }, { setupQualityGI, releaseQualityGI }, { registerGiPass, unregisterGiPass }, T, { presetSettings }] = await Promise.all([
  import('../src/quality/postTransaction.js'), import('../src/quality/gi.js'), import('../src/gi/registry.js'), import('three/webgpu'),
  import('../src/quality/resolve.js'),
]).finally(() => hooks.deregister());

test('standalone Native presets cannot select inherited keys or coerce non-strings', () => {
  for (const name of ['constructor', '__proto__', 'toString', ['low'], 4, null]) {
    assert.throws(() => presetSettings(name), { code: 'native-quality-option' });
  }
  for (const name of ['low', 'medium', 'high', 'ultra']) assert.ok(presetSettings(name).renderScale > 0);
});

function postFixture() {
  const q = { prepared: true, scene: {}, camera: {}, _baseOutputNode: {}, _pipeline: {},
    renderer: { getDrawingBufferSize: v => v.set(16,16), backend: { createCompileScope: () => ({}) } } };
  const m = createPostTransactionManager(q);
  const stage = opts => m.stage({ verifyOffscreen: false, ...opts });
  return { q, m, stage };
}

test('a candidate cannot commit textures from a retired post pipeline', async () => {
  const { q, m, stage } = postFixture();
  let discarded = 0;
  const tx = stage({ build: base => ({ outputNode: base, dispose() { discarded++; } }) });
  assert.ok((await tx.readyPromise).ready);
  q._pipeline = { outputNode: 'replacement' };
  q._baseOutputNode = {};
  assert.equal(m.commitAtFrameBoundary(), false);
  assert.equal((await tx.commitPromise).reason, 'pipeline-changed');
  assert.equal(q._pipeline.outputNode, 'replacement');
  assert.equal(discarded, 1);
  assert.equal(m.pendingCount(), 0);
});

for (const during of ['build', 'discard']) {
  test('a newer candidate staged during ' + during + ' wins and all graphs settle', async () => {
    const { q, m, stage } = postFixture();
    let winner, loser, released = 0;
    const replace = () => { winner = stage({ build: () => ({ outputNode: 'latest' }) }); };
    const first = stage({
      build() {
        if (during === 'build') replace();
        return { outputNode: 'old', dispose() { released++; } };
      },
      onDiscard: during === 'discard' ? replace : null,
    });
    if (during === 'discard') loser = stage({ build: () => 'second' });
    assert.equal(m.commitAtFrameBoundary(), true);
    assert.equal(q._pipeline.outputNode, 'latest');
    assert.equal(m.pendingCount(), 0);
    assert.equal((await first.commitPromise).reason, 'superseded');
    if (loser) assert.equal((await loser.commitPromise).reason, 'superseded');
    assert.ok((await winner.commitPromise).committed);
    assert.equal(released, 1);
  });
}

test('custom GI receives the current scene and releases its previous scene on replacement', t => {
  const a = new T.Scene(), b = new T.Scene(), mesh = new T.Mesh();
  a.add(mesh);
  const released = [];
  let reject;
  const id = 'testSceneOwners';
  const q = { renderer: { engineGI: null }, _was: { engineGI: null }, caps: { path: 'raster' }, giPassOpt: id };
  registerGiPass(id, { requiresRayHardware: false, create({ scene }) {
    if (reject) throw Error('rejected');
    return { scene, dispose() { released.push(scene); } };
  } });
  t.after(() => { releaseQualityGI(q); unregisterGiPass(id); mesh.geometry.dispose(); mesh.material.dispose(); });
  assert.equal(setupQualityGI(q, a), 'built');
  assert.equal(setupQualityGI(q, a), 'kept');
  b.add(mesh);
  reject = true;
  assert.throws(() => setupQualityGI(q,b), /rejected/);
  reject = false;
  assert.equal(setupQualityGI(q,b), 'built');
  assert.equal(q.renderer.engineGI.custom.scene, b);
  assert.deepEqual(released, [a]);
  const borrowed = { custom: { scene: b } };
  q.renderer.engineGI = borrowed;
  a.add(mesh);
  assert.equal(setupQualityGI(q,a), 'kept');
  assert.equal(q.renderer.engineGI, borrowed);
  assert.deepEqual(released, [a,b]);
});

test('ReSTIR can skip the cluster update without deleting its lights, including when compute fails', async () => {
  const { NativeLighting } = await import('../src/lighting.js');
  const lighting = new NativeLighting({ analyticSlots: 0 });
  const point = new T.PointLight(0xffffff, 1, 5);
  const node = lighting.createNode([point]);
  const lights = node.clusteredLights;
  const frame = { camera: new T.PerspectiveCamera(), frameId: 1, renderer: { compute() {} } };
  node._initGrid = () => {};
  try {
    assert.equal(lights[0], point);
    lighting.restir = true;
    node.updateBefore(frame);
    assert.equal(node._lightsCount.value, 0);
    assert.equal(node.clusteredLights, lights);
    assert.equal(lights[0], point);
    frame.renderer.compute = () => { throw Error('compute failed'); };
    assert.throws(() => node.updateBefore(frame), /compute failed/);
    assert.equal(node.clusteredLights, lights);
    assert.equal(lights[0], point);
    frame.renderer.compute = () => {};
    lighting.offGBufferLit = true;
    node.updateBefore(frame);
    assert.equal(node._lightsCount.value, 1);
    lighting.restir = false;
    node.updateBefore(frame);
    assert.equal(node._lightsCount.value, 1);
  } finally { lighting.dispose(); }
});
