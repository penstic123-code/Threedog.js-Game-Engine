#!/usr/bin/env node
// Video memory comes back when an engine goes. A child process runs N rounds of what a game does (createEngine windowed with quality 'high' and ray tracing,
// engine.start(), draw for a while, engine.dispose()) and after each dispose reads its own dedicated GPU memory from the Windows counter
// "\GPU Process Memory(pid_*)\Dedicated Usage" (the counter is per process and counts every allocation of the process, also after the D3D12 device is gone;
// DXGI's own QueryVideoMemoryInfo needs a live adapter, so it is read only while an engine is up).
// Passes when:
//   - after every dispose the process holds no more than it did before the first engine (plus a small slack for driver caches);
//   - while an engine is up, its usage stays level round by round (no growth from round 2 on: round 1 compiles shaders once);
//   - a second process, started after the first exited, starts at the same usage as the first one's first round (nothing outlives a process).
// Usage: node examples/engine-recreate-vram-check.mjs [--rounds n]   (default 4)
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reportLeaked } from '../tools/nvngx.mjs';

const args = process.argv.slice(2);
const SLACK_MB = 64;   // driver-side caches (pipeline state, the WebView's own surface) a process may keep after its device is gone

// this process's dedicated GPU memory in MB, summed over its adapters (the counter names an instance per process and adapter)
function dedicatedMB(pid) {
  // Query all active adapters first. A missing PID is a valid zero only if the counter itself worked.
  const result = execFileSync('powershell', ['-NoProfile', '-Command',
    `$s = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory -ErrorAction Stop
     if (!$s) { throw "GPU process memory counters unavailable" }
     $own = $s | Where-Object { $_.Name -like 'pid_${pid}_*' }
     if ($own | Where-Object { $null -eq $_.DedicatedUsage }) { throw "Invalid GPU memory sample" }
     [math]::Round((($own | Measure-Object DedicatedUsage -Sum).Sum) / 1MB)`],
  { encoding: 'utf8', timeout: 30000, windowsHide: true }).trim();
  if (!/^\d+$/.test(result)) throw Error('Missing or invalid GPU process memory reading');
  return Number(result);
}

if (args[0] === '--child') {
  await import('../src/register.js');
  const THREE = await import('three/webgpu');
  const { createEngine } = await import('../src/engine.js');
  const { native } = await import('../src/addon.js');
  const [, saveDir, rounds] = args;
  const row = { before: dedicatedMB(process.pid), up: [], after: [], dxgi: [] };
  for (let k = 0; k < +rounds; k++) {
    const engine = createEngine({ title: `engine-recreate-vram-${process.pid}`, name: 'engine-recreate-vram', width: 960, height: 540, quality: { preset: 'high', rt: true }, saveDir });
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(20, 20).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x888888 }));
    const box = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial({ color: 0xaa5533 }));
    box.position.y = 1;
    engine.scene.add(ground, box);
    let frames = 0;
    const drawn = new Promise(r => engine.onFrame(() => { if (++frames === 120) r(); }));
    await engine.start();
    await drawn;
    row.up.push(dedicatedMB(process.pid));
    row.dxgi.push(native.queryVideoMemory().usageMB);
    await engine.dispose();
    await new Promise(r => setTimeout(r, 500));   // the driver frees a released heap a moment after the device goes
    row.after.push(dedicatedMB(process.pid));
  }
  console.log(JSON.stringify(row));
} else {
  const ri = args.indexOf('--rounds'), N = ri >= 0 ? +args[ri + 1] : 4;
  if (!Number.isSafeInteger(N) || N < 1) throw Error('expected a positive integer --rounds');
  let failed = false;
  const check = (ok, msg) => { if (!ok) { failed = true; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };
  const since = Date.now();
  /** Collect all live and post-disposal samples before comparing processes. */
  async function child(rounds) {
    const saveDir = mkdtempSync(join(tmpdir(), 'threedog-revram-'));
    const p = spawn(process.execPath, [import.meta.filename, '--child', saveDir, String(rounds)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    p.stdout.on('data', d => { out += d; });
    const timer = setTimeout(() => p.kill(), (rounds + 1) * 180000);
    let code;
    try {
      code = await new Promise((resolve, reject) => { p.once('error', reject); p.once('close', resolve); });
    } finally {
      clearTimeout(timer);
      rmSync(saveDir, { recursive: true, force: true, maxRetries: 5 });
    }
    const line = out.split('\n').find(l => l.startsWith('{'));
    if (code !== 0 || !line) { check(false, `child exited with ${code}, no measurements`); return null; }
    const row = JSON.parse(line);
    check([row.up, row.dxgi].every(series => series.length === rounds && series.every(m => Number.isFinite(m) && m > 0)),
      'live process counters and DXGI both report dedicated memory');
    check(row.after.length === rounds && row.after.every(m => m <= row.before + SLACK_MB),
      `every dispose gives the memory back (after ${row.after.join(' / ')} MB, before the first engine ${row.before} MB, slack ${SLACK_MB} MB)`);
    return row;
  }
  const a = await child(N);
  if (a) {
    console.log(`process 1: before ${a.before} MB; engine up ${a.up.join(' / ')} MB (DXGI ${a.dxgi.join(' / ')} MB); after dispose ${a.after.join(' / ')} MB`);
    const base = a.up[Math.min(1, N - 1)];
    check(a.up.slice(1).every(m => m <= base + SLACK_MB), `an engine's usage does not grow round by round (${a.up.join(' / ')} MB)`);
    const b = await child(1);
    if (b) {
      console.log(`process 2: before ${b.before} MB; engine up ${b.up[0]} MB (DXGI ${b.dxgi[0]} MB); after dispose ${b.after[0]} MB`);
      check(Math.abs(b.up[0] - a.up[0]) <= SLACK_MB, `a new process starts as the first one did (${b.up[0]} MB vs ${a.up[0]} MB)`);
    }
  }
  const left = await reportLeaked(since, 'engine-recreate-vram: nvngx_update after the game processes exited');
  process.exit(failed || left ? 1 : 0);
}
