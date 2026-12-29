import test from 'node:test';
import assert from 'node:assert/strict';
import { Wraps } from '../core/ops/wrap.js';
import { compileForTarget } from '../render/passCompile.js';
import { drawDirect } from '../render/fx/postWebGPU.tsl.js';

test('wrap removes only its own method, including on dispose and re-wrap', () => {
  for (const release of ['remove', 'dispose', 'rewrap']) {
    const wraps = new Wraps({}), obj = Object.create({ run: () => 1 });
    const old = wraps.wrap(obj, 'run', next => next() + 1);
    assert.equal(obj.run(), 2);
    const replaced = obj.run;
    obj.run = () => 7;
    if (release === 'dispose') wraps.dispose();
    else if (release === 'remove') old.remove();
    else {
      const current = wraps.wrap(obj, 'run', next => next() * 2);
      old.remove();
      assert.equal(obj.run(), 14);
      current.remove();
    }
    assert.equal(obj.run(), 7);
    assert.equal(replaced(), 1);
    assert.deepEqual(wraps.describe(), {});
  }
  const obj = Object.create({ run: () => 1 });
  new Wraps({}).wrap(obj, 'run', next => next()).remove();
  assert.equal(Object.hasOwn(obj, 'run'), false);
});

test('direct draw always finishes occlusion, including when the renderer throws', () => {
  let done = 0;
  const renderer = { render() {} };
  const post = { engine: { renderer, gfx: { occlusion: { _sceneDrawn() { done++; } } } } };
  drawDirect(post);
  renderer.render = () => { throw Error('lost'); };
  assert.throws(() => drawDirect(post), /lost/);
  assert.equal(done, 2);
});

function renderer() {
  return Object.create({
    _compilationPromises: null, _precompilationState: null,
    contextNode: { isContextNode: true }, _nodes: { callHashCache: new Map() },
    _createObjectPipeline() {}, _beginPreCompile() {}, _finishPreCompile() {},
    getRenderTarget() {}, getActiveCubeFace() {}, getActiveMipmapLevel() {},
    getMRT() {}, setMRT() {}, setRenderTarget() {},
    async compileAsync() {
      this._precompilationState = { item: null };
      this._finishPreCompile();
    },
  });
}
const compile = (r, enter = () => {}) => compileForTarget(r, {}, {}, {}, { enter, exit() {} });

test('compile hooks last through async work and leave a borrowed renderer intact on success or failure', async () => {
  for (const result of ['ok', 'throw', 'reject']) {
    const r = renderer(), before = r._beginPreCompile;
    const finish = r._finishPreCompile = () => {};
    const run = r.compileAsync;
    r.compileAsync = async () => {
      await run.call(r);
      assert.notEqual(r._beginPreCompile, before);
      if (result === 'reject') throw Error('rejected');
    };
    if (result === 'throw') assert.throws(() => compile(r, () => { throw Error('sync'); }), /sync/);
    else if (result === 'reject') await assert.rejects(compile(r), /rejected/);
    else await compile(r);
    assert.equal(Object.hasOwn(r, '_beginPreCompile'), false);
    assert.equal(Object.hasOwn(r, '_createObjectPipeline'), false);
    assert.equal(r._finishPreCompile, finish);
  }
});

test('an incompatible renderer never disables target preparation for a second renderer', async () => {
  let enters = 0;
  await compile({}, () => enters++);
  assert.equal(enters, 0);
  await compile(renderer(), () => enters++);
  assert.equal(enters, 1);
});
