// M1-0: Verifies real native D3D12 Debug / GBV / InfoQueue receipts across isolated child processes.
// Fails if native.gpuValidationReceipt is missing, if Debug/GBV claims activation without real
// D3D12 interface arrival before device creation, or if g2-batch-runner accepts missing receipts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runGateCase } from '../tools/g2-batch-runner.mjs';

// Frame gates cache three internal textures until device shutdown, even after
// reopening. Only the caller's texture may count as a live JS resource.
function checkStandIns(native, target) {
  const initial = native.gpuValidationReceipt(false).liveHandles;
  for (const [kind, expected] of [['white', 1], ['black', 2], ['zero', 3], ['white', 3], [null, 3]]) {
    native.rgGates([], kind ? [target, kind] : []);
    const r = native.gpuValidationReceipt(false);
    assert.equal(r.persistentCaches.standIns, expected);
    assert.equal(r.liveHandles, initial);
  }
}

if (process.argv.includes('--child')) {
  await import('../src/register.js');
  const THREE = await import('three/webgpu');
  const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
  const { native } = await import('../src/addon.js');

  assert.equal(typeof native.gpuValidationReceipt, 'function', 'native.gpuValidationReceipt must be exported');
  const renderer = await new NativeRenderer({ width: 64, height: 64 }).init();
  const geom = new THREE.BoxGeometry(1, 1, 1);
  const mat = new THREE.MeshBasicNodeMaterial({ color: 0x3388cc });
  let aliasViolations;
  try {
    const scene = new THREE.Scene();
    const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
    cam.position.set(0, 0, 3);
    scene.add(new THREE.Mesh(geom, mat));
    renderer.beginFrame();
    renderer.render(scene, cam);
    const target = native.createTexture(4, 4, 'rgba8unorm', true, 1, {});
    try { checkStandIns(native, target); } finally { native.release(target); }
    aliasViolations = renderer.frame.describe().memory.aliasViolations;
    assert.equal(aliasViolations, 0);
    const liveReceipt = native.gpuValidationReceipt(true);
    console.log('LIVE_RECEIPT ' + JSON.stringify(liveReceipt));
  } finally {
    geom.dispose();
    mat.dispose();
    await renderer.dispose();
  }
  const postReceipt = native.gpuValidationReceipt(false);
  console.log('POST_RECEIPT ' + JSON.stringify(postReceipt));
  const ok = postReceipt.counts.corruption === 0 && postReceipt.counts.error === 0 && !postReceipt.observed.deviceLost;
  console.log('G2_RECEIPT ' + JSON.stringify({
    addonPath: postReceipt.addonPath,
    adapter: postReceipt.adapter,
    requested: postReceipt.requested,
    observed: postReceipt.observed,
    counts: postReceipt.counts,
    liveHandles: postReceipt.liveHandles,
    unreleasedAtShutdown: postReceipt.unreleasedAtShutdown,
    reached: 1,
    assertions: 6,
    skips: 0,
    errors: postReceipt.sampleErrors,
    outstanding: postReceipt.outstanding.total,
    aliasViolations,
  }));
  process.exit(ok ? 0 : 1);
}

if (process.argv.includes('--leak-child')) {
  await import('../src/register.js');
  const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
  const { native } = await import('../src/addon.js');
  const r = await new NativeRenderer({ width: 32, height: 32 }).init();
  const leakedTex = native.createTexture(32, 32, 'rgba8unorm', true, 1, {});
  const leakedUni = native.createBuffer(64, 'uniform');
  checkStandIns(native, leakedTex);
  native.readTextureAsync(leakedTex, 4, 4, { width: 4, height: 4 });
  assert.ok(leakedUni > 0);
  const liveBefore = native.gpuValidationReceipt(false);
  await r.dispose();
  const post = native.gpuValidationReceipt(false);
  console.log('LEAK_RECEIPT ' + JSON.stringify({ liveBefore, post }));
  process.exit(0);
}

const selfPath = fileURLToPath(import.meta.url);

// 1. Debug + GBV child via g2-batch-runner with requireGpuReceipt: true -> must PASS with real receipts
const dbgRes = runGateCase({
  caseId: 'm1-gpu-receipt-debug-gbv',
  script: selfPath,
  args: ['--child'],
  mode: { debug: true, gbv: true },
  forbidSoftwareAdapter: true,
  requireGpuReceipt: true,
  requiredNumericCounts: ['assertions', 'aliasViolations'],
});
assert.equal(dbgRes.status, 'PASS', `Debug+GBV receipt run failed: ${JSON.stringify(dbgRes)}`);
assert.equal(dbgRes.observed.debugInterfaceAcquired, true, JSON.stringify(dbgRes.observed));
assert.equal(dbgRes.observed.debugLayer, true, JSON.stringify(dbgRes.observed));
assert.equal(dbgRes.observed.gbv, true, JSON.stringify(dbgRes.observed));
assert.equal(dbgRes.observed.enabledBeforeDeviceCreate, true, JSON.stringify(dbgRes.observed));
assert.equal(dbgRes.observed.infoQueue, true, JSON.stringify(dbgRes.observed));
assert.equal(dbgRes.observed.deviceLost, false, JSON.stringify(dbgRes.observed));
assert.equal(dbgRes.outstanding, 0, JSON.stringify(dbgRes));

// 2. Perf child (debug & GBV env vars removed) -> must report requested=false, observed=false
const perfEnv = { ...process.env };
delete perfEnv.THREEDOG_NATIVE_DEBUG;
delete perfEnv.THREEDOG_NATIVE_GBV;
delete perfEnv.THREEDOG_NATIVE_DRED;
const perfRun = spawnSync(process.execPath, [selfPath, '--child'], { env: perfEnv, encoding: 'utf8', timeout: 60000 });
assert.equal(perfRun.status, 0, perfRun.stderr || perfRun.stdout);
const postLine = (perfRun.stdout || '').split(/\r?\n/).find(l => l.startsWith('POST_RECEIPT '));
assert.ok(postLine, 'missing POST_RECEIPT in perf run');
const perfReceipt = JSON.parse(postLine.slice('POST_RECEIPT '.length));
assert.equal(perfReceipt.requested.debug, false);
assert.equal(perfReceipt.requested.gbv, false);
assert.equal(perfReceipt.observed.debugLayer, false);
assert.equal(perfReceipt.observed.gbv, false);
assert.equal(perfReceipt.liveHandles, 0);
assert.equal(perfReceipt.outstanding.total, 0);
assert.equal(perfReceipt.persistentCaches.standIns, 0);
assert.equal(perfReceipt.unreleasedAtShutdown.captured, true);
assert.equal(perfReceipt.unreleasedAtShutdown.resHandles, 0);
assert.equal(perfReceipt.unreleasedAtShutdown.texReadbacks, 0);
assert.ok(perfReceipt.addonPath && perfReceipt.addonPath.endsWith('threedog_native.node'));

// 3. Negative leak-detection child -> unreleasedAtShutdown must capture leaked handles + unpolled ticket before teardown clears tables
const leakRun = spawnSync(process.execPath, [selfPath, '--leak-child'], { env: perfEnv, encoding: 'utf8', timeout: 60000 });
assert.equal(leakRun.status, 0, leakRun.stderr || leakRun.stdout);
const leakLine = (leakRun.stdout || '').split(/\r?\n/).find(l => l.startsWith('LEAK_RECEIPT '));
assert.ok(leakLine, 'missing LEAK_RECEIPT');
const { liveBefore, post: leakPost } = JSON.parse(leakLine.slice('LEAK_RECEIPT '.length));
assert.ok(liveBefore.liveHandles >= 2, `liveHandles before dispose must count leaked texture + uniform, got ${liveBefore.liveHandles}`);
assert.equal(leakPost.liveHandles, 0, 'tables cleared after shutdown');
assert.equal(leakPost.unreleasedAtShutdown.captured, true);
assert.equal(leakPost.unreleasedAtShutdown.resHandles, 1, 'the leaked JS texture is still reported exactly once');
assert.ok(leakPost.unreleasedAtShutdown.uniforms >= 1, `expected >=1 unreleased uniform at shutdown, got ${JSON.stringify(leakPost.unreleasedAtShutdown)}`);
assert.equal(leakPost.unreleasedAtShutdown.texReadbacks, 1, `expected 1 unreleased texReadback at shutdown, got ${JSON.stringify(leakPost.unreleasedAtShutdown)}`);

console.log(`PASS m1-gpu-validation-receipt-check: adapter="${dbgRes.adapter}" debug+gbv+infoQueue verified before device create, perf mode clean, leak snapshot & persistentCaches verified`);
