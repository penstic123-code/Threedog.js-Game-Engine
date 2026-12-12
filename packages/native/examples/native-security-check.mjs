#!/usr/bin/env node
// 安全加固检查：JS 传错类型/越界参数得到明确报错而不是崩溃（N2/N3），present 的格式与改尺寸失败（N1/N4，--windowed），
// WebView2 拒绝 file:// 与外部导航、消息队列有上限（N5）。
import '../src/register.js';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { native } = await import('../src/addon.js');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const windowed = process.argv.includes('--windowed');

const throwsWith = (fn, re, what) => {
  assert.throws(fn, e => { assert.match(String(e?.message), re, `${what}: wrong message "${e?.message}"`); return true; }, `${what}: must throw`);
};

async function checkArrays(renderer) {
  // N2：TypedArray 的具体类型要对（Uint8Array 的 ElementLength 是字节数，按 8 字节元素读就越界）
  const f64 = n => new Float64Array(n), i32 = n => new Int32Array(n);
  const good = () => [f64(16), f64(4), i32(4), f64(1), f64(4), f64(8), i32(1), f64(1), f64(1)];
  throwsWith(() => native.sceneCull(1, ...good().map((a, k) => k === 0 ? new Uint8Array(16) : a)), /sceneCull arg 1 must be a Float64Array/, 'sceneCull mats');
  throwsWith(() => native.sceneCull(1, ...good().map((a, k) => k === 2 ? new Float64Array(4) : a)), /sceneCull arg 3 must be a Int32Array/, 'sceneCull info');
  throwsWith(() => native.sceneCull(1, ...good().map((a, k) => k === 6 ? new Float64Array(1) : a)), /sceneCull arg 7 must be a Int32Array/, 'sceneCull outIdx');
  throwsWith(() => native.sceneCull(1, ...good().map((a, k) => k === 3 ? [1] : a)), /sceneCull arg 4 must be a Float64Array/, 'sceneCull non-typed');
  throwsWith(() => native.buildTLAS(1, new Float64Array(12), new Uint32Array(1), new Uint32Array(1)), /buildTLAS xf must be a Float32Array/, 'buildTLAS xf');
  throwsWith(() => native.buildTLAS(1, new Float32Array(12), new Uint8Array(4), new Uint32Array(1)), /buildTLAS blas must be a Uint32Array/, 'buildTLAS blas');
  throwsWith(() => native.executeStream(new Uint8Array(64), 16), /pass stream must be a Uint32Array/, 'executeStream');

  // N3：BLAS 的顶点/索引范围要落在缓冲里
  const vb = native.createBuffer(36, 'vertex');   // 3 个顶点 x 12 字节
  const ib = native.createBuffer(12, 'index');
  const blas = (o) => native.createBLAS({ vertexBuffer: vb, vertexCount: 3, vertexStride: 12, indexBuffer: ib, indexCount: 3, indexFormat: 'uint32', ...o });
  throwsWith(() => blas({ vertexCount: 1000 }), /BLAS vertex range exceeds/, 'BLAS vertexCount');
  throwsWith(() => blas({ vertexStride: 1 << 30 }), /BLAS vertex range exceeds/, 'BLAS vertexStride');
  throwsWith(() => blas({ vertexOffset: 30 }), /BLAS vertex range exceeds/, 'BLAS vertexOffset');
  throwsWith(() => blas({ indexCount: 4 }), /BLAS index range exceeds/, 'BLAS indexCount');
  throwsWith(() => blas({ indexCount: 7, indexFormat: 'uint16' }), /BLAS index range exceeds/, 'BLAS uint16 index');
  native.release(vb); native.release(ib);
}

async function checkPresent(renderer) {
  const W = 640, H = 360;
  const size = renderer.backend.openWindow('native-security-check', W, H);
  const w = size.width || W, h = size.height || H;
  if (w !== W || h !== H) renderer.setSize(w, h, false);
  const bgra = native.createTexture(w, h, 'bgra8unorm', true);
  native.present(bgra, false);   // 正常路径通过

  // N4：格式或采样数不符就报错
  const rgba16 = native.createTexture(w, h, 'rgba16float', true);
  throwsWith(() => native.present(rgba16, false), /present texture must be BGRA8_UNORM with 1 sample/, 'present format');
  const msaa = native.createTexture(w, h, 'bgra8unorm', true, 1, { sampleCount: 4 });
  throwsWith(() => native.present(msaa, false), /present texture must be BGRA8_UNORM with 1 sample/, 'present samples');

  // N1：改尺寸失败后后台缓冲已放掉，present 要安静跳过（旧版会拿空指针崩进程）
  process.env.THREEDOG_NATIVE_FAIL_RESIZE = '1';
  throwsWith(() => native.resizeSwapChain(w + 16, h), /ResizeBuffers failed/, 'resize injection');
  delete process.env.THREEDOG_NATIVE_FAIL_RESIZE;
  native.present(bgra, false);   // 不崩、不抛
  native.resizeSwapChain(w + 16, h);   // 恢复
  const bigger = native.createTexture(w + 16, h, 'bgra8unorm', true);
  native.present(bigger, false);
  for (const t of [bgra, rgba16, msaa, bigger]) native.release(t);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function pump(ms, until) {
  const t0 = performance.now(); const got = [];
  while (performance.now() - t0 < ms) {
    native.webviewSyncCapture(200);
    got.push(...native.webviewPollMessages().map(s => JSON.parse(s)));
    if (until?.(got)) break;
    await sleep(20);
  }
  return got;
}

async function checkWebView() {
  const HOST = 'threedog-sec.local';
  const dir = mkdtempSync(join(tmpdir(), 'threedog-sec-'));
  const secretPath = join(dir, 'secret.txt').replaceAll('\\', '/');
  writeFileSync(secretPath, 'top-secret');
  writeFileSync(join(dir, 'index.html'), `<!doctype html><body><script>
const post = m => window.chrome.webview.postMessage(m);
(async () => {
  post({ step: 'start' });
  let fileRead = 'allowed';
  try { await fetch('file:///${secretPath}'); } catch { fileRead = 'denied'; }
  post({ step: 'file', fileRead });
  const w = window.open('https://example.org/');
  post({ step: 'open', opened: !!w });
  location.href = 'https://example.org/';   // 被取消时本页还在，下面这条能发出来
  await new Promise(r => setTimeout(r, 1500));
  // 等宿主发来 go 再灌：宿主此时已停止取消息，洪水一条都不会被提前取走
  const go = new Promise(r => window.chrome.webview.addEventListener('message', r, { once: true }));
  post({ step: 'still-here' });
  await go;
  for (let i = 0; i < 6000; i++) post({ flood: i });
  post({ step: 'done' });
})();
</script></body>`);
  try {
    native.createWebView(`https://${HOST}/index.html`, 320, 240, { [HOST]: dir });
    const msgs = await pump(60000, g => g.some(m => m.step === 'still-here'));
    assert.ok(msgs.some(m => m.step === 'still-here'), `page never reported (60s): navDone=${native.webviewIsReady()} msgs=${JSON.stringify(msgs)}`);
    // 洪水阶段不取消息：页面等宿主发 go 才灌，让队列自己灌满。判据只看队列状态、不靠墙钟：
    // 一旦出现第一次丢弃，说明队列已到上限，此刻取出的这一批就是满队列，长度必须正好等于上限。
    // （旧写法让洪水与 pump 的取消息重叠，已取走的洪水也被算进总数，且丢弃可能发生在取走之前，是测试自己的竞态。）
    const dropped0 = native.webviewDroppedMessages();
    const t0 = performance.now();
    while (native.webviewDroppedMessages() === dropped0 && performance.now() - t0 < 60000) {
      // go 每轮重发：页面只认第一条，多余的无害；这样宿主消息被丢也不会让洪水永远不开始
      native.webviewPostMessage(JSON.stringify({ go: true }));
      native.webviewSyncCapture(100); await sleep(20);
    }
    const filled = native.webviewDroppedMessages() > dropped0;
    const queued = native.webviewPollMessages().map(s => JSON.parse(s));
    msgs.push(...queued);
    const steps = Object.fromEntries(msgs.filter(m => m.step).map(m => [m.step, m]));
    assert.equal(steps.file?.fileRead, 'denied', 'page must not read file:// ' + JSON.stringify(steps));
    assert.equal(steps.open?.opened, false, 'window.open must be refused');
    assert.ok(steps['still-here'], 'external navigation must be cancelled (page still alive)');
    assert.ok(filled, 'flood never overflowed the queue within 60s (go lost or page stalled); got ' + queued.length);
    assert.equal(queued.length, 4096, 'incoming queue is capped (full queue holds exactly the cap)');
    assert.ok(native.webviewDroppedMessages() > 0, 'flood beyond the cap is counted as dropped');
    native.destroyWebView();

    // 直接加载 file:// 页面：导航被拒，页面脚本不会跑
    native.createWebView('file:///' + join(dir, 'index.html').replaceAll('\\', '/'), 320, 240, { [HOST]: dir });
    const fileMsgs = await pump(3000, g => g.length > 0);
    assert.equal(fileMsgs.length, 0, 'file:// page must not load: ' + JSON.stringify(fileMsgs.slice(0, 3)));
  } finally {
    native.destroyWebView();
    rmSync(dir, { recursive: true, force: true });
  }
}

const renderer = await new NativeRenderer({ width: 320, height: 240, warp: !windowed, windowed }).init();
try {
  if (windowed) await checkPresent(renderer);
  else { await checkArrays(renderer); await checkWebView(); }
  console.log(`[native-security-check] ${windowed ? 'windowed' : 'headless'} ok`);
} finally {
  await renderer.dispose();
}
