#!/usr/bin/env node
// Two things the machine may not give the game, and what the engine does about them (faults.js is the one exit):
//   video memory  the streaming budget is read from DXGI (what the OS leaves us), follows it as it changes, and falls back to a share of the dedicated memory,
//                 logged once, when DXGI does not answer
//   sound device  no device: the game runs on a silent output (time and onended go on), told once (toast + errors.log)
// WARP, no real GPU needed. The no-device path is the real one: a window start whose AudioContext factory throws like a machine without a card (opts.audioContext).
import '../src/register.js';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { createEngine } = await import('../src/engine.js');
const { native } = await import('../src/addon.js');

let failed = false;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed = true; };
const lines = file => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
const quiet = [console.error, console.warn], hush = () => { console.error = console.warn = () => {}; }, loud = () => { [console.error, console.warn] = quiet; };

async function make(o = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'vram-audio-'));
  const engine = createEngine({ tools: true, title: 'vram-audio', name: 'vram-audio', width: 64, height: 64, headless: true, warp: true, quality: 'low', saveDir: dir, ...o });
  await engine.start();
  const shown = [], getUi = engine.ui.get.bind(engine.ui);
  engine.ui.get = name => (name === 'toast' ? { show: t => shown.push(t) } : getUi(name));
  return { engine, file: join(dir, 'errors.log'), shown };
}
const steps = async (engine, n) => { for (let k = 0; k < n; k++) await engine.dev.step(1 / 60); };

// ---- video memory: read from DXGI ----
{
  const t = await make();
  try {
    const v = t.engine.describe().vram, q = native.queryVideoMemory();
    check(v?.source === 'dxgi' && v.budgetMB === q.budgetMB && v.budgetMB > 0, `the budget comes from DXGI (${JSON.stringify(v)})`);
    check(v.streamBudgetMB >= 256 && lines(t.file).every(l => l.level !== 'vram'), 'a readable budget is not a fault');
  } finally { await t.engine.dispose(); }
}

// ---- video memory: it follows what the OS leaves (re-read every 120 frames) ----
{
  const t = await make(), real = native.queryVideoMemory;
  try {
    native.queryVideoMemory = () => ({ budgetMB: 20000, usageMB: 4000 });
    await steps(t.engine, 125);
    const roomy = t.engine.describe().vram.streamBudgetMB;
    check(roomy === 8000, `16000 MB free -> half of it for streaming (${roomy})`);
    native.queryVideoMemory = () => ({ budgetMB: 3000, usageMB: 2900 });
    await steps(t.engine, 125);
    const tight = t.engine.describe().vram.streamBudgetMB;
    check(tight === 256, `almost nothing free -> the floor, 256 MB (${tight})`);
  } finally { native.queryVideoMemory = real; await t.engine.dispose(); }
}

// ---- video memory: DXGI does not answer ----
{
  const real = native.queryVideoMemory;
  native.queryVideoMemory = () => { throw Object.assign(new Error('NativeBackend: native-vram-unreadable: injected'), { code: 'native-vram-unreadable' }); };
  hush(); const t = await make(); loud();
  try {
    hush(); await steps(t.engine, 125); loud();   // re-reads fail again: still one entry
    const v = t.engine.describe().vram, e = lines(t.file).filter(l => l.level === 'vram');
    check(v.source === 'default' && v.streamBudgetMB >= 256, `a default budget is used (${v.source}, ${v.streamBudgetMB} MB)`);
    check(e.length === 1 && e[0].code === 'native-vram-unreadable', `logged once with its code (${e.length} entries, ${e[0]?.code})`);
    check(t.shown.length === 0, 'the player is not bothered');
  } finally { native.queryVideoMemory = real; loud(); await t.engine.dispose(); }
}

// ---- sound device: none (the injected factory replaces the device choice, so no window is needed) ----
{
  const noCard = () => { throw Object.assign(new Error('DeviceNotAvailable: no output device'), { name: 'DeviceNotAvailable' }); };
  hush(); const t = await make({ headless: true, audioContext: noCard }); loud();
  try {
    let ctx = null, err = null;
    hush();
    try { await t.engine.audio.load(join(import.meta.dirname, 'fixtures/audio/sine-1s.ogg')); ctx = t.engine.audio.ctx; await t.engine.audio.play(join(import.meta.dirname, 'fixtures/audio/sine-1s.ogg')); } catch (e) { err = e; }
    loud();
    check(!err, `load() and play() do not throw without a sound device (${err?.message ?? 'ok'})`);
    check(ctx?.sinkId?.type === 'none', `the game runs on a silent output (${JSON.stringify(ctx?.sinkId)})`);
    const e = lines(t.file).filter(l => l.level === 'audio');
    check(e.length === 1 && e[0].code === 'native-audio-unavailable' && e[0].fix?.length > 20, `the log has one audio entry with code and fix (${e.length}, ${e[0]?.code})`);
    check(t.shown.length === 1 && /sound|声音/.test(t.shown[0].text), `the player is told once (${t.shown.map(s => s.text)})`);
    check(!t.engine.faults.describe().stopped, 'the game was not stopped');
    await steps(t.engine, 3);
  } finally { loud(); await t.engine.dispose(); }
}

process.exit(failed ? 1 : 0);
