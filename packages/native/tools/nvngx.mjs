#!/usr/bin/env node
// nvngx_update.exe 泄漏守卫（9d4974c2d 的 Job Object 修复保证 native 进程退出时驱动拉起的 nvngx_update 一并被杀；这里是防回退的自动检查）。
// 别的 agent / 别的游戏同时在跑 native 时机器上也有 nvngx_update，所以不数整机，只数「归本次测试」的：
//   leaked(since)  创建时间不早于 since 且父进程已不在的 nvngx_update（native 进程死了它还活着 = Job Object 没起作用）。别人还活着的进程的子进程父进程在，不数。
//   childrenOf(pid) 某个活进程名下的 nvngx_update（soak 用：同一个 native 进程里不能越积越多）。
// npm test 用 run 在同一进程内保存起点，失败也查泄漏。手工分步：  node tools/nvngx.mjs begin   记下起点（out/nvngx-test-start.json）
//                          node tools/nvngx.mjs end     数这之后留下的孤儿，不是 0 就退出 1，打印 PID 和父 PID
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** 机器上的进程表一次读出：[{ pid, ppid, name, created(ms) }]（PowerShell Get-CimInstance；Windows 只有这一个可靠的读法） */
export function processTable() {
  const ps = `Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object { "$($_.ProcessId)|$($_.ParentProcessId)|$($_.Name)|$(([DateTimeOffset]$_.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds())" }`;
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', maxBuffer: 64 << 20, windowsHide: true });
  if (!out.trim()) throw new Error('empty process table');
  return out.trim().split(/\r?\n/).map(line => {
    const [pid, ppid, name, created] = line.split('|');
    if (!name || ![pid, ppid, created].every(v => v && Number.isFinite(+v))) throw new Error('invalid process table row');
    return { pid: +pid, ppid: +ppid, name, created: +created };
  });
}
const isNgx = p => /^nvngx/i.test(p.name);

/** since（ms）之后创建、父进程已不在的 nvngx_update 进程 @param {number} since */
export function leaked(since, table = processTable()) {
  if (!Number.isFinite(since)) throw new Error('invalid leak check start time');
  const alive = new Set(table.map(p => p.pid));
  return table.filter(p => isNgx(p) && p.created >= since - 1000 && !alive.has(p.ppid));
}
/** pid 名下现存的 nvngx_update 进程数 */
export function childrenOf(pid, table = processTable()) { return table.filter(p => isNgx(p) && p.ppid === pid).length; }

/** 把孤儿打印成「PID（父 PID）」并返回数量；等一会儿再数，进程被杀到消失要一点时间 */
export async function reportLeaked(since, label = 'nvngx_update') {
  let list = leaked(since);
  for (let t = 0; list.length && t < 10; t++) { await new Promise(r => setTimeout(r, 500)); list = leaked(since); }
  if (list.length) console.error(`FAIL ${label}: ${list.length} left behind after the native processes exited: ` + list.map(p => `pid ${p.pid} (parent ${p.ppid}, gone)`).join(', '));
  else console.log(`ok   ${label}: none left behind`);
  return list.length;
}

const STAMP = resolve(import.meta.dirname, '../out/nvngx-test-start.json');
if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const cmd = process.argv[2];
  if (cmd === 'run') {
    const since = Date.now();
    try {
      const result = spawnSync(process.execPath, [process.env.npm_execpath, 'run', 'test:chain'], { stdio: 'inherit' });
      if (result.error) throw result.error;
      process.exitCode = result.status ?? 1;
    } finally {
      if (await reportLeaked(since, 'nvngx_update after the test chain')) process.exitCode ||= 1;
    }
  } else if (cmd === 'begin') { mkdirSync(resolve(STAMP, '..'), { recursive: true }); writeFileSync(STAMP, JSON.stringify({ since: Date.now() })); }
  else if (cmd === 'end') process.exit(await reportLeaked(JSON.parse(readFileSync(STAMP, 'utf8')).since, 'nvngx_update after the test chain') ? 1 : 0);
  else { console.error('usage: node tools/nvngx.mjs run (via npm) | begin | end'); process.exit(2); }
}
