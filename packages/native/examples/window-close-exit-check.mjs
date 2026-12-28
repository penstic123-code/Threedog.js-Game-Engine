#!/usr/bin/env node
// Closing the game window ends the process. A child runs a game the way a hand-written native game does (createEngine windowed, engine.start(),
// await untilDisposed(engine), no process.exit), the outer process closes its window the way a player does, and the child must exit by itself
// within a few seconds with code 0:
//   - close: WM_CLOSE to the window (its close button, Alt+F4);
//   - maximised: the window is maximised (WM_SYSCOMMAND SC_MAXIMIZE) and drawn at its new size for a while, then closed: the frame follows the
//     swapchain (no frame error), and the process exits;
//   - taskbar: WM_SYSCOMMAND SC_CLOSE (the taskbar's "Close window"), and a step of engine.dispose() throws on the way: the rest of the
//     teardown still runs (device, window, audio, the run's wait), the throw lands in errors.log as module-dispose and the process still exits.
// A dispose that stopped at its first throwing step left a closed game's node process alive for good (a long session overflowed the stack in
// three's dispose of the output quad, src/scene/records.js).
// Usage: node examples/window-close-exit-check.mjs [--keep dir]   (--keep: each round's errors.log is copied there before its save folder goes)
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, rmSync, mkdirSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reportLeaked } from '../tools/nvngx.mjs';

const args = process.argv.slice(2);

if (args[0] === '--child') {
  // the game: what a player's process runs; it never calls process.exit, so it exits only when nothing is left alive
  await import('../src/register.js');
  const THREE = await import('three/webgpu');
  const { createEngine } = await import('../src/engine.js');
  const { untilDisposed } = await import('../src/scripted.js');
  const [, saveDir, title, mode] = args;
  const engine = createEngine({ title, name: 'window-close-exit', width: 320, height: 180, quality: 'low', saveDir });
  engine.scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ color: 0x8090a0 })));
  let frames = 0;
  engine.onFrame(() => { if (++frames === 30) console.log('ready'); });
  await engine.start();
  if (mode === 'throw') {
    const quality = engine.quality, dispose = quality.dispose.bind(quality);
    quality.dispose = () => { dispose(); throw new Error('window-close-exit-check: a dispose step throws'); };
  }
  await untilDisposed(engine);
} else {
  let failed = false;
  const check = (ok, msg) => { if (!ok) { failed = true; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };
  const since = Date.now();

  // the visible top-level SDL windows of a process, as "hwnd" lines; post: a message to send to each of them
  const windows = (pid, post = '') => execFileSync('powershell', ['-NoProfile', '-Command', `
Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
public static class Wcx {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  public static List<IntPtr> Of(uint pid) {
    var r = new List<IntPtr>();
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); var c = new StringBuilder(64); GetClassName(h, c, 64);
      if (p == pid && IsWindowVisible(h) && c.ToString() == "SDL_app") r.Add(h); return true; }, IntPtr.Zero);
    return r;
  }
}
'@
foreach ($h in [Wcx]::Of(${pid})) { $h.ToInt64(); ${post} }`], { encoding: 'utf8' }).trim();

  /** start the child, wait for its frames, close its window by `how`, measure how long the process takes to exit */
  async function round(name, how, mode) {
    const saveDir = mkdtempSync(join(tmpdir(), 'threedog-close-'));
    const title = `window-close-exit-${process.pid}-${name}`;
    const child = spawn(process.execPath, [import.meta.filename, '--child', saveDir, title, mode], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '', exit = null, closedAt = 0;
    child.stdout.on('data', d => { out += d; });
    const exited = new Promise(r => child.once('close', (code, signal) => { exit = { code, signal, at: performance.now() }; r(); }));
    try {
      const t0 = performance.now();
      const drawn = () => /^ready\r?$/m.test(out);
      while (!exit && !drawn() && performance.now() - t0 < 120000) await new Promise(r => setTimeout(r, 100));
      if (!drawn()) { check(false, `${name}: the game came up (${exit ? `exited with ${exit.code}` : 'no frames after 120 s'})`); return; }
      if (how === 'maximize') {
        windows(child.pid, '[void][Wcx]::PostMessage($h, 0x112, [IntPtr]0xF030, [IntPtr]::Zero)');
        await new Promise(r => setTimeout(r, 3000));   // well over 60 frames at the new size: a frame that does not follow the swapchain is fatal by then
        check(!exit, `${name}: the game keeps running at the maximised size`);
      }
      const msg = how === 'taskbar' ? '[void][Wcx]::PostMessage($h, 0x112, [IntPtr]0xF060, [IntPtr]::Zero)' : '[void][Wcx]::PostMessage($h, 0x10, [IntPtr]::Zero, [IntPtr]::Zero)';
      const hit = windows(child.pid, msg);
      closedAt = performance.now();
      check(hit.length > 0, `${name}: found the game window (${hit || 'none'})`);
      await Promise.race([exited, new Promise(r => setTimeout(r, 15000).unref())]);
      if (!exit) {
        check(false, `${name}: the process exits after its window closed (still alive 15 s later, windows left: ${windows(child.pid) || 'none'})`);
        child.kill();
        await exited;
      } else {
        const s = ((exit.at - closedAt) / 1000).toFixed(1);
        check(exit.code === 0, `${name}: the process exits by itself after its window closed, code ${exit.code} in ${s} s`);
      }
      const log = join(saveDir, 'errors.log');
      const lines = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
      if (mode !== 'throw') check(lines.length === 0, `${name}: nothing in errors.log (${lines.map(l => l.code + ': ' + l.message).join(' | ') || 'empty'})`);
      else {
        check(lines.some(l => /module-dispose/.test(`${l.code} ${l.where}`) && /a dispose step throws/.test(l.message)), `${name}: the throwing dispose step is in errors.log (${lines.map(l => l.code + ': ' + l.message).join(' | ') || 'empty'})`);
      }
      const keep = args.includes('--keep') ? args[args.indexOf('--keep') + 1] : null;
      if (keep && existsSync(log)) { mkdirSync(keep, { recursive: true }); copyFileSync(log, join(keep, `errors-${name.replace(/[^a-z0-9]+/gi, '-')}.log`)); }
    } finally {
      if (!exit) child.kill();
      await exited;
      rmSync(saveDir, { recursive: true, force: true, maxRetries: 5 });
    }
  }

  await round('close button', 'close', 'plain');
  await round('maximised, then closed', 'maximize', 'plain');
  await round('taskbar close, a dispose step throws', 'taskbar', 'throw');
  const left = await reportLeaked(since, 'window-close-exit: nvngx_update after the game processes exited');
  process.exit(failed || left ? 1 : 0);
}
