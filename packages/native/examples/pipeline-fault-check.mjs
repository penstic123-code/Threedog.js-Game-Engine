// Synchronous failure boundaries must not depend on a second successful invocation of the old effect.
import assert from 'node:assert/strict';
import { createEngine, THREE, TSL } from 'threedog-native/core';
import { native } from '../src/addon.js';

const mode = process.argv[2];
const a = new THREE.Color(0x884422), b = new THREE.Color(0x224488);
let failCandidate = false, cleanupCalls = 0, rejectReturn = false, mutate = false;
const cleanupFault = () => { cleanupCalls++; throw Error('injected target cleanup'); };
const e = createEngine({ tools: true, headless: true, width: 112, height: 72, saveDir: './out/pipeline-fault',
  warp: process.argv.includes('--warp'), renderProfile: 'unlit-flat',
  quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', postBuffers: true, log: false,
    sceneColor(color, { scenePass }) {
      if (mutate) {
        mutate = false;
        post.add({ name: 'unexpected', slot: 'ldr', node: c => c });
      }
      if (failCandidate) scenePass.renderTarget.addEventListener('dispose', cleanupFault);
      return color;
    } } });
const post = e.gfx.post;
const draw = async () => {
  await e.dev.step(1 / 60);
  return Buffer.from(e.renderer.readPixels());
};
try {
  const original = e.scene, next = new THREE.Scene();
  original.background = a;
  next.background = b;
  await e.start();
  const first = await draw();
  const h = post.add({ name: 'active', slot: 'ldr', node(c, { scene }) {
    if (rejectReturn) throw Error('handback rejected');
    if (failCandidate && scene === next) throw Error('rejected candidate');
    return c;
  } });
  const before = await draw();
  const live = post.object();
  if (mode === 'rollback') {
    failCandidate = true;
    assert.throws(() => { e.scene = next; }, /rejected candidate/);
    failCandidate = false;
    assert.equal(cleanupCalls, 1);
    assert.ok(e.scene === original && e.quality.scenePass === live.scenePass && post.object().pipeline === live.pipeline);
    assert.ok(before.equals(await draw()));
  } else if (mode === 'commit') {
    live.scenePass.renderTarget.addEventListener('dispose', cleanupFault);
    e.scene = next;
    assert.equal(cleanupCalls, 1);
    assert.ok(e.scene === next && post.object().pipeline !== live.pipeline);
    assert.ok(!before.equals(await draw()));
    e.scene = original;
    assert.ok(before.equals(await draw()));
  } else if (mode === 'allocated') {
    // The ordinary rollback case rejects before a texture exists. Draw into a real
    // offscreen target, then fail both verification and a late dispose listener.
    const rejection = Error('offscreen verification rejected');
    const release = native.release, drops = [];
    let graphDisposals = 0, texture, id;
    try {
      native.release = function (handle) {
        if (id === undefined || handle !== id) return release.apply(this, arguments);
        const count = native.resourceStats().handles;
        const result = release.apply(this, arguments);
        drops.push(count - native.resourceStats().handles);
        return result;
      };
      const tx = e.quality.stagePostCandidate({
        build: base => ({ outputNode: TSL.renderOutput(base), dispose() { graphDisposals++; } }),
        verify({ renderer, target, pipeline, backend }) {
          renderer.setRenderTarget(target);
          pipeline.render();
          texture = target.texture;
          id = backend.get(texture).id;
          target.addEventListener('dispose', cleanupFault);
          throw rejection;
        },
      });
      const result = await tx.commitPromise;
      assert.equal(result.committed, false);
      assert.equal(result.reason, 'verify-error');
      assert.equal(result.faults[0], rejection);
      assert.ok(Number.isInteger(id) && id > 0, 'verification must allocate a native color texture');
      assert.equal(graphDisposals, 1);
      assert.equal(cleanupCalls, 1);
      assert.deepEqual(drops, [1], 'exactly one release must remove the native handle');
      assert.equal(e.renderer.backend.has(texture), false);
    } finally { native.release = release; }
    assert.equal(post.object().pipeline, live.pipeline);
    assert.ok(before.equals(await draw()));
    console.log('offscreen color handle', id, 'native release deltas', drops);
  } else if (mode === 'nested') {
    let nestedBuilt = 0;
    const add = () => post.add({ name: 'parent', slot: 'ldr', node(c) {
      post.add({ name: 'nested', slot: 'ldr', node(n) { nestedBuilt++; return n; } });
      return c;
    } }, { name: 'tail', slot: 'ldr', node: c => c });
    let error;
    try { add(); } catch (err) { error = err; }
    console.log({ registered: !!post.get('nested'), nestedBuilt, error: error?.message });
    assert.match(error?.message ?? '', /building/);
    for (const key of ['parent', 'nested', 'tail']) assert.ok(!post.get(key));
    assert.ok(post.get('active') === h && before.equals(await draw()));
  } else if (mode === 'handback') {
    const hold = post.take();
    live.pipeline.outputNode = live.pipeline.outputNode.bgra;
    live.pipeline.needsUpdate = true;
    const manual = await draw();
    assert.ok(!manual.equals(before));
    rejectReturn = true;
    assert.throws(() => hold.remove(), /handback rejected/);
    assert.equal(e.describe().owned['post.chain'].writer, 'manual:game');
    assert.ok(manual.equals(await draw()));
    rejectReturn = false;
    hold.remove();
    assert.equal(e.describe().owned['post.chain'].writer, 'engine');
    assert.ok(before.equals(await draw()));
    const second = post.take();
    hold.remove();
    assert.equal(e.describe().owned['post.chain'].writer, 'manual:game');
    second.remove();
  } else if (mode === 'scene-edit') {
    mutate = true;
    assert.throws(() => { e.scene = next; }, /building/);
    assert.ok(!post.get('unexpected') && e.scene === original && live.pipeline === post.object().pipeline);
    assert.ok(before.equals(await draw()));
  } else throw Error('expected rollback, commit, allocated, nested, handback or scene-edit');
  h.remove();
  e.scene = next;
  assert.ok(!first.equals(await draw()));
  e.scene = original;
  assert.ok(first.equals(await draw()));
  console.log('PASS', mode, 'cleanup calls', cleanupCalls, 'frame bytes', first.length);
} finally { await e.dispose(); }

