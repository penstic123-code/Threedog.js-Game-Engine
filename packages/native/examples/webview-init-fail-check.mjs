#!/usr/bin/env node
// WebView2 起不来时要带码报错（native-webview-init-failed + HRESULT），不能沉默到调用方超时。
// 用一个建不出来的用户数据目录（父路径是个普通文件）触发环境创建失败；之后 destroyWebView 清掉错误，正常目录能照常起来。
import '../src/register.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// WebView2 can keep its profile locked until the host process exits.
if (process.argv[2] !== '--host') {
  const root = mkdtempSync(join(tmpdir(), 'threedog-wvfail-'));
  try {
    const child = spawnSync(process.execPath, [import.meta.filename, '--host', root], {
      stdio: 'inherit', windowsHide: true, timeout: 125000,
      env: { ...process.env, LOCALAPPDATA: join(root, 'local') },
    });
    if (child.error) throw child.error;
    assert.equal(child.status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 8 });
  }
  process.exit(0);
}
const { native } = await import('../src/addon.js');

const dir = process.argv[3];
writeFileSync(join(dir, 'blocker'), 'a file, so nothing can be created under it');
writeFileSync(join(dir, 'index.html'), '<!doctype html><meta charset="utf-8"><body><script>window.chrome.webview.postMessage({ up: "中文 🔎" })</script></body>');
const HOST = 'threedog-wvfail.local';

/** 等页面起来或报错：失败可能在 createWebView 里同步抛，也可能在回调里记下、由 syncCapture 抛 */
function waitUp(ms) {
  const t0 = performance.now();
  while (performance.now() - t0 < ms) {
    if (native.webviewSyncCapture(200)) return true;
  }
  return false;
}

try {
  process.env.THREEDOG_WEBVIEW_DATA_DIR = join(dir, 'blocker', 'udf');
  let err = null;
  try {
    native.createWebView(`https://${HOST}/index.html`, 64, 64, { [HOST]: dir });
    waitUp(30000);
  } catch (e) { err = e; }
  assert.ok(err, 'an unusable user data folder must make the WebView report a failure, not hang');
  assert.equal(err.code, 'native-webview-init-failed', `wrong code: ${err.code} ${err.message}`);
  assert.match(err.message, /hr=0x[0-9A-F]{8}/, 'message carries the HRESULT');
  console.log(`[webview-init-fail-check] reported: ${err.message.split('\n')[0]}`);
  native.destroyWebView();

  // 错误不粘在下一次：destroy 之后用正常目录能起来
  delete process.env.THREEDOG_WEBVIEW_DATA_DIR;
  const base = join(process.env.LOCALAPPDATA, 'threedog-native', 'webview2');
  const folders = ['2026-12-26-backup', '11110000-abcd'];
  for (const name of folders) mkdirSync(join(base, name), { recursive: true });
  assert.throws(() => {
    native.createWebView(`https://${HOST}/missing.html`, 64, 64, { [HOST]: dir });
    waitUp(30000);
  }, e => e.code === 'native-webview-init-failed' && /Navigate/.test(e.message));
  native.destroyWebView();
  native.createWebView(`https://${HOST}/index.html`, 64, 64, { [HOST]: dir });
  assert.ok(waitUp(60000), 'after destroyWebView a WebView with a usable folder starts again');
  assert.ok(native.webviewPollMessages().map(v => JSON.parse(v)).some(m => m.up === '中文 🔎'));
  for (const name of folders) assert.ok(existsSync(join(base, name)), 'an unowned directory survives');
  console.log('[webview-init-fail-check] ok');
} finally {
  native.destroyWebView();
}
