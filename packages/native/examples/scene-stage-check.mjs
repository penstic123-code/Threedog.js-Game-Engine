import { createEngine, THREE as T } from 'threedog-native/core';
import assert from 'node:assert/strict';

let reject = false;
const e = createEngine({ tools: true, sceneContract: 'resident', headless: true, width: 96, height: 64, saveDir: './out/scene-stage', warp: process.argv.includes('--warp'),
  renderProfile: 'unlit-flat', quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false, postBuffers: true,
    sceneColor(c, { scene, tsl }) {
      if (reject) throw Error('stage rejected');
      return tsl.vec4(c.rgb.mul(scene.userData.gain), c.a);
    } } });
const draw = async () => {
  await e.dev.step(1 / 60);
  return e.renderer.readPixels()[0];
};
try {
  const original = e.scene;
  original.background = new T.Color(0x888888);
  original.userData.gain = 1;
  await e.start();
  const first = await draw();
  const pass = e.quality.scenePass;
  const count = pass.renderTarget.textures.length;
  assert.throws(() => pass.getTextureNode('normal'), /native-post-conflict/);
  assert.equal(pass.renderTarget.textures.length, count);
  const next = new T.Scene();
  next.background = original.background;
  next.userData.gain = 0.2;
  const rootHandle = e.renderWorld.edit(original);
  const oldCamera = e.camera, binding = e.renderWorld;
  const stamps = e.renderer.drawnAt;
  e.camera = oldCamera.clone();
  e.camera = oldCamera;
  assert.equal(e.renderWorld, binding);
  const veto = e._viewSwap.onSceneSwap(() => ({ commit() { throw Error('subscriber veto'); } }));
  assert.throws(() => { e.scene = next; }, /subscriber veto/);
  veto.remove();
  assert.equal(e.renderWorld, binding);
  rootHandle.setVisible(true);
  assert.equal(e.renderer.drawnAt, stamps, 'rollback retains the owner');
  assert.equal(await draw(), first);
  e.scene = next;
  assert.equal(e.renderWorld.scene, next);
  assert.equal(e.renderer.renderWorld, e.renderWorld);
  assert.throws(() => rootHandle.touch());
  const nextHandle = e.renderWorld.edit(next);
  const second = await draw();
  e.scene = original;
  assert.equal(e.renderWorld.scene, original);
  assert.throws(() => rootHandle.touch());
  assert.throws(() => nextHandle.touch());
  assert.notEqual(e.renderWorld.edit(original), rootHandle);
  assert.notEqual(e.renderer.drawnAt, stamps);
  assert.equal(stamps.views, null, 'detached stamps cannot read reassigned slots or retain the old scene');
  const back = await draw();
  const post = e.gfx.post;
  let released = 0;
  const add = () => post.add({ name: 'extra', slot: 'ldr', needsBuffers: ['normal'],
    node(c, { display, tsl }) {
      display.own({ dispose() { released++; } });
      return tsl.vec4(c.rgb.mul(0.5), c.a);
    } });
  reject = true;
  assert.throws(() => { e.scene = next; }, /stage rejected/);
  assert.equal(e.scene, original);
  assert.equal(e.renderWorld.scene, original);
  for (let n = 0; n < 3; n++) assert.throws(add, /stage rejected/);
  const pipeline = e.quality.describe().pipeline;
  console.log({ first, second, back, pipeline });
  assert.ok(pipeline);
  assert.deepEqual(pipeline.postBuffers, []);
  assert.ok(!post.get('extra'));
  assert.equal(await draw(), first);
  reject = false;
  const h = add();
  const enabled = await draw();
  assert.ok(enabled > 0 && enabled < first);
  reject = true;
  assert.throws(() => h.remove(), /stage rejected/);
  assert.ok(post.get('extra') === h);
  assert.equal(released, 0);
  assert.equal(await draw(), enabled);
  reject = false;
  h.remove();
  assert.equal(released, 1);
  assert.equal(await draw(), first);
  assert.ok(second > 0 && second < first * 0.75 && back === first);
  const param = post.add({ name: 'rollbackGain', slot: 'ldr', params: { gain: 1 }, levels: { low: { gain: 0.5 }, high: {} },
    node(c, { params, tsl }) {
      if (params.gain === 2) throw Error('gain rejected');
      return tsl.vec4(c.rgb.mul(params.gain), c.a);
    } });
  const level = e.mod.get('gfx.rollbackGain');
  level.take({ owner: 'game', set: 'high' });
  assert.throws(() => param.set({ gain: 2 }), /gain rejected/);
  level.take({ owner: 'game', set: 'low' });
  level.take({ owner: 'game', set: 'high' });
  assert.equal(param.params.gain, 1);
  param.remove();
  let matching = true, builds = 0, freed = 0;
  const filter = post.add({ name: 'sceneFilter', slot: 'ldr', node(c, { scene, tsl, engine, display }) {
    if (scene === original) {
      builds++;
      display.own({ dispose() { freed++; } });
    }
    matching &&= engine.scene === scene;
    if (scene === next) {
      assert.throws(() => { engine.scene = original; }, /while validating/);
      throw Error('filter rejected');
    }
    return tsl.vec4(c.rgb.mul(0.5), c.a);
  } });
  assert.equal(await draw(), enabled);
  const live = post.object().pipeline;
  assert.throws(() => { e.scene = next; }, /filter rejected/);
  assert.deepEqual([builds, freed, live === post.object().pipeline], [1, 0, true]);
  assert.equal(e.scene, original);
  assert.equal(await draw(), enabled);
  assert.ok(matching, 'effect and engine must see the same scene');
  assert.throws(() => post.add({ name: 'brokenNormal', slot: 'ldr', needsBuffers: ['normal'],
    node() { throw Error('normal filter rejected'); } }), /normal filter rejected/);
  assert.deepEqual([builds, freed, live === post.object().pipeline], [2, 1, true]);
  assert.deepEqual(e.quality.describe().pipeline.postBuffers, []);
  assert.equal(await draw(), enabled);
  const hold = post.take();
  const owned = post.object().pipeline;
  assert.throws(() => { e.scene = next; }, /post.take/);
  assert.ok(post.object().pipeline === owned && e.scene === original);
  hold.remove();
  filter.remove();
  let cleaned = 0;
  const cleanup = post.add({ name: 'cleanup', slot: 'ldr', node(c, { display, scene }) {
    if (scene === original) {
      display.own({ dispose() { throw Error('injected cleanup failure'); } });
      display.own({ dispose() { cleaned++; } });
    }
    return c;
  } });
  e.quality.contentChanged(next);
  assert.equal(cleaned, 1);
  assert.ok(!e.faults.describe().last.some(f => f.level === 'render' && f.message.includes('injected cleanup failure')));
  cleanup.remove();
  assert.equal(await draw(), second);
  e.scene = original;
  assert.ok(e.scene === original);
  assert.equal(await draw(), first);
  console.log('PASS rejected scene, attachment add/remove, external filter and retry');
  const reset = e.quality.resetHistory;
  const previous = e.renderWorld.edit(original);
  e.quality.resetHistory = () => { throw Error('after publication'); };
  try { assert.throws(() => { e.scene = next; }, /after publication/); }
  finally { e.quality.resetHistory = reset; }
  assert.equal(e.scene, next);
  assert.equal(e.renderWorld.scene, next);
  assert.throws(() => previous.touch());
  e.scene = original;
  assert.equal(await draw(), first);
} finally { await e.dispose(); }
