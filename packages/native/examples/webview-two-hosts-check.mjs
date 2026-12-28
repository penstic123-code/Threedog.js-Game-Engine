#!/usr/bin/env node
// 两个 native 进程同时开 WebView：先起的那个退出后，后起的那个的页面要照常活着。
// 用户数据目录共用时两者接在同一个浏览器进程上，而它落在先起进程的 kill-on-close Job 里，先起的一退页面就没了
// （native-security-check 偶发 navDone=false、一条消息都没有的根因）；现在每个进程各用一个目录（webview.cpp perProcessUserDataFolder）。
import '../src/register.js';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const sleep = ms => new Promise(r => setTimeout(r, ms));

if (process.argv[2] === '--host') {
  // 宿主：起页面（每 100 ms 发一条），报 "up"；收到 stdin 的 "stop" 前一直取消息，之后再取 3 s，报这 3 s 收到几条
  const { native } = await import('../src/addon.js');
  const dir = process.argv[3], HOST = 'threedog-two.local';
  native.createWebView(`https://${HOST}/index.html`, 64, 64, { [HOST]: dir });
  let stopAt = Infinity, up = false, late = 0;
  process.stdin.on('data', d => { if (/stop/.test(String(d))) stopAt = performance.now(); });
  const t0 = performance.now();
  try {
    while (performance.now() - Math.min(stopAt, t0 + 60000) < 3000) {
      native.webviewSyncCapture(50);
      const n = native.webviewPollMessages().length;
      if (n && !up) { up = true; console.log('up'); }
      if (performance.now() > stopAt + 1000) late += n;   // 先起的退出 1 s 之后还收到的
      await sleep(20);
    }
    assert.ok(Number.isFinite(stopAt), 'timed out waiting for stop');
    console.log(`late ${late}`);
  } catch (e) { console.log(`error ${e.message}`); process.exit(1); }
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), 'threedog-two-'));
writeFileSync(join(dir, 'index.html'), '<!doctype html><body><script>setInterval(() => window.chrome.webview.postMessage(1), 100)</script></body>');
const env = { ...process.env };
delete env.THREEDOG_WEBVIEW_DATA_DIR;   // 走默认目录：要测的就是默认的目录分法
function host() {
  const p = spawn(process.execPath, [fileURLToPath(import.meta.url), '--host', dir], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = [];
  createInterface({ input: p.stdout }).on('line', line => lines.push(line));
  const until = async (re, ms) => { const t0 = Date.now(); while (p.exitCode === null && p.signalCode === null && !lines.some(l => re.test(l)) && Date.now() - t0 < ms) await sleep(50); return lines.find(l => re.test(l)); };
  return { p, lines, until, exited: new Promise(r => p.once('close', r)) };
}
// 后起的要等先起的页面起来再开：这样浏览器进程一定是先起的那个启动的（同时开的话谁先启动说不准）
const a = host();
let b = null;
try {
  assert.ok(await a.until(/^up/, 60000), 'first host page came up: ' + a.lines);
  b = host();
  assert.ok(await b.until(/^up/, 60000), 'second host page came up: ' + b.lines);
  for (const h of [a, b]) assert.ok(h.p.exitCode === null && h.p.signalCode === null, 'both hosts must still be alive');
  for (const h of [a, b]) {
    h.p.stdin.end('stop\n');
    const res = await h.until(/^(late|error)/, 20000);
    assert.match(res ?? '', /^late [1-9]/, 'live page after stop: ' + h.lines);
    const code = await Promise.race([h.exited, new Promise(r => setTimeout(() => r('timeout'), 10000).unref())]);
    assert.equal(code, 0, 'normal host shutdown: ' + h.lines);
    if (h === a) assert.ok(b.p.exitCode === null && b.p.signalCode === null, 'second host must outlive the first');
  }
  console.log('[webview-two-hosts-check] ok');
} finally {
  const hosts = [a, b].filter(Boolean);
  for (const h of hosts) if (h.p.exitCode === null) h.p.kill();
  await Promise.all(hosts.map(h => h.exited));
  await sleep(500);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
