#!/usr/bin/env node
// 后端出错路径：入口参数有错时报错且不留半截状态，回放中途抛异常后下一帧照常提交、画面不变。
// 每一条先故意出错（必须抛），再渲染一帧，跟出错前的画面比。默认硬件，--warp 可用软件设备。
import '../src/register.js';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');
const { native } = await import('../src/addon.js');

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const engine = createEngine({ tools: true, title: 'graph-fault', name: 'graph-fault', width: 96, height: 96, headless: true, lights: false, warp: process.argv.includes('--warp'),
  // Test replay determinism without changing temporal history. The SL fixture exercises DLSS teardown.
  quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off' }, saveDir: mkdtempSync(join(tmpdir(), 'graph-fault-')) });
await engine.start();
let failed = false;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed = true; };
const throws = (fn, re, what) => {
  try { fn(); } catch (e) { check(re.test(e.message), `${what}: ${e.message.split('\n')[0]}`); return; }
  check(false, `${what}: did not throw`);
};
const frame = async () => { await engine.dev.step(1 / 60); return Uint8Array.from(engine.renderer.readPixels()); };
const same = (a, b) => a.length === b.length && a.every((v, k) => v === b[k]);
let disposed = false;

try {
  engine.scene.background = new THREE.Color(0x203040);
  engine.scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2));
  const box = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.6, 0.6), new THREE.MeshStandardMaterial({ color: 0xcc5533 }));
  engine.scene.add(box);
  engine.camera.position.set(0, 0.6, 1.6); engine.camera.lookAt(0, 0, 0); engine.camera.updateMatrixWorld();
  for (let k = 0; k < 4; k++) await frame();
  const ref = await frame();
  const status = engine.describe('frame').frame.scene.optimizations;
  check(status.mode === 'auto' && status.paths.resident.evidence.nodes > 0 &&
    status.services.scheduler && status.paths.views.evidence.mode === 'fixed', 'frame inspection uses the registered owners');

  // B1：回放中抛异常，异常要报给 JS，下一帧照常提交
  const priorReplay = native.historyRevision?.();
  native.debugReplayFault();
  const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
  try { await frame(); } finally { [console.error, console.warn] = quiet; }
  // the frame's error goes to the one exit (src/faults.js): told, logged, listed; core's render step carries on
  const told = engine.faults.describe().last.find(l => l.level === 'render');
  check(/debug replay fault/.test(told?.message ?? ''), `replay fault surfaces through the fault exit (${told?.code})`);
  // the fault exit shows an error toast (6 s on the UI clock, which a step advances): let it go away so the picture compare sees only the 3D frame
  await engine.dev.step(7);
  check(same(await frame(), ref), 'frame after replay fault renders the same picture');
  check(native.historyRevision?.() > priorReplay, 'replay failure invalidates retained views');

  // B5：BeginPass 参数有错（resolveDepth 句柄不存在），图和 pass 栈都不变
  const rt = native.createTexture(4, 4, 'rgba8unorm', true);
  const retained = native.beginPass({ colors: [rt], viewport: [0, 0, 4, 4], clearColors: [[0, 1, 0, 1]],
    nativeView: 4, retainColor: true });
  native.endPass();
  check(retained === true, 'eligible mirror color is pinned before graph recording');
  throws(() => native.beginPass({ colors: [rt], viewport: [0, 0, 4, 4], resolveDepth: 999999 }), /unknown handle/, 'beginPass bad resolveDepth');
  // C++ fail() 的错误在 addon.js 里变成带码的错误：没有名字的是 native-addon-failed，有名字的（"framegen-unsupported: …"）是 native-<名字>，都带 fix
  let cppErr = null;
  try { native.beginPass({ colors: [rt], viewport: [0, 0, 4, 4], resolveDepth: 999999 }); } catch (e) { cppErr = e; }
  check(cppErr?.code === 'native-addon-failed' && /\[native-addon-failed\]$/.test(cppErr.message) && cppErr.fix?.length > 20, `unnamed C++ failure carries .code and .fix (${cppErr?.code})`);
  const fg = engine.frameGen.describe();
  check(!fg.hasSwapChain && fg.supported === false && !fg.requiresRestart, 'headless snapshot refuses frame generation without asking for a restart');
  let namedErr = null;
  try { engine.frameGen.enable({ frames: 2 }); } catch (e) { namedErr = e; }
  check(namedErr?.code === 'native-framegen-unsupported' && namedErr.message.includes(fg.reason) && namedErr.fix?.length > 20, `named C++ failure (framegen-unsupported) carries its own code (${namedErr?.code})`);
  // 命令流出错：整个 pass 作废，之后 endPass 报不在 pass 里
  native.beginPass({ colors: [rt], viewport: [0, 0, 4, 4], clearColors: [[1, 0, 0, 1]] });
  throws(() => native.executeStream(new Uint32Array([77]), 1), /unknown stream opcode/, 'executeStream bad opcode');
  throws(() => native.endPass(), /outside render pass/, 'endPass after abandoned pass');
  // B11：遮挡查询数量录制时就查
  throws(() => native.resolveOcclusionQueries(5000), /exceeds/, 'resolveOcclusionQueries over capacity');
  // B4：句柄种类
  const buf = native.createBuffer(64, 'vertex');
  const open = name => native.beginPass({ name, colors: [rt], viewport: [0, 0, 4, 4], clearColors: [[0, 1, 0, 1]] });
  for (const [name, words, n, reason] of [
    ['bad-type', new Uint8Array(4), 1, /must be a Uint32Array/],
    ['bad-length', new Uint32Array(1), 2, /wordCount exceeds/],
    ['bad-opcode', new Uint32Array([77]), 1, /unknown stream opcode/],
  ]) {
    open(name);
    const previous = native.historyRevision?.();
    throws(() => native.executeStream(words, n), reason, name);
    check(native.historyRevision?.() > previous, 'abandoning a pass invalidates view history');
    throws(() => native.endPass(), /outside render pass/, 'invalid stream abandons its pass');
  }
  for (const [name, words, templates, used, reason] of [
    ['bad-list-count', [10, 2, 0, 0, 1, 0], [], 0, /draw list count/],
    ['bad-list-offset', [10, 1, 0xffffffff, 0, 1, 0], [0, 0, 5], 3, /draw list template/],
    ['bad-list-arena', [10, 1, 0, 0, 1, 0], [0, 0, 5], 5, /exceeds template/],
    ['bad-list-layout', [10, 1, 0, 0, 1, 0], [1, 0xffffffff, 5], 3, /draw list layout/],
    ['bad-list-data', [10, 1, 0, 0, 1, 1], [0, 0, 5], 3, /draw list matrices/],
    ['missing-scene', [10, 1, 0, 0, 1, 0x101, 2], [0, 0, 5], 3, /draw list template/],
    ['invalid-history', [10, 1, 0, 0, 1, 0x202, 2], [0, 0, 5], 3, /draw list template/],
    ['bad-list-draw', [10, 1, 0, 0, 1, 0], [0, 0, 5], 3, /draw header/],
  ]) {
    open(name);
    throws(() => native.endPass(Uint32Array.from(words), words.length, Uint32Array.from(templates), used), reason, name);
    throws(() => native.endPass(), /outside render pass/, 'bad list abandons its pass');
  }
  const bank = native.drawStoreCreate();
  try {
    open('stale-template-prefix');
    throws(() => native.endPass(Uint32Array.of(10,1,0,0,1,0), 6, null, 3, bank, 3, null), /stale template prefix/, 'bank prefix');
    open('invalid-projection-handle');
    throws(() => native.endPass(Uint32Array.of(10,1,0,0,1,0), 6, Uint32Array.of(0,0,5), 3, bank, 0, bank), /invalid or released/, 'typed handles');
  } finally { native.drawStoreRelease(bank); }
  open('outer-control');
  native.beginNode('nested-control');
  throws(() => native.executeStream(new Uint32Array(1), 2), /wordCount exceeds/, 'nested compute owns its node');
  native.endNode();
  native.endPass();
  native.readBuffer(buf, 0, 4, new Uint8Array(4));
  const passes = native.frameStats().passes;
  check(passes.some(p => p.name === 'nested-control' && p.parent === 'outer-control'), 'parent survives nested validation');
  check(passes.every(p => !p.name.startsWith('bad-') || (p.gpuMs == null && p.selfMs == null && !p.reads.length && !p.writes.length)),
    'abandoned passes contribute no timing or dependencies');

  // No caller owns a synchronous ticket after a failed replay.
  const bytes = Uint8Array.of(11, 22, 33, 44), dst = new Uint8Array(4);
  native.writeBuffer(buf, 0, bytes);
  native.readBuffer(buf, 0, 4, dst);
  const pending = () => native.resourceStats().readbacks, before = pending();
  for (let k = 0; k < 5; k++) {
    native.debugReplayFault();
    throws(() => native.readBuffer(buf, 0, 4, dst), /debug replay fault/, 'sync read rethrows replay failure');
    check(pending() === before, 'failed sync read retires its ticket');
  }
  const ticket = native.readBufferAsync(buf, 0, 4);
  native.readBuffer(buf, 0, 4, dst);
  check(same(dst, bytes) && pending() === before + 1, 'sync recovery keeps the async ticket');
  dst.fill(0);
  check(native.readbackPoll(ticket, dst) && same(dst, bytes) && pending() === before, 'poll copies bytes and retires its ticket');
  native.cancelReadback(native.readBufferAsync(buf, 0, 4));
  native.readBuffer(buf, 0, 4, dst);
  check(pending() === before && same(dst, bytes), 'cancel preserves a pending copy through submit');
  throws(() => native.writeTexture(buf, 4, 4, new Uint8Array(64)), /is not a texture/, 'writeTexture on a buffer handle');
  // B3：只能写整级 mip
  throws(() => native.writeTexture(rt, 2, 4, new Uint8Array(64)), /does not match mip/, 'writeTexture partial mip');
  // B13：负数 / 回绕
  throws(() => native.writeBuffer(buf, -1, new Uint8Array(4)), /non-negative/, 'writeBuffer negative offset');
  throws(() => native.readBuffer(buf, 2 ** 52, 16, new Uint8Array(16)), /out of bounds/, 'readBuffer huge offset');
  // The first build of a new TLAS is empty (raytracing.js sends count 0 before any mesh): it must be a full build, not an update of
  // never-built memory; the next non-empty one is a full build too (different BLAS list). Each is submitted with a frame.
  // WARP reports no ray tracing to the engine (queryRaytracing) but builds acceleration structures; skipped where it cannot.
  let blas = 0, blasVb = 0;
  const xf = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
  let tlasMade = false;
  try { native.buildTLAS(0, xf, new Uint32Array(1), new Uint32Array(1)); tlasMade = true; } catch (e) { console.log(`skip empty TLAS: ${e.message.split('\n')[0]}`); }
  if (tlasMade) {
    const afterEmpty = await frame();
    blasVb = native.createBuffer(36, 'vertex');
    native.writeBuffer(blasVb, 0, new Uint8Array(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer));
    blas = native.createBLAS({ vertexBuffer: blasVb, vertexCount: 3, vertexStride: 12 });
    native.buildTLAS(1, xf, new Uint32Array([blas]), new Uint32Array([0xff00]));
    check(same(afterEmpty, ref) && same(await frame(), ref), 'empty TLAS, submit, then a non-empty TLAS: frames render the same picture');
  }
  // B16：TLAS 句柄归引擎（WARP 没有 DXR 时跳过）
  let tlas = 0;
  try { tlas = native.buildTLAS(0, new Float32Array(12), new Uint32Array(1), new Uint32Array(1)); } catch (e) { console.log(`skip TLAS: ${e.message.split('\n')[0]}`); }
  if (tlas) throws(() => native.release(tlas), /engine-owned TLAS/, 'release TLAS');
  // A rejected replacement must not publish any part of the new frame.
  try {
    native.rgGates([{ key: 1, name: 'before', on: false, outputs: [rt] }], [rt, 'white']);
    const before = native.frameStats();
    throws(() => native.rgGates([{ key: 2, name: 'after', on: false, outputs: [rt] }], [buf, 'black']), /not a texture/, 'invalid gate replacement');
    const after = native.frameStats();
    check(before.culled[0]?.name === 'before' && after.culled[0]?.name === 'before'
      && before.standIns === 1 && after.standIns === 1, 'gate and stand-in tables change together');
  } finally { native.rgGates([], []); }
  native.release(buf);
  native.release(rt);
  if (blas) { native.release(blas); native.release(blasVb); }

  check(same(await frame(), ref), 'frame after all record-time errors renders the same picture');

  check(engine.renderer.frame.describe().memory.aliasViolations === 0, 'no alias violations');
  // A replay fault recorded right before dispose: the teardown flush swallows it, the device and window still go and dispose does not throw
  native.debugReplayFault();
  let disposeErr = null;
  try { await engine.dispose(); } catch (e) { disposeErr = e; }
  disposed = true;
  check(!disposeErr, `dispose right after a replay fault does not throw${disposeErr ? ` (${disposeErr.message.split('\n')[0]})` : ''}`);
  check(native.resourceStats().handles === 0, 'dispose right after a replay fault tears the device down (no live handles)');
  const receipt = native.gpuValidationReceipt(false);
  console.log('GPU receipt', JSON.stringify(receipt));
  check(receipt.counts.corruption === 0 && receipt.counts.error === 0 && !receipt.observed.deviceLost && receipt.liveHandles === 0 && receipt.unreleasedAtShutdown.total === 0, 'no validation errors, live handles or abandoned tickets');
} finally { if (!disposed) await engine.dispose(); }
process.exit(failed ? 1 : 0);
