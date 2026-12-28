import assert from 'node:assert/strict';
import { Runtime } from '../../engine/core/engine/runtime.js';
import { THREE as T, createEngine, runFrames } from 'threedog-native/core';

for (const mode of ['sync', 'async', 'throw', 'reject', 'close']) {
  const rt = new Runtime(true), calls = [];
  const owner = {
    time: { tick: 1 }, input: { endFixed() { calls.push('end'); } },
    _beginFixed() {
      assert.ok(rt.busy);
      rt.afterCommit(() => calls.push('saved'));
      calls.push('begin');
    },
    _fixedTail() { calls.push('late'); },
  };
  rt.compute = () => {
    if (mode === 'throw') throw Error('failure');
    if (mode === 'reject') return Promise.reject(Error('failure'));
    if (mode !== 'sync') return Promise.resolve();
  };
  const fail = mode === 'throw' || mode === 'reject';
  if (fail) {
    await assert.rejects(async () => rt.advance(owner, 1/60), /failure/);
    assert.throws(() => rt.advance(owner, 1/60), /failure/);
  } else {
    const p = rt.advance(owner, 1/60);
    if (mode === 'close') rt.closed = true;
    if (p) { assert.ok(rt.busy); await p; }
  }
  const discarded = fail || rt.closed;
  assert.deepEqual(calls, discarded ? ['begin','end'] : ['begin','late','end','saved']);
  assert.equal(rt.committed, discarded ? 0 : 1);
  assert.equal(rt.busy, false);
}

for (const windowed of process.argv.includes('--window') ? [true] : [false]) {
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(50, 16/9, .1, 50);
  const mesh = new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial({ color: 0x4499bb }));
  camera.position.z = 4;
  scene.add(mesh);
  const e = createEngine({ scene, camera, headless: !windowed, width: 192, height: 108, frameGen: false,
    quality: { preset: 'low', upscaler: 'off', ddgi: false, rt: false, log: false } });
  const absent = ['saves','session','players','cameras','ops','data','threads','audio','jobs','stream','vars','dev','control','_things'];
  function check() { for (const key of absent) assert.ok(e[key] == null, key); }
  let ticks = 0, pressed = 0;
  try {
    check();
    e.onFixed(() => { ticks++; mesh.rotation.y += .01; if (e.input.pressed('moveLeft')) pressed++; });
    await e.start();
    const before = ticks;
    await runFrames(e, 5, { press: 'KeyA:0-0' });
    assert.equal(ticks - before, 5);
    assert.equal(pressed, 1);
    const pixels = e.renderer.readPixels();
    assert.ok(new Set(new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength / 4)).size > 1);
    e.describe();
    e.scene = new T.Scene();
    assert.throws(() => { e.camera = new T.OrthographicCamera(); });
    assert.equal(e.camera, camera);
    e.scene = scene;
    await runFrames(e, 1);
    check();
  } finally {
    await e.dispose();
    await e.dispose();
    assert.equal(mesh.parent, scene);
    mesh.geometry.dispose();
    mesh.material.dispose();
  }
}
console.log('PASS publication, native minimal, scene replacement, input, shutdown');
