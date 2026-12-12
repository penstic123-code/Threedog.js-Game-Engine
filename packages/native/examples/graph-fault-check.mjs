#!/usr/bin/env node
// 后端出错路径：入口参数有错时报错且不留半截状态，回放中途抛异常后下一帧照常提交、画面不变。
// 每一条先故意出错（必须抛），再渲染一帧，跟出错前的画面比。WARP 上跑，不需要真显卡。
import '../src/register.js';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');
const { native } = await import('../src/addon.js');

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const engine = createEngine({ title: 'graph-fault', name: 'graph-fault', width: 96, height: 96, headless: true, lights: false, warp: true, quality: 'low', saveDir: mkdtempSync(join(tmpdir(), 'graph-fault-')) });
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

  // B1：回放中抛异常，异常要报给 JS，下一帧照常提交
  native.debugReplayFault();
  const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
  try { await frame(); } finally { [console.error, console.warn] = quiet; }
  // the frame's error goes to the one exit (src/faults.js): told, logged, listed; core's render step carries on
  const told = engine.faults.describe().last.find(l => l.level === 'render');
  check(/debug replay fault/.test(told?.message ?? ''), `replay fault surfaces through the fault exit (${told?.code})`);
  // the fault exit shows an error toast (6 s on the UI clock, which a step advances): let it go away so the picture compare sees only the 3D frame
  await engine.dev.step(7);
  check(same(await frame(), ref), 'frame after replay fault renders the same picture');

  // B5：BeginPass 参数有错（resolveDepth 句柄不存在），图和 pass 栈都不变
  const rt = native.createTexture(4, 4, 'rgba8unorm', true);
  throws(() => native.beginPass({ colors: [rt], viewport: [0, 0, 4, 4], resolveDepth: 999999 }), /unknown handle/, 'beginPass bad resolveDepth');
  // C++ fail() 的错误在 addon.js 里变成带码的错误：没有名字的是 native-addon-failed，有名字的（"framegen-unsupported: …"）是 native-<名字>，都带 fix
  let cppErr = null;
  try { native.beginPass({ colors: [rt], viewport: [0, 0, 4, 4], resolveDepth: 999999 }); } catch (e) { cppErr = e; }
  check(cppErr?.code === 'native-addon-failed' && /\[native-addon-failed\]$/.test(cppErr.message) && cppErr.fix?.length > 20, `unnamed C++ failure carries .code and .fix (${cppErr?.code})`);
  let namedErr = null;
  try { engine.frameGen.enable({ frames: 2 }); } catch (e) { namedErr = e; }
  check(namedErr?.code === 'native-framegen-unsupported' && namedErr.fix?.length > 20, `named C++ failure (framegen-unsupported) carries its own code (${namedErr?.code})`);
  // 命令流出错：整个 pass 作废，之后 endPass 报不在 pass 里
  native.beginPass({ colors: [rt], viewport: [0, 0, 4, 4], clearColors: [[1, 0, 0, 1]] });
  throws(() => native.executeStream(new Uint32Array([77]), 1), /unknown stream opcode/, 'executeStream bad opcode');
  throws(() => native.endPass(), /outside render pass/, 'endPass after abandoned pass');
  // B11：遮挡查询数量录制时就查
  throws(() => native.resolveOcclusionQueries(5000), /exceeds/, 'resolveOcclusionQueries over capacity');
  // B4：句柄种类
  const buf = native.createBuffer(64, 'vertex');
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
  native.release(buf);
  native.release(rt);
  if (blas) { native.release(blas); native.release(blasVb); }

  check(same(await frame(), ref), 'frame after all record-time errors renders the same picture');

  // A replay fault recorded right before dispose: the teardown flush swallows it, the device and window still go and dispose does not throw
  native.debugReplayFault();
  let disposeErr = null;
  try { await engine.dispose(); } catch (e) { disposeErr = e; }
  disposed = true;
  check(!disposeErr, `dispose right after a replay fault does not throw${disposeErr ? ` (${disposeErr.message.split('\n')[0]})` : ''}`);
  check(native.resourceStats().handles === 0, 'dispose right after a replay fault tears the device down (no live handles)');
} finally { if (!disposed) await engine.dispose(); }
process.exit(failed ? 1 : 0);
