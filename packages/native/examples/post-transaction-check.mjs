// M3-2 (Task 4B) verification: async GPU candidate verification, frame-boundary commit, compile-scope fault isolation,
// device-lost propagation, and first-class post.take() ownership before/after first build.
import assert from 'node:assert/strict';
import '../src/register.js';
const { createEngine, runFrames, THREE: T } = await import('threedog-native/core');
const TSL = await import('three/tsl');

const defer = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

// 1. post.take() BEFORE first build locks pipeline ownership across start, resize, scene swap, and quality switches.
async function testPreBuildTake() {
  const e = createEngine({
    headless: true, width: 96, height: 64, saveDir: './out/post-tx-take',
    warp: process.argv.includes('--warp'), renderProfile: 'unlit-flat',
    quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', postBuffers: true, log: false },
  });
  try {
    e.scene.background = new T.Color(0x884422);
    const hold = e.gfx.post.take();
    let builtWhileHeld = 0;
    const fx = e.gfx.post.add({
      name: 'deferred-tint',
      slot: 'final',
      node(c, { tsl }) {
        builtWhileHeld++;
        return tsl.vec4(c.bgr, c.a);
      },
    });
    await e.start();
    assert.equal(builtWhileHeld, 0, 'post.take() before start() must block initial post build');
    await runFrames(e, 1);
    const rawRgb = Array.from(e.renderer.readPixels().slice(0, 3));
    assert.deepEqual(rawRgb, [136, 68, 34], 'held pipeline must not run deferred post effect');
    // Resize, scene swap, and quality preset switch while held must NOT steal ownership.
    e.renderer.setSize(128, 80, false);
    const alt = new T.Scene();
    alt.background = new T.Color(0x226688);
    e.scene = alt;
    e.gfx.quality.preset = 'medium';
    await runFrames(e, 1);
    assert.equal(builtWhileHeld, 0, 'resize/scene swap/preset change must not overwrite held pipeline');
    assert.deepEqual(Array.from(e.renderer.readPixels().slice(0, 3)), [34, 102, 136]);
    // Releasing hold hands ownership back and builds the declared chain.
    hold.remove();
    hold.remove(); // idempotent
    assert.equal(builtWhileHeld, 1, 'releasing hold must build declared post chain');
    await runFrames(e, 1);
    assert.deepEqual(Array.from(e.renderer.readPixels().slice(0, 3)), [136, 102, 34], 'swapped B/R channels active after release');
    // Re-taking works cleanly.
    const hold2 = e.gfx.post.take();
    const buildsBefore = builtWhileHeld;
    e.gfx.post.add({ name: 'after-retake', slot: 'ldr', node: c => { builtWhileHeld++; return c; } });
    assert.equal(builtWhileHeld, buildsBefore, 're-take must block subsequent builds');
    hold2.remove();
    assert.ok(builtWhileHeld > buildsBefore);
    fx.remove();
    console.log('ok   post.take() before build + resize/scene/preset/release/re-take');
  } finally {
    await e.dispose();
  }
}

// 2. Async candidate A -> B (compile fault) -> B (empty PSO) -> B/C race -> live shaderFaults untouched -> resize/scene/take/dispose/deviceLost.
async function testAsyncTransactions() {
  const e = createEngine({
    headless: true, width: 96, height: 64, saveDir: './out/post-tx-main',
    warp: process.argv.includes('--warp'), renderProfile: 'unlit-flat',
    quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', postBuffers: true, log: false },
  });
  const draw = async () => {
    await runFrames(e, 1);
    return Array.from(e.renderer.readPixels().slice(0, 3));
  };
  try {
    e.scene.background = new T.Color(0x884422);
    await e.start();
    const baseRgb = await draw();
    assert.deepEqual(baseRgb, [136, 68, 34]);
    const backend = e.renderer.backend;
    const frameBefore = e.renderer.info.frame, callsBefore = e.renderer.info.render.calls;

    // A: normal candidate prepares, verifies offscreen (without advancing frame counter), and commits on next frame boundary.
    let aCommitted = 0;
    const txA = e.quality.stagePostCandidate({
      build: base => ({
        outputNode: TSL.renderOutput(TSL.vec4(base.bgr, base.a)),
        hdrNode: base,
        outputColorTransform: false,
      }),
      onCommit: () => { aCommitted++; },
    });
    const aReady = await txA.readyPromise;
    assert.equal(aReady.ready, true, `candidate A must pass offscreen verification, got ${JSON.stringify(aReady)}`);
    assert.equal(e.renderer.info.frame, frameBefore, 'offscreen verification must not advance renderer.info.frame');
    assert.equal(aCommitted, 0, 'candidate A must not commit before frame boundary');
    assert.equal(e.renderer.info.render.calls, callsBefore, 'verification draws do not count as live renders');
    const aRgb = await draw();
    const aResult = await txA.commitPromise;
    assert.equal(aResult.committed, true);
    assert.equal(aCommitted, 1);
    assert.deepEqual(aRgb, [34, 68, 136], 'candidate A output must appear at frame boundary');
    assert.equal(backend.shaderFaults.length, 0);

    // Pre-seed an unrelated live shaderFault to prove candidate verification NEVER clears or truncates global shaderFaults.
    const liveFault = new Error('unrelated-live-fault');
    backend.shaderFaults.push(liveFault);

    // B1 (REAL DXC failure — NO custom verify mock!): invalid HLSL intrinsic fails real DXC compile under compile scope,
    // AND repeating the exact same bad shader key hits Three's cached-failed pipeline path and MUST STILL be rejected!
    const badDxcFn = TSL.wgslFn('vec4 brokenPost( vec4 c ) { return bogus_dxc_intrinsic_xyz( c ); }');
    let b1Discarded = null;
    const txB1 = e.quality.stagePostCandidate({
      build: base => ({ outputNode: TSL.renderOutput(badDxcFn(base)), hdrNode: base, outputColorTransform: false }),
      onDiscard: reason => { b1Discarded = reason; },
    });
    const b1Res = await txB1.commitPromise;
    assert.equal(b1Res.committed, false, 'real DXC compile failure must reject candidate');
    assert.equal(b1Res.reason, 'compile-fault');
    assert.equal(b1Discarded, 'compile-fault');
    assert.deepEqual(backend.shaderFaults, [liveFault], 'real DXC candidate fault must not pollute or clear global shaderFaults');
    const passBeforeDrain = e.faults.describe().byLevel.pass ?? 0;
    assert.deepEqual(await draw(), aRgb, 'live frame must stay on A after real DXC B1 failure');
    assert.equal(e.faults.describe().byLevel.pass, passBeforeDrain + 1, 'unrelated live fault must be delivered to engine.faults on next frame, never swallowed');

    // B1b: repeating the SAME bad DXC shader hits Three's cached-failed pipeline — draw() must still catch it!
    const txB1Cached = e.quality.stagePostCandidate({
      build: base => ({ outputNode: TSL.renderOutput(badDxcFn(base)), hdrNode: base, outputColorTransform: false }),
    });
    const b1CachedRes = await txB1Cached.commitPromise;
    assert.equal(b1CachedRes.committed, false, 'cached previously-failed DXC pipeline must still be rejected');
    assert.equal(b1CachedRes.reason, 'compile-fault');
    assert.equal(backend.shaderFaults.length, 0);
    assert.deepEqual(await draw(), aRgb);

    // B1c: zero-pipeline verify (no draw at all) must be rejected as no-pipelines-verified (never false-green).
    let disposed = 0;
    const throwing = e.quality.stagePostCandidate({
      build: base => ({ outputNode: base, dispose: () => { disposed++; } }),
      verify: () => { throw Error('test rejected verification'); },
    });
    assert.equal((await throwing.commitPromise).reason, 'verify-error');
    assert.equal(disposed, 1, 'the failed verification graph releases exactly once');
    const allowVerify = defer();
    const txNoPipe = e.quality.stagePostCandidate({
      build: base => ({ outputNode: TSL.renderOutput(base), hdrNode: base, outputColorTransform: false }),
      verify: () => allowVerify.promise,
    });
    // A real frame rendered during the wait must not count as a draw by the candidate.
    const rgbDuring = await draw();
    const liveFrame = e.renderer.info.frame;
    allowVerify.resolve();
    const noPipeReady = await txNoPipe.readyPromise;
    assert.equal(noPipeReady.reason, 'no-pipelines-verified', 'a live frame cannot verify the candidate');
    assert.equal(e.renderer.info.frame, liveFrame, 'finishing verification cannot rewind a live frame');
    assert.deepEqual(rgbDuring, aRgb);
    const noPipeRes = await txNoPipe.commitPromise;
    assert.equal(noPipeRes.committed, false);
    assert.equal(noPipeRes.reason, 'no-pipelines-verified');

    // B2: candidate that produces an empty/null PSO without throwing must be rejected by verifyScopePipelines.
    const liveFault2 = new Error('unrelated-live-fault-2');
    backend.shaderFaults.push(liveFault2);
    const txB2 = e.quality.stagePostCandidate({
      build: base => ({ outputNode: TSL.renderOutput(base), hdrNode: base, outputColorTransform: false }),
      verify: ({ scope, backend: be }) => {
        const emptyPipe = { id: 'b2-empty-pso' };
        be._attachCompileScope(emptyPipe, scope);
        be.get(emptyPipe).pipeline = undefined;
      },
    });
    const b2Res = await txB2.commitPromise;
    assert.equal(b2Res.committed, false);
    assert.equal(b2Res.reason, 'empty-pso');
    assert.deepEqual(backend.shaderFaults, [liveFault2], 'empty-pso candidate must not pollute or clear global shaderFaults');
    backend.shaderFaults.length = 0;
    assert.deepEqual(await draw(), aRgb, 'live frame must stay on A after B2 empty PSO');

    // Race: B3 starts first (blocked in prepare), C starts later, finishes & commits, THEN B3 finishes late and is discarded.
    const gateB3 = defer();
    let b3Discarded = null;
    const txB3 = e.quality.stagePostCandidate({
      prepare: () => gateB3.promise,
      build: base => ({ outputNode: TSL.renderOutput(TSL.vec4(base.ggg, base.a)), hdrNode: base, outputColorTransform: false }),
      onDiscard: reason => { b3Discarded = reason; },
    });
    const txC = e.quality.stagePostCandidate({
      build: base => ({
        outputNode: TSL.renderOutput(TSL.vec4(base.r.mul(0.5), base.g.mul(0.5), base.b.mul(0.5), base.a)),
        hdrNode: base,
        outputColorTransform: false,
      }),
    });
    const cReady = await txC.readyPromise;
    assert.equal(cReady.ready, true);
    const cRgb = await draw();
    const cRes = await txC.commitPromise;
    assert.equal(cRes.committed, true);
    assert.ok(cRgb[0] > 0 && cRgb[0] < baseRgb[0], `candidate C dimmed RGB expected, got ${JSON.stringify(cRgb)}`);
    gateB3.resolve();
    const b3Res = await txB3.commitPromise;
    assert.equal(b3Res.committed, false);
    assert.equal(b3Res.reason, 'superseded');
    assert.equal(b3Discarded, 'superseded');
    assert.deepEqual(await draw(), cRgb, 'late B3 must not overwrite committed C');

    // Invalidation by resize round-trip (128x80 -> back to original 96x64) must STILL invalidate!
    const txResizeRT = e.quality.stagePostCandidate({
      build: base => ({ outputNode: TSL.renderOutput(base), hdrNode: base, outputColorTransform: false }),
    });
    assert.equal((await txResizeRT.readyPromise).ready, true);
    e.renderer.setSize(128, 80, false);
    e.renderer.setSize(96, 64, false);
    const resizeRtRes = await txResizeRT.commitPromise;
    assert.equal(resizeRtRes.committed, false);
    assert.equal(resizeRtRes.reason, 'resized');

    // Invalidation by camera swap (e.camera = cam2) must invalidate via _sourceCamera / prepareCameraSwap!
    const txCam = e.quality.stagePostCandidate({
      build: base => ({ outputNode: TSL.renderOutput(base), hdrNode: base, outputColorTransform: false }),
    });
    assert.equal((await txCam.readyPromise).ready, true);
    const cam2 = new T.PerspectiveCamera(50, 96 / 64, 0.1, 100);
    e.camera = cam2;
    const camRes = await txCam.commitPromise;
    assert.equal(camRes.committed, false);
    assert.equal(camRes.reason, 'camera-changed');

    // Verify offscreen verification preserves nodeFrame.renderId and frameId untouched.
    const ridBefore = e.renderer._nodes?.nodeFrame?.renderId;
    const txCheckRid = e.quality.stagePostCandidate({
      build: base => ({ outputNode: TSL.renderOutput(base), hdrNode: base, outputColorTransform: false }),
    });
    assert.equal((await txCheckRid.readyPromise).ready, true);
    assert.equal(e.renderer._nodes?.nodeFrame?.renderId, ridBefore, 'offscreen verification must restore nodeFrame.renderId');
    await runFrames(e, 1);
    assert.equal((await txCheckRid.commitPromise).committed, true);

    // Invalidation by scene swap before frame boundary.
    const txScene = e.quality.stagePostCandidate({
      build: base => ({ outputNode: TSL.renderOutput(base), hdrNode: base, outputColorTransform: false }),
    });
    assert.equal((await txScene.readyPromise).ready, true);
    const altScene = new T.Scene();
    altScene.background = new T.Color(0x448822);
    e.scene = altScene;
    const sceneRes = await txScene.commitPromise;
    assert.equal(sceneRes.committed, false);
    assert.equal(sceneRes.reason, 'scene-changed');

    // Invalidation by post.take() before frame boundary.
    const txTake = e.quality.stagePostCandidate({
      build: base => ({ outputNode: TSL.renderOutput(base), hdrNode: base, outputColorTransform: false }),
    });
    assert.equal((await txTake.readyPromise).ready, true);
    const hold = e.gfx.post.take();
    const takeRes = await txTake.commitPromise;
    assert.equal(takeRes.committed, false);
    assert.equal(takeRes.reason, 'post.take()');
    hold.remove();

    // Device-lost error during verification must propagate directly (NEVER swallowed to "keep old frame").
    const txLost = e.quality.stagePostCandidate({
      build: base => ({ outputNode: TSL.renderOutput(base), hdrNode: base, outputColorTransform: false }),
      verify: () => { throw Object.assign(new Error('NativeBackend: device-removed: DXGI_ERROR_DEVICE_REMOVED'), { code: 'native-device-removed' }); },
    });
    await assert.rejects(txLost.readyPromise, err => err?.code === 'native-device-removed');
    await assert.rejects(txLost.commitPromise, err => err?.code === 'native-device-removed');

    // Verify no leaked candidate faults in global shaderFaults.
    assert.equal(backend.shaderFaults.length, 0);

    // Invalidation on dispose: ready candidate settles cleanly with reason 'disposed', zero unhandled rejection.
    // A real offscreen draw can still be awaiting verification when the backend retires.
    const late = defer();
    let lateDisposed = 0;
    const txLate = e.quality.stagePostCandidate({
      build: base => ({ outputNode: TSL.renderOutput(base), dispose() { lateDisposed++; } }),
      verify: ({ renderer, target, pipeline }) => {
        renderer.setRenderTarget(target);
        pipeline.render();
        return late.promise;
      },
    });
    const txDispose = e.quality.stagePostCandidate({
      build: base => ({ outputNode: TSL.renderOutput(base), hdrNode: base, outputColorTransform: false }),
    });
    assert.equal((await txDispose.readyPromise).ready, true);
    await e.dispose();
    late.resolve();
    for (const result of await Promise.all([txLate.readyPromise, txLate.commitPromise])) {
      assert.equal(result.reason, 'disposed', 'a retired backend cannot diagnose a missing live PSO');
    }
    assert.equal(lateDisposed, 1);
    const dispRes = await txDispose.commitPromise;
    assert.equal(dispRes.committed, false);
    assert.equal(dispRes.reason, 'disposed');
    console.log('ok   async post candidate transactions (A/B1/B2/B3-vs-C/resize/scene/take/deviceLost/dispose)');
  } finally {
    if (e.phase !== 'disposed') await e.dispose();
  }
}

async function testSessionTake() {
  const e = createEngine({ state: true, gameplay: true, headless: true, width: 96, height: 64,
    argv: ['--play'], warp: process.argv.includes('--warp'), saveDir: './out/post-tx-session',
    renderProfile: 'unlit-flat', quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false } });
  try {
    await e.start();
    await runFrames(e, 2);
    const post = e.gfx.post, writer = () => e.describe().owned['post.chain'].writer;
    const old = post.take();
    assert.equal(writer(), 'manual:game');
    assert.equal(await e.session.newGame(), true);
    await runFrames(e, 2);
    assert.equal(writer(), 'engine');
    const first = post.take(), second = post.take();
    first.remove();
    assert.equal(writer(), 'manual:game');
    second.remove();
    assert.equal(writer(), 'engine', 'a reclaimed hold cannot block the next game');
    const current = post.take();
    old.remove();
    assert.equal(writer(), 'manual:game');
    current.remove();
    assert.equal(writer(), 'engine');
    console.log('PASS automatic hand-back, nested holds and stale token after restart');
  } finally { await e.dispose(); }
}
await testSessionTake();

await testPreBuildTake();
await testAsyncTransactions();
console.log('PASS post-transaction-check');
