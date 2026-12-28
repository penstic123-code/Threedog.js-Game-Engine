#!/usr/bin/env node
// A minimised game window draws nothing. A child runs a game the way a hand-written native game does (createEngine windowed, quality 'high' with ray
// tracing, engine.start(), await untilDisposed(engine)); the outer process minimises its window (WM_SYSCOMMAND SC_MINIMIZE, what the taskbar and the
// title bar's button send), restores it (SC_RESTORE) and closes it. In each phase it reads the child's draws and loop frames per second (the child
// reports them) and the child's GPU busy share (the Windows counter "\GPU Engine(pid_*)\Running Time", every engine of the process summed).
// Passes when:
//   - shown: the picture is drawn every frame;
//   - minimised: no draw and (almost) no GPU time, engine.page.visible is false and page:hidden went out once (the hide autosave hangs on it), and
//     the loop still ticks (the process answers its window and the dev bridge);
//   - restored: drawing resumes and engine.page.visible is true again.
// A window that is shown but not focused keeps drawing (engine.page pauseOnBlur only freezes the game): not checked here, a test process cannot take
// the focus away from a window reliably.
// Usage: node examples/window-idle-check.mjs
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reportLeaked } from '../tools/nvngx.mjs';

const args = process.argv.slice(2);

if (args[0] === '--child') {
  await import('../src/register.js');
  const THREE = await import('three/webgpu');
  const { createEngine } = await import('../src/engine.js');
  const { untilDisposed } = await import('../src/scripted.js');
  const [, saveDir, title] = args;
  const engine = createEngine({ title, name: 'window-idle', width: 960, height: 540, quality: { preset: 'high', rt: true }, saveDir });
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(20, 20).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x888888 }));
  const box = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial({ color: 0xaa5533 }));
  box.position.y = 1;
  engine.scene.add(ground, box);
  let frames = 0, hidden = 0;
  engine.onFrame(() => { frames++; });
  engine.events.on('page:hidden', () => { hidden++; });
  await engine.start();
  let last = { t: performance.now(), r: engine.renderCount, f: frames };
  // once a second: draws and loop frames per second since the last line, and the page's state
  setInterval(() => {
    const now = { t: performance.now(), r: engine.renderCount, f: frames };
    const s = (now.t - last.t) / 1000;
    console.log(JSON.stringify({ draws: Math.round((now.r - last.r) / s), frames: Math.round((now.f - last.f) / s), visible: engine.page.visible, hidden }));
    last = now;
  }, 1000).unref();
  await untilDisposed(engine);
} else {
  let failed = false;
  const check = (ok, msg) => { if (!ok) { failed = true; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };
  const since = Date.now();
  const saveDir = mkdtempSync(join(tmpdir(), 'threedog-idle-'));
  const child = spawn(process.execPath, [import.meta.filename, '--child', saveDir, `window-idle-${process.pid}`], { stdio: ['ignore', 'pipe', 'inherit'] });
  const rows = [];
  let buf = '', exit = null;
  child.stdout.on('data', d => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) { const l = buf.slice(0, i).trim(); if (l.startsWith('{')) rows.push(JSON.parse(l)); }
  });
  const exited = new Promise(r => child.on('exit', code => { exit = { code }; r(); }));
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const ps = cmd => execFileSync('powershell', ['-NoProfile', '-Command', cmd], { encoding: 'utf8', timeout: 15000 }).trim();
  // WM_SYSCOMMAND `sc` to the child's SDL windows; returns how many got it
  const sys = sc => +ps(`
Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices;
public static class Wid {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  public static int Send(uint pid, int sc) { int n = 0;
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); var c = new StringBuilder(64); GetClassName(h, c, 64);
      if (p == pid && c.ToString() == "SDL_app") { PostMessage(h, 0x112, (IntPtr)sc, IntPtr.Zero); n++; } return true; }, IntPtr.Zero);
    return n; }
}
'@
[Wid]::Send(${child.pid}, ${sc})`);
  // the child's GPU busy share in % over 2 s (Running Time counts 100 ns units; engines summed, so a busy process can pass 100)
  const gpu = () => {
    const value = ps(`
      $ErrorActionPreference = 'Stop'
      function Read-GpuTime {
        $samples = (Get-Counter "\\GPU Engine(pid_${child.pid}_*)\\Running Time").CounterSamples
        if (!$samples -or ($samples | Where-Object { $_.Status -notin 0,1 -or $null -eq $_.CookedValue })) { throw 'Missing GPU samples' }
        ($samples | Measure-Object CookedValue -Sum).Sum
      }
      $a = Read-GpuTime
      Start-Sleep -Milliseconds 2000
      [math]::Round(((Read-GpuTime) - $a) / 2e7 * 100, 1).ToString([cultureinfo]::InvariantCulture)
    `);
    if (!value || !Number.isFinite(+value) || +value < 0) throw new Error('Invalid GPU running time: ' + value);
    return +value;
  };
  // one phase: the GPU share and the child's lines over ~4 s (the first line after the change is skipped, it straddles it)
  const phase = async name => {
    const from = rows.length;
    const deadline = performance.now() + 30000;
    const g = gpu();
    while (rows.length < from + 4 && !exit && performance.now() < deadline) await wait(200);
    if (rows.length < from + 4) throw new Error(name + ': incomplete frame samples');
    const part = rows.slice(from + 1);
    const avg = k => Math.round(part.reduce((s, r) => s + r[k], 0) / Math.max(1, part.length));
    const r = { draws: avg('draws'), frames: avg('frames'), gpu: g, visible: part.at(-1)?.visible, hidden: part.at(-1)?.hidden };
    console.log(`${name}: draws/s ${r.draws}  loop frames/s ${r.frames}  GPU ${r.gpu} %  page.visible ${r.visible}  page:hidden x${r.hidden}`);
    return r;
  };

  try {
    const t0 = performance.now();
    while (rows.length < 3 && !exit && performance.now() - t0 < 120000) await wait(200);
    if (rows.length < 3) check(false, `the game came up (${exit ? `exited with ${exit.code}` : 'no frames after 120 s'})`);
    else {
      const shown = await phase('shown');
      check(shown.draws >= 20, `shown: the picture is drawn (${shown.draws}/s)`);
      check(sys(0xF020) > 0, 'found the game window to minimise');
      await wait(1000);
      const min = await phase('minimised');
      check(min.draws === 0, `minimised: nothing is drawn (${min.draws}/s)`);
      check(min.gpu < Math.max(2, shown.gpu * 0.05), `minimised: the GPU is idle (${min.gpu} % vs ${shown.gpu} % shown)`);
      check(min.frames >= 10, `minimised: the loop still ticks (${min.frames} frames/s)`);
      check(min.visible === false && min.hidden === 1, `minimised: engine.page.visible is false and page:hidden went out once (visible ${min.visible}, x${min.hidden})`);
      sys(0xF120);
      await wait(1000);
      const back = await phase('restored');
      check(back.draws >= 20 && back.visible === true, `restored: drawing resumes (${back.draws}/s, visible ${back.visible})`);
    }
  } catch (error) {
    check(false, error.message);
  } finally {
    if (!exit) {
      try { sys(0xF060); } catch (error) { check(false, error.message); child.kill(); }
    }
  }
  await Promise.race([exited, wait(15000)]);
  if (!exit) { check(false, 'the child exits after its window closed'); child.kill(); await exited; }
  else check(exit.code === 0, `the child exits with code 0 (${exit.code})`);
  rmSync(saveDir, { recursive: true, force: true });
  const left = await reportLeaked(since, 'window-idle: nvngx_update after the game process exited');
  process.exit(failed || left ? 1 : 0);
}
