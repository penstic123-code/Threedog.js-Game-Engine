#!/usr/bin/env node
// 宿主进程结束（正常退出、被强杀）后，它起的 WebView2 进程（msedgewebview2.exe：浏览器、GPU、渲染、工具进程）要一起结束。
// 子进程用独立的用户数据目录，按命令行里的目录认自己的 WebView2 进程，不会把机器上别的应用的算进来。
import '../src/register.js';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const sleep = ms => new Promise(r => setTimeout(r, ms));

if (process.argv[2] === '--child') {
  // 子进程：起 WebView、等页面报到、告诉父进程，然后按要求的方式结束（不调 destroyWebView）
  const { native } = await import('../src/addon.js');
  const dir = process.argv[4];
  const HOST = 'threedog-exit.local';
  native.createWebView(`https://${HOST}/index.html`, 64, 64, { [HOST]: dir });
  const t0 = performance.now();
  let up = false;
  while (!up && performance.now() - t0 < 60000) {
    native.webviewSyncCapture(200);
    up = native.webviewPollMessages().length > 0;
    await sleep(10);
  }
  console.log(up ? 'up' : 'never-up');
  // 等父进程数完自己的 WebView2 进程（往 stdin 写一行）再动手：否则 'exit' 在父进程还在查询（一两秒）时就退出了，数到 0
  await new Promise(r => process.stdin.once('data', r));
  if (process.argv[3] === 'exit') process.exit(0);
  await sleep(600000);   // 'kill'：等父进程强杀
}

/** 命令行里带这个用户数据目录的 msedgewebview2.exe 个数；total 是机器上所有 msedgewebview2.exe */
function count(udf) {
  const ps = `$a = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'"); ` +
    `$m = @($a | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${udf.replaceAll("'", "''")}') }); "$($m.Count) $($a.Count)"`;
  const [mine, total] = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim().split(/\s+/).map(Number);
  return { mine, total };
}

async function trial(how) {
  const dir = mkdtempSync(join(tmpdir(), 'threedog-wvexit-'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><body><script>window.chrome.webview.postMessage({ up: true })</script></body>');
  const udf = join(dir, 'udf');
  const before = count(udf);
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--child', how, dir],
    { env: { ...process.env, THREEDOG_WEBVIEW_DATA_DIR: udf }, stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = new Promise(r => child.once('exit', r));
  try {
    const line = await new Promise((res, rej) => {
      child.stdout.on('data', d => { if (/up/.test(String(d))) res(String(d).trim()); });
      child.once('exit', c => rej(new Error(`child exited (${c}) before the page came up`)));
    });
    assert.equal(line, 'up', 'the WebView page came up in the child');
    const running = count(udf);
    assert.ok(running.mine > 0, 'the child has WebView2 processes while it runs');
    // kill：Windows 上是 TerminateProcess，等同崩溃，不跑任何清理；exit：让子进程正常 process.exit
    if (how === 'kill') child.kill(); else child.stdin.write('go\n');
    await exited;
    // 正常退出时浏览器进程要等页面收尾；给 15 s
    let after = count(udf);
    for (let t = 0; after.mine > 0 && t < 30; t++) { await sleep(500); after = count(udf); }
    console.log(`[webview-exit-check] ${how}: before ${before.total} total, running ${running.mine} own / ${running.total} total, after ${after.mine} own / ${after.total} total`);
    assert.equal(after.mine, 0, `${how}: WebView2 processes of the exited host are gone`);
  } finally {
    if (child.exitCode === null) child.kill();
    await sleep(500);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
}

await trial('exit');
await trial('kill');
console.log('[webview-exit-check] ok');
