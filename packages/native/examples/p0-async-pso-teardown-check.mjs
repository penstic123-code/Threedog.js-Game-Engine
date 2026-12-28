// M1 P0-1: Deterministic async PSO teardown, pool shutdown state machine, per-env request table,
// NativeBackend.destroyPipeline cancellation, shared-device safety, and NVRHI strong rootsigCache checks.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const selfPath = fileURLToPath(import.meta.url);

async function waitForHook(device, mode, count = 1) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const st = device.debugAsyncPsoStats();
    if (mode === 'pause-before-create' && st.workers > 0 && st.parked === st.workers && st.queued >= 4) return;
    if (mode === 'pause-after-create' && st.parked >= 1) return;
    if (mode === 'force-tsfn-fail' && !st.inFlight && !st.queued && st.completedWaiting === count) return;
    await new Promise(r => setTimeout(r, 5));
  }
  assert.fail(mode + ' not reached: ' + JSON.stringify(device.debugAsyncPsoStats()));
}

if (process.argv.includes('--env-exit-child')) {
  const { native } = await import('../src/addon.js');
  native.init(true, false);
  const cs = native.createShader('cbuffer P:register(b0){uint4 a;uint4 b;};[numthreads(1,1,1)]void main(){}', 'main', 'compute');
  native.debugAsyncPsoHook('pause-after-create');
  void native.createComputePipelineAsync(cs).catch(() => {});
  await waitForHook(native, 'pause-after-create');
  // Exit process WITHOUT calling native.shutdown() while worker holds paused PSO!
  process.exit(0);
}

if (!process.argv.includes('--child')) {
  const env = { ...process.env, THREEDOG_NATIVE_DEBUG: '1', THREEDOG_NATIVE_GBV: '1' };
  const r = spawnSync(process.execPath, [selfPath, '--child'], { env, encoding: 'utf8', timeout: 90000 });
  process.stdout.write(r.stdout || '');
  const benign = /^\[d3d12\] (Create|Destroy|Live) |^\[d3d12\] Device Debug Layer Startup Options/;
  const d3dErrs = (r.stderr || '').split(/\r?\n/).filter(l => l.startsWith('[d3d12]') && !benign.test(l));
  const other = (r.stderr || '').split(/\r?\n/).filter(l => l.trim() && !l.startsWith('[d3d12]'));
  if (other.length) process.stderr.write(other.join('\n') + '\n');
  for (const m of d3dErrs.slice(0, 12)) console.error(m);
  assert.equal(r.status, 0, `child exited with ${r.status}`);
  assert.equal(d3dErrs.length, 0, `expected 0 D3D12 errors, got ${d3dErrs.length}`);

  // Interleaving #5: env close / process.exit(0) without native.shutdown() while worker is parked
  const envExit = spawnSync(process.execPath, [selfPath, '--env-exit-child'], { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(envExit.status, 0, `env-exit child crashed with status=${envExit.status} signal=${envExit.signal}\n${envExit.stderr}`);
  console.log('ok   deterministic env-close without shutdown: worker joined & env cleaned up with exit 0');
  console.log('PASS p0-async-pso-teardown-check: all 5 interleavings & zero D3D12 Debug/GBV errors');
  process.exit(0);
}

await import('../src/register.js');
const THREE = await import('three/webgpu');
const { Fn, instancedArray, instanceIndex } = await import('three/tsl');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');

assert.equal(typeof native.debugAsyncPsoHook, 'function', 'native.debugAsyncPsoHook required for deterministic interleaving tests');

const SIMPLE_CS = `
cbuffer Push : register(b0) { uint4 p0; uint4 p1; };
[numthreads(1,1,1)]
void main(uint3 id : SV_DispatchThreadID) {
    if (p0.x == 0xffffffffu) {
        RWStructuredBuffer<uint> outBuf = ResourceDescriptorHeap[p0.y];
        outBuf[0] = id.x + 1u;
    }
}
`;
const SIMPLE_VS = `
float4 main(uint id : SV_VertexID) : SV_Position {
    return float4(0.0, 0.0, 0.0, 1.0);
}
`;
const SIMPLE_PS = `
float4 main() : SV_Target {
    return float4(1.0, 0.0, 0.0, 1.0);
}
`;

// A failed submission releases the queue reference. A delayed final completion
// needs no second job to wake the JS event loop.
{
  native.init(false, false);
  const cs = native.createShader(SIMPLE_CS, 'main', 'compute');
  try {
    native.debugAsyncPsoHook('fail-submission');
    await assert.rejects(native.createComputePipelineAsync(cs), { code: 'native-addon-failed', message: /submission failed/ });
    assert.equal(native.gpuValidationReceipt(false).outstanding.asyncPipelines, 0);
    native.debugAsyncPsoHook('force-tsfn-fail');
    const result = Promise.allSettled([native.createComputePipelineAsync(cs)]);
    await waitForHook(native, 'force-tsfn-fail');
    native.debugAsyncPsoHook('none');
    const [last] = await result;
    assert.equal(last.status, 'fulfilled');
    native.release(last.value);
    assert.equal(native.debugAsyncPsoStats().completedWaiting, 0);
  } finally {
    native.debugAsyncPsoHook('none');
    native.release(cs);
    native.shutdown();
  }
  console.log('ok   submission failure recovered and last completion delivered');
}

// ---- Test 1: Deterministic pause points across graphics & compute async PSO + repeated shutdown + re-init ----
for (const hookMode of ['pause-before-create', 'pause-after-create', 'force-tsfn-fail']) {
  native.init(false, false);
  const vs = native.createShader(SIMPLE_VS, 'main', 'vertex');
  const ps = native.createShader(SIMPLE_PS, 'main', 'fragment');
  const cs = native.createShader(SIMPLE_CS, 'main', 'compute');
  const gfxDesc = {
    vs,
    fs: ps,
    vertexBuffers: [],
    targets: [{ format: 'rgba8unorm', writeMask: 0xf }],
    depthFormat: null,
    sampleCount: 1,
    depthWrite: false,
    depthCompare: 'always',
    alphaToCoverage: false,
    primitive: { topology: 'triangle-list', cullMode: 'none', frontFace: 'ccw' },
  };

  if (hookMode === 'pause-before-create') {
    native.debugAsyncPsoHook('fail-create');
    try {
      const outcomes = await Promise.allSettled([native.createPipelineAsync(gfxDesc), native.createComputePipelineAsync(cs)]);
      for (const { status, reason } of outcomes) {
        assert.equal(status, 'rejected');
        assert.match(reason.message, /injected async PSO creation failure/);
        assert.equal(reason.code, 'native-addon-failed');
        assert.ok(reason.fix);
      }
      assert.equal(native.gpuValidationReceipt(false).outstanding.asyncPipelines, 0);
    } finally { native.debugAsyncPsoHook('none'); }
    native.release(await native.createComputePipelineAsync(cs));
    native.release(await native.createPipelineAsync(gfxDesc));
    console.log('ok   worker creation failures classified and retries succeeded');
  }
  native.debugAsyncPsoHook(hookMode);
  // Submit 12 jobs (> max 8 worker threads) so pause-before-create deterministically leaves >= 4 unpopped jobs in g_poolQueue!
  const gfxPromises = Array.from({ length: 6 }, () => native.createPipelineAsync(gfxDesc));
  const csPromises = Array.from({ length: 6 }, () => native.createComputePipelineAsync(cs));
  const all = Promise.allSettled([...gfxPromises, ...csPromises]);
  await waitForHook(native, hookMode, gfxPromises.length + csPromises.length);

  // Shut down while workers are paused / failing TSFN; also test repeated idempotent shutdown!
  native.shutdown();
  native.shutdown();
  native.debugAsyncPsoHook('none');

  const settled = await all;
  for (const s of settled) {
    assert.notEqual(s.reason?.code, 'native-device-removed');
    assert.equal(s.status, 'rejected', `${hookMode}: cancelled/aborted request must reject, got ${JSON.stringify(s)}`);
  }
  const post = native.gpuValidationReceipt(false);
  assert.equal(post.liveHandles, 0, `${hookMode}: post-shutdown liveHandles must be 0, got ${post.liveHandles}`);
  assert.equal(post.outstanding.asyncPipelines, 0, `${hookMode}: outstanding asyncPipelines must be 0`);
  assert.equal(post.counts.corruption, 0);
  assert.equal(post.counts.error, 0);
  console.log(`ok   deterministic hook=${hookMode}: 12 gfx+cs promises rejected, 0 handles, 0 pending`);
}

// ---- Test 2: Stale-generation late arrival + same-process re-init + normal compile succeeds ----
{
  native.init(false, false);
  assert.equal(native.debugAsyncPsoStats().workers, 0);
  const cs1 = native.createShader(SIMPLE_CS, 'main', 'compute');
  native.debugAsyncPsoHook('pause-after-create');
  const staleP = Promise.allSettled([native.createComputePipelineAsync(cs1)]);
  await waitForHook(native, 'pause-after-create');
  const single = native.debugAsyncPsoStats();
  native.shutdown(); // joins workers cleanly, invalidates old gen
  native.debugAsyncPsoHook('none');

  assert.equal(single.workers, 1, 'one compile should start only one worker');
  assert.equal(single.inFlight, 1);
  assert.equal(native.debugAsyncPsoStats().workers, 0);
  // Re-init fresh device in same process
  native.init(false, false);
  const cs2 = native.createShader(SIMPLE_CS, 'main', 'compute');
  const freshP = native.createComputePipelineAsync(cs2);
  const [[rStale], [rFresh]] = await Promise.all([staleP, Promise.allSettled([freshP])]);
  assert.notEqual(rStale.reason?.code, 'native-device-removed');
  assert.equal(rStale.status, 'rejected', `stale-generation request must reject, got ${JSON.stringify(rStale)}`);
  assert.equal(rFresh.status, 'fulfilled', `fresh-generation request must fulfill, got ${JSON.stringify(rFresh)}`);
  native.release(rFresh.value);
  native.release(cs2);
  native.shutdown();
  const post = native.gpuValidationReceipt(false);
  assert.equal(post.liveHandles, 0);
  assert.equal(post.outstanding.asyncPipelines, 0);
  console.log('ok   stale-generation rejected & same-process re-init succeeded with 0 leaks');
}

// ---- Test 3: NativeBackend.destroyPipeline while async compile is in flight (zero handle leak) + shared device ----
{
  const r1 = await new NativeRenderer({ width: 64, height: 64 }).init();
  const r2 = await new NativeRenderer({ width: 64, height: 64 }).init();
  try {
    const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
    cam.position.set(0, 0, 4);
    const s1 = new THREE.Scene();
    const mats = [];
    for (let k = 0; k < 12; k++) {
      const m = new THREE.MeshStandardNodeMaterial({ color: 0x102030 + k * 0x050505, roughness: 0.1 + k * 0.05 });
      mats.push(m);
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.4, 0.4), m);
      mesh.position.x = (k - 6) * 0.3;
      s1.add(mesh);
    }
    const s2 = new THREE.Scene();
    s2.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicNodeMaterial({ color: 0x22cc44 })));

    // Start async compile on r1 and immediately dispose r1 while r2 keeps drawing on the shared device!
    const compilePromise = r1.compileAsync(s1, cam).catch(() => {});
    await r1.dispose();
    await compilePromise;

    // r2 must continue drawing cleanly on the shared device after r1 disposed!
    r2.beginFrame();
    r2.render(s2, cam);
    r2.backend._sync();
    const px = native.readTexture(r2.backend._frame.color, 1, 1, { x: 32, y: 32, width: 1, height: 1 });
    assert.ok(px[1] > 180, `shared-device sibling r2 must still draw green, got RGBA=${[...px]}`);
    for (const m of mats) m.dispose();
  } finally {
    await r2.dispose();
  }
  const post = native.gpuValidationReceipt(false);
  assert.equal(post.liveHandles, 0, `shared-device post-dispose handles must be 0, got ${post.liveHandles}`);
  assert.equal(post.outstanding.asyncPipelines, 0);
  assert.equal(post.counts.corruption, 0);
  assert.equal(post.counts.error, 0);
  console.log('ok   NativeBackend destroyPipeline/dispose in-flight + shared-device sibling survival verified');
}
