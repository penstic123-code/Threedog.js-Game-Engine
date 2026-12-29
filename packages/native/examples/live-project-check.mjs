// Exercise the project CLI and the running D3D12 process as separate clients.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import sharp from 'sharp';
import { connect } from '../src/control/client.js';

const cli = resolve(import.meta.dirname, '../bin/threedog-native.mjs');
const root = mkdtempSync(join(tmpdir(), '3dog-live-'));
const env = { ...process.env, THREEDOG_DEV: '0', THREEDOG_DEV_ROOT: root, THREEDOG_DEV_NO_EVAL: '1' };
const write = (file, text) => writeFileSync(join(root, file), text);
function run(...args) {
  const r = spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(r.status, 0, r.stderr || r.error?.message);
  return r.stdout;
}
const npm = process.env.npm_execpath ?? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
const live = (...args) => JSON.parse(run(npm, 'run', '--silent', 'live', '--', ...args));
const material = color => write('look.mjs', `import { MeshBasicMaterial } from 'three/webgpu';
export function createMaterial() { return new MeshBasicMaterial({ color: ${color} }); }`);
const center = async path => [...await sharp(join(root, path)).extract({ left: 80, top: 45, width: 1, height: 1 }).raw().toBuffer()].slice(0, 3);
let child, exit, client;
try {
  run(cli, '--init', '.');
  const guide = JSON.parse(run(cli, '--schema', 'live'));
  assert.match(guide.capture, /live -- shot/);
  assert.match(readFileSync(join(root, 'main.mjs'), 'utf8'), /schema -- live\.scene/);
  assert.match(readFileSync(join(root, 'AGENTS.md'), 'utf8'), /--dev --headless/);
  const brief = () => JSON.parse(run(cli, '--handoff', 'main.mjs', '--brief'));
  assert.match(brief().verify, /node .threedog\/run.mjs native/);
  write('.threedog/obs.json', '{}');
  assert.match(brief().verify, /obs-2.json/);
  assert.deepEqual(live('sessions'), []);
  const direct = (...args) => JSON.parse(run('.threedog/run.mjs', 'live', ...args));
  {
    // Exercise the actual starter before the custom multi-system fixture overwrites it.
    child = spawn(process.execPath, [cli, join(root, 'main.mjs'), '--dev', '--headless', '--quality', 'low',
      '--width', '160', '--height', '90', '--no-rt', '--no-ddgi', '--no-upscale'],
      { cwd: dirname(root), env, windowsHide: true, stdio: 'inherit', timeout: 90000 });
    exit = once(child, 'exit');
    const pid = child.pid;
    assert.equal(direct('status', '--pid', String(pid), '--timeout', '45000').value.pid, pid);
    const banded = () => direct('game.state', '{"path":"knot"}').value.banded;
    assert.equal(banded(), false);
    direct('input.press', '{"code":"KeyF","durationFrames":1,"step":true}');
    assert.equal(banded(), true);
    const pixels = async file => {
      direct('shot', file, '4');
      return sharp(join(root, file)).removeAlpha().raw().toBuffer();
    };
    const before = await pixels('starter.png');
    write('stage.mjs', readFileSync(join(root, 'stage.mjs'), 'utf8').replace('0xd9c6ac', '0xff0022'));
    direct('reload', 'module', 'stage.mjs');
    const after = await pixels('changed.png');
    let redder = 0;
    for (let i = 0; i < before.length; i += 3) if (after[i] - after[i + 1] > before[i] - before[i + 1] + 30) redder++;
    assert.ok(redder > 500, 'reloaded floor did not change');
    assert.equal(direct('status').value.pid, pid);
    assert.equal(banded(), true);
    direct('engine.quit');
    assert.equal((await exit)[0], 0);
    console.log('starter reload kept PID and input state, redder pixels', redder);
  }

  mkdirSync(join(root, 'watched'));
  write('watched/pose.mjs', 'export function install() {}');
  const config = 'export const size = 2;';
  write('config.mjs', config);
  // Exercise the published example with a persistent counter, a collision field and a plain dependency.
  const offset = 'export const offset = 10;';
  write('offset.mjs', offset);
  const stage = (x, fail = false) => write('stage.mjs', `import { offset } from './offset.mjs';\n` +
    guide.scene.file.replace('e.scene.add(box);', `
      box.name = 'stage-box';
      box.position.x = offset + ${x};
      e.scene.add(box);
      ctx.track(e.onFrame(() => e.scene.userData.updates++));
      ctx.track(e.colliders.add({ shape: 'field', fn: x => x === box.position.x }));
      ${fail ? "throw Error('stage failed');" : ''}`));
  stage(0);
  material(0xff0000);
  write('main.mjs', `import { THREE, runGame } from 'threedog-native/core';
import { colliders } from 'threedog';
import { size } from './config.mjs';
await runGame({width:160,height:90,threads:0,renderProfile:'unlit-flat',quality:{preset:'low',rt:false,ddgi:false,upscaler:'off'}}, async engine => {
  engine.camera.position.set(0,0,3);
  engine.camera.lookAt(0,0,0);
  engine.use(colliders());
  engine.scene.userData.updates = 0;
  ${guide.scene.setup}
  engine.describe.add('stageProbe', () => ({
    hot: !!engine.hot, updates: engine.scene.userData.updates,
    boxes: engine.scene.children.filter(o => o.name === 'stage-box').map(o => o.position.x),
    blocked: [10,12,14].filter(x => !engine.colliders.walkable([x,0,0])),
  }));
  if (engine.hot) {
    engine.dev.profile(true);
    engine.onFrame(() => { engine.jobs.add(() => 1, { label: 'frame-sample' }); });
    await engine.hot.loadModule('watched/pose.mjs');
    engine.hot.watch('watched');
  }
  engine.scene.add(new THREE.Mesh(new THREE.BoxGeometry(size,size,size),engine.hot ? await engine.hot.loadMaterial('look.mjs') : (await import('./look.mjs')).createMaterial(engine)));
});`);
  assert.throws(() => direct('status', '--timeout', '49'), /50\.\.120000/);
  assert.throws(() => direct('status', '--timeout', '50'), /timed out/i);
  assert.throws(() => direct('reload', 'module', 'stage.mjs', '--timeout', '50'), /No live session/);
  const t0 = performance.now();
  run('.threedog/run.mjs', 'native', 'main.mjs', '--headless', '--frames', '3', '--shot', 'cold.png', '--observe', 'cold.json', '--watch', 'stageProbe');
  const cold = JSON.parse(readFileSync(join(root, 'cold.json'), 'utf8')).state.stageProbe;
  assert.equal(cold.hot, false);
  assert.deepEqual(cold.boxes, [10]);
  assert.deepEqual(cold.blocked, [10]);
  console.log('fresh CLI ms', Math.round(performance.now() - t0));
  write('.threedog/errors.log', 'previous session fault');
  const t1 = performance.now();
  child = spawn(process.execPath, [cli, 'main.mjs', '--dev', '--headless'], { cwd: root, env, windowsHide: true, stdio: 'inherit', timeout: 90000 });
  exit = once(child, 'exit');
  const opts = { root, pid: child.pid };
  const status = direct('status', '--pid', String(child.pid), '--timeout', '20000').value;
  assert.equal(status.pid, child.pid);
  assert.equal(status.ready, true);
  assert.equal(readFileSync(join(root, '.threedog/errors.previous.log'), 'utf8'), 'previous session fault');
  assert.ok(status.startup.phases.setup >= 0 && status.startup.phases.compile >= 0);
  assert.ok(status.startup.initParts.host.device >= 0);
  client = await connect(opts);
  const call = (method, params) => client.call(method, params);
  await call('engine.wait', { ready: true });
  console.log('dev ready ms', Math.round(performance.now() - t1));
  const [session] = live('sessions');
  assert.throws(() => direct('status', '--pid', String(process.pid), '--timeout', '50'), /timed out/i);
  assert.throws(() => direct('status', '--pid', String(child.pid), '--name', 'nonexistent'), /no live native session/i);
  assert.equal(JSON.parse(run('.threedog/run.mjs','native','--ctl','engine.status')).value.pid, child.pid);
  await assert.rejects(call('engine.reload', {kind:'module', path:'main.mjs'}), /Restart/);
  assert.equal(session.pid, child.pid);
  assert.ok(!('token' in session));
  assert.equal(live('engine.status').value.ready, true);
  await assert.rejects(connect({ root, name: 'nonexistent' }));
  const sources = async () => (await call('engine.status', { sources: true })).sources;
  const first = await sources();
  assert.equal(first.status, 'match');
  assert.equal(first.entry, 'main.mjs');
  assert.equal(first.checked, 6);
  assert.equal(first.plan.action, 'none');
  assert.ok(first.plan.restartOnly.includes('config.mjs') && !first.plan.restartOnly.includes('look.mjs'));
  assert.deepEqual(first.hot.map(row => row.file).sort(), ['look.mjs', 'stage.mjs', 'watched/pose.mjs']);
  assert.equal(direct('status').value.sources.status, 'match');
  assert.equal((await call('engine.status')).sources, undefined);
  assert.equal((await call('engine.status')).startup, undefined);
  const { compileParts } = (await call('engine.status', { sources: true })).startup;
  assert.ok(['setup', 'scene', 'gi', 'warmup', 'gpuWait'].every(name => Number.isFinite(compileParts[name])));
  await call('engine.step', { frames: 3, render: false });
  const { hotspots } = await call('profiler.cpu');
  assert.ok(hotspots.objects.some(o => o.triangles === 12));
  const frames = hotspots.jobs.filter(j => j.label === 'frame-sample').sort((a, b) => a.seq - b.seq).map(j => j.frame);
  assert.ok(frames.length >= 2 && frames.at(-1) === frames.at(-2) + 1, JSON.stringify(frames));
  const main = readFileSync(join(root, 'main.mjs'), 'utf8');
  write('main.mjs', main + '\n// entry change');
  write('config.mjs', 'export const size = 3;');
  const stale = await sources();
  assert.equal(stale.status, 'changed');
  assert.equal(stale.plan.action, 'restart');
  assert.deepEqual(stale.differences.map(row => row.file).sort(), ['config.mjs', 'main.mjs']);
  assert.ok(stale.differences.every(row => row.action === 'restart'));
  write('main.mjs', main);
  write('config.mjs', config);
  assert.equal((await sources()).status, 'match');
  async function shot(path) {
    const t = performance.now();
    const result = direct('shot', path, '3');
    assert.equal(result.pid, child.pid);
    assert.equal(result.value.path, join(root, path));
    const ms = Math.round(performance.now() - t);
    const rgb = await center(path);
    console.log({ pid: client.pid, path, rgb, ms });
    return rgb;
  }
  const before = await shot('red.png');
  assert.deepEqual(before, await center('cold.png'));
  assert.ok(before[0] > before[1] + 50);
  material(0x00ff00);
  assert.equal((await sources()).differences[0].action, 'reload');
  await assert.rejects(call('engine.reload', {kind:'material', path:'absent.mjs'}), /untracked/);
  const change = live('reload', 'material', 'look.mjs').value;
  console.log(change);
  const after = await shot('green.png');
  assert.ok(after[1] > after[0] + 50, 'RPC claimed success without changing the live material');
  assert.equal(change.replaced, 1);
  assert.equal((await sources()).status, 'match');
  assert.equal((await call('engine.status')).lastSwap.kind, 'material');
  const reloadStage = () => call('engine.reload', { kind: 'module', path: 'stage.mjs' });
  const probe = () => call('game.state', { path: 'stageProbe' });
  const initial = await probe();
  assert.equal(direct('status', '--timeout', '3000').value.sessionId, status.sessionId);
  assert.deepEqual(await probe(), initial);
  const stagePixel = async path => {
    await call('capture.frame', { path, render: true, withUI: false });
    return center(path);
  };
  async function checkStage(x) {
    const { updates } = await probe();
    await call('engine.step', { frames: 1, render: false });
    assert.deepEqual(await probe(), { hot: true, updates: updates + 1, boxes: [x], blocked: [x] });
    assert.equal(await call('game.state', { path: 'colliders.fields' }), 1);
  }
  await checkStage(10);
  await call('camera.set', { hold: true, position: [12, 0, 3], lookAt: [12, 0, 0] });
  const empty = await stagePixel('empty.png');
  stage(2);
  assert.equal((await sources()).differences[0].action, 'reload');
  const reloadAt = performance.now();
  direct('reload', 'module', 'stage.mjs');
  const full = await stagePixel('filled.png');
  assert.notDeepEqual(full, empty, 'reloaded module had no visible result');
  assert.deepEqual(full, [0x16, 0x7d, 0x92]);
  console.log('module CLI to redraw ms', Math.round(performance.now() - reloadAt), { empty, full });
  const pixel = () => call('capture.pixel', { x: 80, y: 45 });
  await checkStage(12);
  await stagePixel('before-syntax.png');
  write('stage.mjs', 'export function install(');
  await assert.rejects(reloadStage());
  assert.equal((await sources()).differences[0].reason, 'edited');
  assert.deepEqual((await sources()).plan.reload, [{ kind: 'module', path: 'stage.mjs' }]);
  assert.equal((await pixel()).x, 80); // precheck did not touch the installed stage
  await checkStage(12);
  await stagePixel('before-broken.png');
  stage(4, true);
  await assert.rejects(reloadStage(), /stage failed/);
  await assert.rejects(pixel(), /capture\.frame/);
  const failed = file => ({ file, kind: 'module', reason: 'install-failed', action: 'restart' });
  const stageWarning = failed('stage.mjs');
  assert.equal((await sources()).plan.action, 'restart');
  assert.deepEqual((await sources()).differences, [stageWarning]);
  await checkStage(12);
  assert.deepEqual(await stagePixel('rollback.png'), full);
  stage(4);
  await reloadStage();
  await assert.rejects(pixel(), /capture\.frame/);
  assert.deepEqual((await sources()).differences, [stageWarning]);
  await checkStage(14);
  assert.deepEqual(await stagePixel('recovered.png'), empty);
  await call('camera.release', { restore: true });
  write('offset.mjs', 'export const offset = 20;');
  await reloadStage();
  assert.deepEqual((await sources()).differences, [{ file: 'offset.mjs', kind: 'import', reason: 'edited', action: 'restart' }, stageWarning]);
  await checkStage(14);
  write('offset.mjs', offset);
  assert.deepEqual((await sources()).differences, [stageWarning]);
  const mod = () => call('engine.reload', {kind:'module', path:'move.mjs'});
  write('move.mjs', 'export function install() {}');
  await mod();
  write('move.mjs', 'export function install(');
  await assert.rejects(mod());
  assert.deepEqual((await sources()).differences, [stageWarning, { file: 'move.mjs', kind: 'module', reason: 'edited', action: 'reload' }]);
  write('move.mjs', "export function install() { throw Error('bad install'); }");
  await assert.rejects(mod(), /bad install/);
  const failure = (await call('engine.status')).lastInstallFailure;
  assert.equal(failure.message, 'bad install');
  assert.equal(failure.action, 'restart');
  assert.ok(failure.file.endsWith('move.mjs'));
  write('move.mjs', 'export function install() {}');
  const warnings = [stageWarning, failed('move.mjs')];
  assert.deepEqual((await sources()).differences, warnings);
  write('move.mjs', 'export function install(e) { e.camera.position.x = 10; }');
  await mod();
  assert.equal((await call('engine.status')).lastSwap.kind, 'system');
  assert.ok((await shot('moved.png'))[1] < after[1] - 50);
  const until = async check => {
    const deadline = Date.now() + 5000;
    while (!(await check())) {
      assert.ok(Date.now() < deadline, 'No hot reload result within 5 seconds');
      await new Promise(done => setTimeout(done, 30));
    }
  };
  write('watched/pose.mjs', 'export function install(');
  await until(async () => (await call('engine.logs', {level:'error'})).items.some(item => item.text.includes('pose.mjs') && item.text.includes('SyntaxError')));
  write('watched/pose.mjs', 'export function install(e) { e.camera.position.x = 0; }');
  await until(async () => (await call('engine.status')).lastSwap?.file.endsWith('pose.mjs'));
  assert.deepEqual((await sources()).differences, warnings);
  await assert.rejects(pixel(), /capture\.frame/);
  const restored = await shot('restored.png');
  assert.ok(restored[1] > restored[0] + 50);
  assert.equal((await call('engine.status')).pid, child.pid);
  assert.equal(live('engine.quit').value.quitting, true);
  assert.equal((await exit)[0], 0);
  assert.deepEqual(live('sessions'), []);
} finally {
  if (child && child.exitCode === null) {
    try { await client?.call('engine.quit'); } catch {}
    const timer = setTimeout(() => child.kill(), 5000);
    await exit;
    clearTimeout(timer);
  }
  rmSync(root, { recursive: true, force: true });
}
