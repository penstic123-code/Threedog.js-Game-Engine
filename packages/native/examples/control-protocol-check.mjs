#!/usr/bin/env node
// End-to-end check for the unified ThreeDog Native control protocol (runs cube-game headless under WARP).
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { NativeClient, listSessions, waitForSession } from '../src/control/client.js';

const nativeDir = resolve(import.meta.dirname, '..');
const repoRoot = resolve(nativeDir, '../..');
const cliBin = resolve(repoRoot, 'packages/tools/bin/threedog.mjs');
const ctlBin = resolve(nativeDir, 'bin/ctl.mjs');
const gameEntry = resolve(nativeDir, 'examples/cube-game/main.js');
const outBase = resolve(nativeDir, 'out');
mkdirSync(outBase, { recursive: true });
const workDir = mkdtempSync(join(outBase, 'ctl-check-'));
const saveDir = join(workDir, 'saves');

let child = null;
let out = '', err = '';

async function startGame(extraEnv = {}) {
  out = ''; err = '';
  child = spawn(process.execPath, [gameEntry, '--headless', '--warp', '--play'], {
    cwd: workDir,
    env: { ...process.env, THREEDOG_DEV: '1', THREEDOG_DEV_ROOT: workDir, THREEDOG_SAVE_DIR: saveDir, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', c => { out += c; });
  child.stderr.on('data', c => { err += c; });
  return child;
}

async function stopGame() {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise(r => {
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} r(); }, 4000);
    child.once('exit', () => { clearTimeout(t); r(); });
  });
}

try {
  // 1. THREEDOG_PACKED=1 must refuse to start devBridge.
  {
    const packedDir = join(workDir, 'packed');
    const r = spawnSync(process.execPath, [gameEntry, '--dev', '--headless', '--warp', '--play', '--frames', '2', '--save-dir', saveDir], {
      cwd: nativeDir,
      env: { ...process.env, THREEDOG_PACKED: '1', THREEDOG_DEV: '1', THREEDOG_DEV_ROOT: packedDir },
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(r.status, 0, `packed exit ${r.status}: ${r.stderr}`);
    assert.equal(existsSync(join(packedDir, '.threedog/dev.json')), false, 'devBridge must not start when THREEDOG_PACKED=1');
    console.log('[check] packed guard OK');
  }

  // 2. Start live game with eval disabled first to confirm structured RPC works without eval.
  await startGame();
  const session = await waitForSession({ root: workDir }, { timeoutMs: 25000, child });
  assert.equal(session.backend, 'native-d3d12');
  assert.equal(session.protocolVersion, 1);
  assert.ok(session.sessionId);
  assert.ok(listSessions(workDir).some(s => s.pid === child.pid));
  const client = new NativeClient(session, { root: workDir });
  console.log(`[check] session OK pid=${session.pid} port=${session.port}`);

  // 3. Capabilities, status, view projection, validation errors.
  await client.call('engine.wait', { ready: true, timeoutMs: 25000 });
  const caps = await client.call('engine.capabilities', { prefix: 'engine.' });
  assert.ok(caps.count >= 10);
  const status = await client.call('engine.status', { detail: true });
  assert.equal(status.pid, child.pid);
  assert.ok(status.memoryMB.rss > 0);
  assert.ok(status.optimizations.inspect.includes('profiler.optimizations'));
  const live = await client.call('engine.status', { sources: true });
  assert.equal(live.optimizations.mode, 'auto');
  assert.equal((await client.call('engine.status')).optimizations, undefined, 'heartbeat stays light');

  const briefView = await client.call('engine.status', {}, { view: { fields: ['pid', 'frame'] } });
  assert.deepEqual(Object.keys(briefView).sort(), ['frame', 'pid']);

  await assert.rejects(() => client.call('engine.sttus'), e => e.kind === 'not_found' && e.data?.didYouMean?.includes('engine.status'));
  await assert.rejects(() => client.call('engine.step', { frames: 99999 }), e => e.kind === 'arg.range');
  await assert.rejects(() => client.call('engine.status', { nope: 1 }), e => e.kind === 'arg.unknown_key');

  // 4. Pause, step, wait, batch.
  await client.call('engine.pause');
  const s1 = await client.call('engine.status');
  const stepped = await client.call('engine.step', { frames: 5 });
  assert.equal(stepped.after.frame, s1.frame + 5);
  const waited = await client.call('engine.wait', { frames: 3 });
  assert.equal(waited.frame, stepped.after.frame + 3);

  const batch = await client.batch([
    { id: 'a', method: 'engine.status', view: { fields: ['frame'] } },
    { id: 'b', method: 'engine.step', params: { frames: 2 } },
  ]);
  assert.equal(batch.length, 2);
  assert.equal(batch[0].ok, true);
  assert.equal(batch[1].value.stepped, 2);
  console.log('[check] engine.* & batch OK');

  // 5. Scene & entity CRUD + projection + distance + placement.
  const sStats = await client.call('scene.status');
  assert.ok(sStats.meshes > 0);
  const hier = await client.call('scene.hierarchy', { maxDepth: 2, limit: 20 });
  assert.ok(hier.count > 0);

  const created = await client.call('entity.create', { kind: 'box', name: 'ai-probe', id: 'probe-1', position: [1, 2, 3], color: '#22aa44' });
  assert.equal(created.id, 'probe-1');
  const found = await client.call('entity.find', { query: 'probe-1' });
  assert.equal(found.count, 1);
  await client.call('entity.set', { id: 'probe-1', position: [2, 3, 4], tags: ['test'] });
  const tr = await client.call('entity.transform', { id: 'probe-1' });
  assert.deepEqual(tr.world.position, [2, 3, 4]);
  const proj = await client.call('entity.project', { id: 'probe-1' });
  assert.equal(typeof proj.x, 'number');
  const cloned = await client.call('entity.clone', { id: 'probe-1', name: 'ai-probe-2', position: [5, 3, 4] });
  const dist = await client.call('entity.distance', { a: 'probe-1', b: cloned.id });
  assert.ok(Math.abs(dist.distance - 3) < 0.001);
  const plc = await client.call('entity.checkPlacement', { id: 'probe-1' });
  assert.ok(['grounded', 'floating', 'sunk', 'no_ground'].includes(plc.status));
  await client.call('entity.delete', { id: 'probe-1' });
  await client.call('entity.delete', { id: cloned.id });
  console.log('[check] scene.* & entity.* OK');

  // 6. Camera hold resists game updates and restores on release.
  const cam0 = await client.call('camera.get');
  await client.call('camera.save', { name: 'init' });
  await client.call('camera.set', { position: [10, 12, 14], lookAt: [0, 0, 0], hold: true });
  await client.call('engine.step', { frames: 5 });
  const camHeld = await client.call('camera.get');
  assert.ok(Math.hypot(camHeld.position[0] - 10, camHeld.position[1] - 12, camHeld.position[2] - 14) < 0.01, `camera drifted while held: ${camHeld.position}`);
  await client.call('camera.orbit', { target: [0, 0, 0], distance: 10, yawDeg: 45, pitchDeg: 30 });
  await client.call('camera.release', { restore: true });
  const camRestored = await client.call('camera.get');
  assert.ok(Math.hypot(camRestored.position[0] - cam0.position[0], camRestored.position[1] - cam0.position[1], camRestored.position[2] - cam0.position[2]) < 0.05);
  console.log('[check] camera.* OK');

  // 7. Input via real SDL path + game state + checkpoint/restore.
  const xBefore = await client.call('game.state', { path: 'cube.x' });
  await client.call('input.press', { code: 'KeyD', durationFrames: 30, step: true });
  const xAfter = await client.call('game.state', { path: 'cube.x' });
  assert.ok(xAfter > xBefore + 0.5, `cube did not move: ${xBefore} -> ${xAfter}`);
  await client.call('input.mouseMove', { x: 100, y: 120 });
  await client.call('input.scroll', { dy: 1 });
  await client.call('input.gamepad', { action: 'connect' });
  await client.call('input.gamepad', { action: 'axis', axis: 0, value: 0.25 });
  await client.call('input.gamepad', { action: 'disconnect' });
  await client.call('input.releaseAll');
  const ck = await client.call('game.checkpoint', { name: 'c1' });
  assert.equal(ck.saved, true);
  console.log('[check] input.* & game.* OK');

  // 8. UI DOM semantic inspection (dev-only webviewEval).
  const uiTree = await client.call('ui.tree');
  if (uiTree.available !== false) {
    assert.ok(uiTree.count >= 4 && uiTree.root?.tag === 'body', `unexpected ui.tree: ${JSON.stringify(uiTree)}`);
    const posText = await client.call('ui.text', { selector: '#pos' });
    assert.equal(posText.found, true);
    assert.ok(posText.text.includes('位置'), `unexpected #pos text: ${posText.text}`);
    const foundUi = await client.call('ui.find', { text: 'cube-game' });
    assert.ok(foundUi.count >= 1);
  }

  // 9. Capture, region, resize, diagnose, sequence, diff, async readback, AOVs & debugViews.
  const views = await client.call('capture.debugViews');
  assert.equal(views.channels.find(c => c.name === 'final').available, true);
  assert.equal(views.channels.find(c => c.name === 'object_id').status, 'unavailable');
  await assert.rejects(() => client.call('capture.frame', { channel: 'object_id' }), e => e.kind === 'unavailable');

  if (views.channels.find(c => c.name === 'depth')?.available) {
    const dep = await client.call('capture.frame', { channel: 'depth', path: 'shots/depth.png' });
    assert.ok(statSync(dep.path).size > 100);
    assert.equal(typeof dep.anomaly.nanPixels, 'number');
  }

  const asyncQ = await client.call('capture.frameAsync', { withUI: true });
  await client.call('engine.step', { frames: 2 });
  let polled = { ready: false };
  for (let i = 0; i < 10 && !polled.ready; i++) {
    polled = await client.call('capture.poll', { ticket: asyncQ.ticket, path: 'shots/async.png', width: 320 });
    if (!polled.ready) await client.call('engine.step', { frames: 1 });
  }
  assert.equal(polled.ready, true, 'async texture readback should complete');
  assert.equal(polled.width, 320);
  assert.equal(statSync(polled.path).size, polled.bytes);

  const shotA = await client.call('capture.frame', { path: 'shots/a.png', diagnose: true });
  assert.ok(statSync(shotA.path).size > 500);
  assert.equal(shotA.diagnostics.grid.luma.length, 16);
  const shotThumb = await client.call('capture.frame', { path: 'shots/thumb.png', width: 320, withUI: false });
  assert.equal(shotThumb.width, 320);
  const reg = await client.call('capture.region', { x: 10, y: 10, width: 100, height: 80, path: 'shots/crop.png' });
  assert.equal(reg.width, 100);
  const small = await client.call('capture.region', { x: 0, y: 0, width: 64, height: 32, outWidth: 16 });
  assert.deepEqual([small.width, small.height], [16, 8]);
  assert.equal(reg.height, 80);
  const diff = await client.call('capture.diff', { a: 'shots/a.png', b: 'shots/a.png' });
  assert.equal(diff.mae, 0);
  const seq = await client.call('capture.sequence', { count: 3, interval: 1 });
  assert.equal(seq.count, 3);
  assert.ok(seq.samples.every(sample => !('path' in sample)));
  const saved = await client.call('capture.sequence', { count: 2, interval: 1, outDir: 'shots/seq', width: 320 });
  assert.deepEqual(saved.samples.map(s => s.path), ['seq_000.png', 'seq_001.png'].map(file => join(workDir, 'shots', 'seq', file)));
  for (const { path } of saved.samples) assert.ok(statSync(path).size > 100);
  console.log('[check] capture.* OK');

  // 10. Profiler capture, summary, memory, passes.
  const prof = await client.call('profiler.capture', { frames: 8, warmup: 2 });
  assert.ok(prof.samples >= 8);
  assert.ok(prof.note.includes('concurrently'));
  assert.ok(prof.cpuFrameMs.onePercentLowFps > 0);
  assert.ok(!('onePercentLowFps' in prof.gpuFrameMs));
  const single = await client.call('profiler.capture', { frames: 1, warmup: 0 });
  assert.equal(single.cpuFrameMs.count, 0);
  assert.ok(single.note.includes('warmup'));
  const mem = await client.call('profiler.memory');
  assert.ok(mem.jsMB.rss > 0);
  const dc = await client.call('profiler.drawCalls');
  assert.equal(typeof dc.totalDraws, 'number');
  const frameBefore = (await client.call('engine.status')).frame;
  const opts = await client.call('profiler.optimizations');
  assert.equal(opts.mode, 'auto');
  assert.equal(opts.samples, 1);
  assert.deepEqual(Object.keys(opts.paths).sort(), ['ranges', 'replay', 'resident', 'runs', 'views']);
  assert.equal((await client.call('engine.status')).frame, frameBefore, 'inspection never advances simulation');
  assert.ok(opts.services.scheduler);
  assert.ok(opts.services.scheduler.pools.cores > 0);
  console.log('[check] profiler.* OK');

  // 11. CLI `threedog shot --live --width 320` (B1 + B10 default picture check) & `ctl.mjs` CLI.
  // Keep servicing the RPC client's idle sockets while the separate CLIs run.
  const runCli = promisify(execFile);
  const cliShot = await runCli(process.execPath, [cliBin, 'shot', '--live', 'shots/cli.png', '--width', '320'], {
    cwd: workDir, encoding: 'utf8', timeout: 60000,
  });
  assert.ok(statSync(join(workDir, 'shots/cli.png')).size > 500);
  assert.ok(!cliShot.stdout.includes('fallback: WebGPU'), `unexpected fallback label: ${cliShot.stdout}`);
  assert.ok(!cliShot.stdout.includes('Picture: skipped'), `picture check should run on native without --no-picture: ${cliShot.stdout}`);

  const ctlRes = await runCli(process.execPath, [ctlBin, 'engine.status', '--root', workDir], { encoding: 'utf8', timeout: 15000 });
  assert.equal(JSON.parse(ctlRes.stdout).ok, true);

  // 12. Error log mirror exists (B2).
  assert.ok(existsSync(join(workDir, '.threedog/errors.log')));
  const errHeader = readFileSync(join(workDir, '.threedog/errors.log'), 'utf8');
  assert.ok(errHeader.includes(`pid ${child.pid}`));

  // 13. Clean quit & session file cleanup.
  await client.call('engine.quit', { delayMs: 20 });
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('game did not exit after engine.quit')), 10000);
    child.once('exit', () => { clearTimeout(t); res(); });
  });
  assert.equal(existsSync(join(workDir, '.threedog/dev.json')), false, 'dev.json should be cleaned up on quit');

  // 14. THREEDOG_DEV_NO_EVAL=1 must reject eval while allowing structured RPC.
  await startGame({ THREEDOG_DEV_NO_EVAL: '1' });
  const sNoEval = await waitForSession({ root: workDir }, { timeoutMs: 25000, child });
  const cNoEval = new NativeClient(sNoEval, { root: workDir });
  assert.equal((await cNoEval.call('engine.status')).pid, child.pid);
  const evRes = await fetch(`${sNoEval.origin}/__threedog/cmd`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-threedog-token': sNoEval.token },
    body: JSON.stringify({ op: 'eval', src: '() => 1' }),
  }).then(r => r.json());
  assert.equal(evRes.ok, false, 'eval must be rejected when THREEDOG_DEV_NO_EVAL=1');
  await cNoEval.call('engine.quit', { delayMs: 20 });
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('no-eval game did not exit')), 10000);
    child.once('exit', () => { clearTimeout(t); res(); });
  });
  console.log('[check] no-eval guard OK');
  console.log('[check] ALL PASSED');
} catch (e) {
  console.error('[check] FAILED:', e);
  if (out) console.error('--- game stdout ---\n' + out);
  if (err) console.error('--- game stderr ---\n' + err);
  process.exitCode = 1;
} finally {
  await stopGame();
  try { rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
