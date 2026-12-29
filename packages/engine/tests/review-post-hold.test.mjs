import test from 'node:test';
import assert from 'node:assert/strict';
import { Scene, PerspectiveCamera } from 'three/webgpu';
import { uniform } from 'three/tsl';
import { PostFX } from '../render/PostFX.js';
import { Stacks } from '../core/ops/stacks.js';

function barePost() {
  const draws = [];
  const engine = {
    _createParams: { picture: false, ao: false, autoExposure: false }, _runtime: { adopt() {} },
    scene: new Scene(), camera: new PerspectiveCamera(), events: { emit() {} },
    gfx: { uniforms: { uTime: uniform(0) }, forgetCompiled() {} },
    renderer: { getRenderTarget: () => ({}), render: () => draws.push('direct'), getSize: v => v.set(320, 180), getPixelRatio: () => 1 },
  };
  engine.mod = new Stacks(engine);
  engine.mod.define('render.upscaler', { kind: 'value', base: 'off', save: false });
  const post = engine.gfx.post = new PostFX(engine, { antialias: 'off' });
  return { draws, post };
}

test('WebGPU take before first build keeps drawing directly until release', () => {
  const { post, draws } = barePost();
  const a = post.take(), b = post.take();
  const effect = post.add({ name: 'pending', node: c => c });
  a.remove();
  post.render(0);
  assert.equal(post.object(), null);
  b.remove();
  assert.ok(post.object()?.pipeline);
  effect.remove();
  post.render(0);
  assert.deepEqual(draws, ['direct', 'direct']);
});

test('WebGPU take retains a built pipeline even when the last listed effect is switched off', () => {
  const { post, draws } = barePost();
  const effect = post.add({ name: 'built', node: c => c });
  const hold = post.take();
  post.object().pipeline.render = () => draws.push('game');
  effect.enabled = false;
  post.render(0);
  hold.remove();
  post.render(0);
  assert.deepEqual(draws, ['game', 'direct']);
});

for (const dispose of [false, true]) test('WebGPU held stages retain removed resources until ' + (dispose ? 'dispose' : 'successful release'), () => {
  const { post } = barePost();
  const freed = [];
  const effect = post.add({ name: 'source', node: (c, { display }) => {
    display.own({ dispose: final => freed.push(final) });
    return c;
  } });
  const hold = post.take();
  effect.remove();
  assert.deepEqual(freed, []);
  if (!dispose) {
    const bad = post.add({ name: 'fails', node() { throw new Error('rejected'); } });
    assert.throws(() => hold.remove(), /rejected/);
    assert.deepEqual(freed, []);
    bad.remove();
    hold.remove();
    assert.deepEqual(freed, [true]);
  }
  post.dispose();
  assert.deepEqual(freed, [true]);
});

test('post.set accepts only declared parameters, including explicitly declared prototype names', () => {
  const { post } = barePost();
  const effect = post.add({ name: 'guard', enabled: false, params: { gain: 1, constructor: 0 }, node: c => c });
  assert.throws(() => effect.set({ toString: 2 }), /unknown/);
  assert.throws(() => effect.set([]), /set\(params\)/);
  effect.set({ constructor: 2, gain: 3 });
  assert.deepEqual(effect.params, { gain: 3, constructor: 2 });
});
