// Fast negative cases and cross-surface parity. No engine, window, GPU or network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import '../src/register.js';
const { createControlRegistry, requireScreen } = await import('../src/control/index.js');
const { trackSources } = await import('../src/control/devSources.js');
const { registerEngineMethods } = await import('../src/control/engineMethods.js');
const { registerSceneMethods } = await import('../src/control/sceneMethods.js');
const { BoxGeometry, Group, Mesh, MeshBasicMaterial, PerspectiveCamera, Scene, Sprite } = await import('three/webgpu');
const { reloadAssets } = await import('../../engine/core/assets/assetHot.js');
const { createWorld } = await import('../../engine/core/data/world.js');
const { attachData } = await import('../../engine/core/data/engineData.js');
const { StateReplace } = await import('../../engine/core/saves/stateReplace.js');

// Replace the addon for the control and hot reload contracts. No device is required.
const mockAddon = 'data:text/javascript,export const native={},isDeviceLost=()=>false';
const addonUrl = new URL('../src/addon.js', import.meta.url).href;
const hooks = registerHooks({ resolve(spec, ctx, next) {
  if (spec.endsWith('/addon.js') && new URL(spec, ctx.parentURL).href === addonUrl)
    return { shortCircuit: true, url: mockAddon };
  return next(spec, ctx);
} });
const [{ registerInputUiGameMethods }, { NativeHot }, { registerCaptureMethods }, { native }, { default: NativeBackend }] = await Promise.all([
  import('../src/control/inputUiGameMethods.js'), import('../src/hot.js'), import('../src/control/captureMethods.js'), import(mockAddon),
  import('../src/NativeBackend.js'),
]).finally(() => hooks.deregister());

function fixture(t, saves, root) {
  const sent = [];
  const e = { saves, ready: true, phase: 'ready', time: { tick: 0 }, renderCount: 0,
    dev: { halted: true, headless: true, step(dt, { render }) { e.time.tick++; if (render) e.renderCount++; } } };
  const ctx = { root, sdl: { handle(ev) { sent.push(ev); } } };
  const reg = createControlRegistry(e, ctx);
  t.after(() => reg.dispose());
  registerEngineMethods(reg, e, ctx);
  registerInputUiGameMethods(reg, e, ctx);
  return { e, reg, sent, call: async (method, params) => (await reg.invoke(method, params)).value };
}

test('synchronous UI reads reject a stale overlay while scene-only reads stay available', async t => {
  const { e, call, reg } = fixture(t);
  registerCaptureMethods(reg, e, {});
  e.width = e.height = e.renderCount = 1;
  e.renderer = { backend: { _frame: { color: 1, width: 1, height: 1 }, _sync() {} }, frame: { describe: () => ({}) } };
  e.gfx = { post: { status: () => ({ effects: [] }) } };
  e.describe = () => ({ render: {} });
  e.inspectLighting = () => ({});
  let ready = false, composites = 0;
  const mock = {
    webviewSyncCapture: () => ready,
    webviewHitTest: () => true,
    readTexture(id, w, h, opts) {
      if (opts.compositeUI) composites++;
      return new Uint8Array([1, 2, 3, 255]);
    },
  };
  Object.assign(native, mock);
  t.after(() => { for (const key of Object.keys(mock)) delete native[key]; });
  const pos = { x: 0, y: 0 };
  const readFrame = () => NativeBackend.prototype.readFramebuffer.call(e.renderer.backend);
  assert.throws(readFrame, { code: 'native-ui-timeout' });
  for (const [method, params] of [['capture.frame', {}], ['capture.pixel', { ...pos, withUI: true }], ['ui.hitTest', { ...pos, sync: true }]]) {
    await assert.rejects(call(method, params), { code: 'native-ui-timeout' });
  }
  assert.equal((await call('capture.frame', { withUI: false })).withUI, false);
  assert.equal((await call('ui.hitTest', pos)).hit, true);
  assert.equal(composites, 0);
  ready = true;
  assert.deepEqual((await call('capture.pixel', { ...pos, withUI: true })).composite, [1, 2, 3, 255]);
  assert.deepEqual([...readFrame()], [1, 2, 3, 255]);
  assert.equal(composites, 2);
});

test('engine.wait uses one deadline and releases its temporary halt on timeout', async t => {
  const { e, call } = fixture(t);
  let now = 0, held = false;
  t.mock.method(Date, 'now', () => now);
  e.dev.halted = false;
  e.dev.halt = () => { held = true; return { remove() { held = false; } }; };
  const step = e.dev.step;
  e.dev.step = (...args) => { now += 30; step(...args); };
  await assert.rejects(call('engine.wait', { frames: 4, timeoutMs: 50 }), err => err.kind === 'timeout');
  assert.equal(e.renderCount, 2);
  assert.equal(held, false);
  assert.equal((await call('engine.wait', { frames: 1, timeoutMs: 50 })).waitedFrames, 1);
});

test('no state or files: honest discovery and rejection before accessing a slot', async t => {
  for (const saves of [undefined, { files: false }]) {
    const { call, reg } = fixture(t, saves);
    for (const method of ['game.load', 'game.save', 'game.restore', 'game.checkpoint']) {
      const card = reg.listMethods().find(m => m.name === method);
      assert.equal(card.available, false);
      assert.match(card.reason, /state/);
      await assert.rejects(call(method), err => err.kind === 'unavailable' && err.message.includes(card.reason));
    }
  }
});

test('failed input sequence releases its new presses and preserves earlier holds', async t => {
  const { call, e, sent } = fixture(t);
  await call('input.keyDown', { code: 'KeyB' });
  e.dev.step = () => { throw Error('injected failure'); };
  await assert.rejects(call('input.sequence', { steps: [
    { op: 'keyDown', code: 'KeyA' }, { op: 'mouseDown', button: 2 }
  ] }), /injected failure/);
  assert.deepEqual(sent.map(ev => ev.type).sort(), ['keydown', 'keydown', 'keyup', 'mousedown', 'mouseup']);
  assert.equal(sent.find(ev => ev.type === 'keyup').code, 'KeyA');
  assert.equal((await call('input.releaseAll')).released, 1);
});

test('only a requested top-level state section is built when a path is supplied', async t => {
  const { call, e } = fixture(t);
  const reads = [];
  e.describe = key => { reads.push(key); return { player: { score: 0 } }; };
  assert.equal(await call('game.state', { path: 'player.score' }), 0);
  assert.deepEqual(reads, ['player']);
  await assert.rejects(call('game.state', { path: 'player.toString' }), err => err.kind === 'not_found');
});

test('same-tick restores and partial scenario edits invalidate captures while reads and saves keep them', async t => {
  let score = 0;
  const { e, call } = fixture(t, {
    files: true, versions: { round: 1 }, save: () => true,
    load() { score++; return true; },
  });
  e.renderer = { backend: { _frame: { width: 100, height: 100 } } };
  e.width = e.height = 100;
  e.describe = () => ({ round: { score } });
  e.dev.state = { apply({ accept }) { score++; return { ok: accept }; } };
  const draw = () => { e._lastScreen = { frame: ++e.renderCount, tick: e.time.tick }; };
  const stale = () => assert.throws(() => requireScreen(e), err => err.kind === 'state');
  draw();
  await call('game.save');
  await call('game.checkpoint');
  assert.equal(await call('game.state', { path: 'round.score' }), 0);
  assert.equal(requireScreen(e).drawTick, 0);
  for (const method of ['game.load', 'game.restore']) {
    await call(method);
    stale();
    draw();
  }
  await call('game.state', { set: { accept: true } });
  stale();
  draw();
  await assert.rejects(call('game.state', { set: { accept: false } }), /Scenario refused/);
  assert.equal(score, 4);
  stale();
});

test('a disposed or stopped loop cannot report all requested steps or waits', async t => {
  const { call, e } = fixture(t);
  e.dev.step = () => { e.time.tick++; e.phase = 'disposed'; };
  await assert.rejects(call('engine.step', { frames: 5 }), /disposed/);
  await assert.rejects(call('engine.wait', { frames: 2 }), /disposed/);
  assert.equal(e.time.tick, 1);
});

test('camera.set validates clipping and rotation before changing the camera or acquiring a hold', async t => {
  const { call, e, reg } = fixture(t);
  e.scene = new Scene();
  e.camera = new PerspectiveCamera(60, 1, 0.1, 100);
  e.onBeforeDraw = () => ({ remove() {} });
  registerSceneMethods(reg, e, {});
  const before = await call('camera.get');
  for (const params of [{ near: 10, far: 10 }, { near: 101 }, { quaternion: [1, 2] },
    { quaternion: [0, 0, 0, 0] }, { quaternion: [1, 2, '3', 4] }]) {
    await assert.rejects(call('camera.set', { ...params, hold: true, position: [1, 2, 3] }),
      err => err.kind === 'arg.range' || err.kind === 'arg.type');
    assert.deepEqual(await call('camera.get'), before);
    assert.ok(e.camera.projectionMatrix.elements.every(Number.isFinite));
  }
  await call('camera.set', { near: 2, far: 10, quaternion: [0, 0, 2, 2], hold: true });
  const held = await call('camera.get');
  assert.ok(held.held);
  assert.ok(Math.abs(e.camera.quaternion.length() - 1) < 1e-10);
  await assert.rejects(call('camera.set', { token: held.held.token, far: 1 }), err => err.kind === 'arg.range');
  assert.deepEqual(await call('camera.get'), held);
});

test('sprite raycasts use the active camera before and after picking, including hidden and removed sprites', async t => {
  const { call, e, reg } = fixture(t);
  registerSceneMethods(reg, e, {});
  e.width = e.height = 100;
  e.scene = new Scene();
  e.camera = new PerspectiveCamera(60, 1, 0.1, 100);
  e.camera.position.z = 4;
  const box = new Mesh(new BoxGeometry()), floor = new Mesh(new BoxGeometry(10, 1, 10));
  floor.position.y = -1;
  const group = new Group(), label = new Sprite();
  group.add(label);
  e.scene.add(box, floor, group);
  const pick = async () => (await call('entity.pick', { x: 50, y: 50 })).hits[0].id;
  const visible = () => call('entity.visible', { id: box.uuid, occlusion: true });
  const placement = () => call('entity.checkPlacement', { id: box.uuid });
  label.position.set(8, 0, 2);
  assert.equal((await placement()).groundEntity, floor.uuid);
  assert.equal((await visible()).occluded, false);
  assert.equal(await pick(), box.uuid);
  label.position.x = 0;
  assert.equal((await visible()).occluder.id, label.uuid);
  assert.equal(await pick(), label.uuid);
  group.visible = false;
  assert.equal((await visible()).occluded, false);
  assert.equal((await placement()).status, 'grounded');
  assert.equal(await pick(), box.uuid);
  group.removeFromParent();
  assert.equal((await visible()).occluded, false);
  assert.equal(await pick(), box.uuid);
  const original = box.material;
  box.material = [original, , null, original];
  const info = await call('entity.get', { id: box.uuid });
  assert.deepEqual(info.materials.map(m => m?.type ?? null), [original.type, null, null, original.type]);
  for (const method of ['scene.status', 'scene.statistics']) assert.equal((await call(method)).materials, 2);
});

test('known scene edits invalidate same-tick readback until redraw, queries and rejected edits do not', async t => {
  const e = { scene: new Scene(), camera: new PerspectiveCamera(), time: { tick: 8 }, renderCount: 0,
    width: 100, height: 100, renderer: { backend: { _frame: { width: 100, height: 100 } } }, _lastScreen: {} };
  e.hot = new NativeHot(e);
  const reg = createControlRegistry(e);
  t.after(() => { reg.dispose(); e.hot.close(); });
  registerEngineMethods(reg, e, {});
  registerSceneMethods(reg, e, {});
  const redraw = () => {
    Object.assign(e._lastScreen, { frame: ++e.renderCount, tick: e.time.tick });
    assert.equal(requireScreen(e).drawTick, 8);
  };
  const stale = () => assert.throws(() => requireScreen(e), err => err.kind === 'state' && /render:true/.test(err.message));
  const id = 'subject';
  redraw();
  for (const [method, params] of [['entity.create', { id }], ['entity.set', { id, visible: false }],
    ['entity.clone', { id, newId: 'copy' }], ['entity.delete', { id: 'copy' }]]) {
    await reg.invoke(method, params);
    stale();
    redraw();
    await reg.invoke('entity.get', { id });
    await assert.rejects(reg.invoke('entity.set', { id: 'missing', visible: false }));
    assert.equal(requireScreen(e).drawTick, 8);
  }
  // Three dispatches childadded after attachment. A failing listener still changes the scene.
  const fail = () => { throw Error('child listener'); };
  e.scene.addEventListener('childadded', fail);
  await assert.rejects(reg.invoke('entity.create', { kind: 'group', name: 'partial' }), /child listener/);
  e.scene.removeEventListener('childadded', fail);
  assert.ok(e.scene.getObjectByName('partial'));
  stale();
  redraw();
  const box = e.scene.children[0], file = 'look.mjs';
  e.hot._materials.set(file, { material: box.material, version: 1 });
  const replace = material => e.hot._reloadMaterial(file, { importFn: async () => ({ createMaterial: () => material }) });
  assert.equal((await replace(null)).applied, false);
  assert.equal(requireScreen(e).drawTick, 8);
  const next = new MeshBasicMaterial();
  assert.equal((await replace(next)).applied, true);
  assert.equal(box.material, next);
  stale();
  redraw();
});

test('hot.close retires the last live install, continues after a failure and tolerates re-entry', async t => {
  const root = mkdtempSync(resolve(tmpdir(), '3dog-close-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const events = new EventTarget();
  const e = { events, hits: 0, removed: [] };
  const hot = e.hot = new NativeHot(e, root);
  const first = resolve(root, 'first.mjs'), other = resolve(root, 'other.mjs');
  writeFileSync(first, `export function install(e) {
    const onTick = () => e.hits++;
    e.events.addEventListener('tick', onTick);
    const handle = { remove() {
      e.removed.push('tick');
      e.events.removeEventListener('tick', onTick);
    } };
    return [handle, handle];
  }`);
  writeFileSync(other, `export function install(e) {
    return [{ remove() { e.hot.close(); e.removed.push('bad'); throw Error('cleanup failed'); } },
      { remove() { e.removed.push('good'); } }];
  }`);
  await hot.loadModule(other);
  await hot.loadModule(first);
  await hot.loadModule(first);
  events.dispatchEvent(new Event('tick'));
  assert.equal(e.hits, 1);
  assert.throws(() => hot.close(), /cleanup failed/);
  hot.close();
  events.dispatchEvent(new Event('tick'));
  assert.equal(e.hits, 1);
  assert.deepEqual(e.removed.sort(), ['bad', 'good', 'tick', 'tick']);
  assert.equal(hot._modules.size, 0);
});

test('closing mid-install cannot resurrect hot systems when the data edit rolls back', async t => {
  const root = mkdtempSync(resolve(tmpdir(), '3dog-rollback-close-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const controller = new AbortController();
  t.after(() => controller.abort());
  const e = { signal: controller.signal, describe: { add() {} }, _runtime: { sync() {} }, removed: 0 };
  const w = createWorld({ target: 'js', capacity: 8 });
  attachData(e, w);
  w.define.component('Move', { x: 'f32' });
  w.system('game', { rows: true, writes: ['Move'] }, (p, i) => p.x[i]++);
  const hot = e.hot = new NativeHot(e, root);
  for (const name of ['first', 'second']) {
    const file = resolve(root, name + '.mjs');
    writeFileSync(file, `export function install(e) {
      return e.data.system('${name}', { rows: true, writes: ['Move'] }, (p, i) => p.x[i]++);
    }`);
    await hot.loadModule(file);
  }
  const first = resolve(root, 'first.mjs');
  const other = resolve(root, 'throws.mjs');
  writeFileSync(other, 'export function install() { return { remove() { throw Error("late cleanup failed"); } }; }');
  await hot.loadModule(other);
  const log = t.mock.method(console, 'error', () => {});
  writeFileSync(first, 'export function install(e) { e.hot.close(); return { remove() { e.removed++; } }; }');
  await assert.rejects(hot.loadModule(first), /closed/);
  assert.equal(log.mock.calls[0].arguments[1].message, 'late cleanup failed');
  hot.close();
  assert.equal(e.removed, 1);
  assert.deepEqual(w.describe().systems.map(s => s.name), ['game']);
});

test('closing in a swap listener stops delivery to the remaining subscribers', async t => {
  const root = mkdtempSync(resolve(tmpdir(), '3dog-close-event-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hot = new NativeHot({ _runtime: {} }, root);
  const file = resolve(root, 'swap.mjs'), calls = [];
  writeFileSync(file, 'export function install() {}');
  hot.onSwap(() => { calls.push('close'); hot.close(); });
  hot.onSwap(() => calls.push('stale'));
  await hot._reloadSystemModule(file);
  assert.deepEqual(calls, ['close']);
});

test('hot sources reflect installed code across retries and same-process restarts', async t => {
  const root = mkdtempSync(resolve(tmpdir(), '3dog-sources-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, code) => writeFileSync(resolve(root, file), code);
  write('main.mjs', 'export const entry = true');
  trackSources(resolve(root, 'main.mjs'));
  await import(pathToFileURL(resolve(root, 'main.mjs')).href);
  const { e, call } = fixture(t, undefined, root);
  e._runtime = {};
  function restart() {
    e.hot?.close();
    e.hot = new NativeHot(e);
  }
  t.after(() => e.hot?.close());
  const reload = path => call('engine.reload', { kind: 'module', path });
  const status = async () => (await call('engine.status', { sources: true })).sources;
  await t.test('hot install rejects async replacements before removal and retires late handles from thenables', async t => {
    restart();
    e.active = 0;
    const file = 'async-stage.mjs';
    const sync = 'export function install(e) { e.active++; return { remove() { e.active--; } }; }';
    write(file, sync);
    await reload(file);
    write(file, 'export async function install(e) { e.active += 10; }');
    await assert.rejects(reload(file), /synchronous/);
    assert.equal(e.active, 1);
    assert.equal((await status()).status, 'changed');
    write(file, sync);
    await reload(file);
    assert.equal(e.active, 1);
    assert.equal((await status()).status, 'match');
    write(file, 'export function install(e) { return { then(done) { e.active++; done([{ remove() { e.active--; } }]); } }; }');
    await assert.rejects(reload(file), /synchronous/);
    assert.equal(e.active, 0);
    assert.equal((await status()).differences[0].reason, 'install-failed');
    write(file, "export function install() { return Promise.reject(Error('late error')); }");
    const log = t.mock.method(console, 'error', () => {});
    await assert.rejects(reload(file), /synchronous/);
    assert.equal(log.mock.calls[0].arguments[1].message, 'late error');
    write(file, "export function install(e) { return [{ remove() { e.cleaned = true; } }, Promise.reject(Error('late child'))]; }");
    await assert.rejects(reload(file), /synchronous/);
    assert.equal(log.mock.calls[1].arguments[1].message, 'late child');
    assert.equal(e.cleaned, true);
    log.mock.restore();
    write(file, sync);
    await reload(file);
    assert.equal(e.active, 1);
    assert.deepEqual((await status()).differences, [{ file, kind: 'module', reason: 'install-failed', action: 'restart' }]);
  });
  await t.test('cleanup failure does not repeat earlier handles or skip later ones', async () => {
    restart();
    const file = 'cleanup.mjs';
    e.removed = [];
    write(file, "export function install(e) { return [1,2,3].map(n => ({ remove(){ e.removed.push(n); if(n===2) throw Error('remove failed'); } })); }");
    await reload(file);
    write(file, "export function install() {}");
    await assert.rejects(reload(file), /remove failed/);
    await reload(file);
    assert.deepEqual(e.removed, [1, 2, 3]);
    assert.equal((await status()).differences[0].action, 'restart');
    write(file, 'export function install(e) { return { remove(){ e.hot.close(); } }; }');
    await reload(file);
    write(file, 'export function install(e) { e.afterClose = true; }');
    await assert.rejects(reload(file), /closed/);
    assert.equal(e.afterClose, undefined);
  });
  await t.test('async material factories track the installed material and preserve its revision on failure', async () => {
    restart();
    const file = 'async-look.mjs', path = resolve(root, file);
    e.scene = new Scene();
    e.make = () => new MeshBasicMaterial();
    write(file, 'export async function createMaterial(e) { return e.make(); }');
    const first = await e.hot.loadMaterial(path);
    const box = new Mesh(new BoxGeometry(), first);
    e.scene.add(box);
    const reloadLook = () => call('engine.reload', { kind: 'material', path });
    const result = await reloadLook();
    assert.equal(result.replaced, 1);
    assert.notEqual(box.material, first);
    const current = box.material;
    write(file, "export async function createMaterial() { throw Error('missing image'); }");
    await assert.rejects(e.hot.loadMaterial(path), /missing image/);
    await assert.rejects(reloadLook(), /missing image/);
    assert.equal(box.material, current);
    assert.equal((await status()).status, 'changed');
    write(file, 'export async function createMaterial(e) { return e.make(); }');
    assert.equal((await reloadLook()).version, 3);
    assert.equal((await status()).status, 'match');
    const started = Promise.withResolvers(), finish = Promise.withResolvers();
    const draft = new MeshBasicMaterial();
    let retired = 0;
    draft.addEventListener('dispose', () => retired++);
    e.make = () => { started.resolve(); return finish.promise; };
    const pending = e.hot.loadMaterial(path);
    try {
      await Promise.race([started.promise, pending]);
      e.make = () => new MeshBasicMaterial();
      box.material = await e.hot.loadMaterial(path);
    } finally { finish.resolve(draft); }
    await assert.rejects(pending, /superseded/);
    assert.equal(retired, 1);
    assert.equal((await reloadLook()).replaced, 1);
    delete e.scene;
    delete e.make;
  });
  await t.test('ESM cache cannot attest a stale system or material', async () => {
    for (const version of [1, 2]) {
      restart();
      write('stage.mjs', 'export function install(e) { e.version = ' + version + '; }');
      write('look.mjs', 'export function createMaterial() { return { version: ' + version + ' }; }');
      await reload('stage.mjs');
      const mat = await e.hot.loadMaterial(resolve(root, 'look.mjs'));
      assert.equal((await status()).status, 'match');
      assert.deepEqual([e.version, mat.version], [version, version]);
    }
  });
  await t.test('syntax errors are recoverable even across a restart', async () => {
    restart();
    write('syntax.mjs', 'export function install(');
    await assert.rejects(reload('syntax.mjs'));
    write('syntax.mjs', 'export function install() {}');
    await reload('syntax.mjs');
    assert.equal((await status()).status, 'match');
    restart();
    await reload('syntax.mjs');
    assert.equal((await status()).status, 'match');
  });
  await t.test('CommonJS cache needs a restart after an edit', async () => {
    restart();
    const original = 'exports.install = e => { e.cjs = 1; }';
    for (const file of ['legacy.cjs', 'legacy.js']) {
      write(file, original);
      await reload(file);
      assert.equal(e.cjs, 1);
      write(file, 'exports.install = e => { e.cjs = 2; }');
      try {
        await assert.rejects(reload(file), /restart/i);
        assert.equal((await status()).differences[0].action, 'restart');
      } finally { write(file, original); }
      await reload(file);
      assert.equal((await status()).status, 'match');
    }
  });
  await t.test('a slower first material import cannot replace a newer load', async () => {
    restart();
    write('gate.mjs', 'export const started = Promise.withResolvers(), finish = Promise.withResolvers();');
    const { started, finish } = await import(pathToFileURL(resolve(root, 'gate.mjs')).href);
    try {
      write('race.mjs', "import { started, finish } from './gate.mjs'; started.resolve(); await finish.promise; export function createMaterial() { return 1; }");
      const path = resolve(root, 'race.mjs');
      const first = e.hot.loadMaterial(path);
      await Promise.race([started.promise, first]);
      write('race.mjs', 'export function createMaterial() { return 2; }');
      assert.equal(await e.hot.loadMaterial(path), 2);
      finish.resolve();
      await assert.rejects(first, /superseded/);
      assert.equal((await status()).status, 'match');
    } finally { finish.resolve(); }
  });
  await t.test('alternate filename casing cannot duplicate a live module', async t => {
    restart();
    write('case.mjs', 'export function install(e) { e.active++; return { remove() { e.active--; } }; }');
    if (!existsSync(resolve(root, 'CASE.mjs'))) return t.skip('case-sensitive filesystem');
    e.active = 0;
    await reload('case.mjs');
    await reload('CASE.mjs');
    assert.equal(e.active, 1);
    assert.equal((await status()).hot.length, 1);
  });
  await t.test('a failed first install cannot be certified by a later retry', async () => {
    restart();
    write('side.mjs', "export function install(e) { e.sideEffect = true; throw Error('partial'); }");
    await assert.rejects(reload('side.mjs'), /partial/);
    assert.equal(e.sideEffect, true);
    const failure = [{ file: 'side.mjs', kind: 'module', reason: 'install-failed', action: 'restart' }];
    assert.deepEqual((await status()).differences, failure);
    write('side.mjs', 'export function install() {}');
    await reload('side.mjs');
    assert.deepEqual((await status()).differences, failure);
  });
  for (const saves of [true, false]) await t.test('data edits retain unrelated systems and values, saves=' + saves, async t => {
    restart();
    const w = createWorld({ target: 'js', capacity: 8 });
    const controller = new AbortController();
    t.after(() => controller.abort());
    Object.assign(e, { signal: controller.signal, describe: { add() {} }, _runtime: { sync: () => null },
      saves: saves ? { define() {}, _replace: new StateReplace(e) } : null });
    e.time.freeze = () => ({ remove() {} });
    attachData(e, w);
    w.define.component('Player', { hp: 'u32' });
    const hp = w.columns.Player.hp;
    const external = w.system('external', { rows: true, writes: ['Player'] }, (p, i) => p.hp[i]++);
    const file = 'motion.mjs';
    const code = (fields, tail = '') => write(file, `export function install(e) {
      e.data.define.component('Move', { ${fields} });
      const system = e.data.system('motion', { rows: true, writes: ['Move'] }, (p, i) => p.x[i]++);
      ${tail}
      return system;
    }`);
    const base = "x:'f32'", extra = base + ",y:'f32'";
    code(base);
    await reload(file);
    const id = w.spawn({ Player: { hp: 42 }, Move: { x: 17 } });
    const x = w.columns.Move.x;
    for (const fields of [extra, base, extra]) {
      code(fields);
      await reload(file);
      assert.equal(e.hot.lastSwap.kind, 'schema');
      assert.equal(w.columns.Move.x, x);
      assert.equal(w.columns.Player.hp, hp);
      assert.equal('y' in w.columns.Move, fields === extra);
      assert.equal((await status()).status, 'match');
    }
    assert.deepEqual([hp[id], x[id], w.columns.Move.y[id]], [42, 17, 0]);
    w.columns.Move.y[id] = 8;
    const slots = [w.spawn(), w.spawn(), w.spawn()];
    w.despawn(slots[2]);
    w.despawn(slots[0]);
    const mask = w.mask.slice();
    const snap = w.snapshot();
    for (const fields of [base, "x:'u8',y:'f32'"]) {
      code(fields);
      await assert.rejects(reload(file), /live column/);
      assert.deepEqual(w.snapshot(), snap);
    }
    code(extra + ",z:'f32'", "e.data.columns.Player.hp[0]=0; throw Error('broken edit');");
    await assert.rejects(reload(file), /broken edit/);
    assert.deepEqual(w.snapshot(), snap);
    assert.deepEqual(w.mask, mask);
    assert.equal(w.spawn(), slots[0]);
    assert.equal('z' in w.columns.Move, false);
    assert.equal(w.describe().systems.length, 2);
    await w.step(1/60);
    assert.deepEqual([hp[id], x[id]], [43, 18]);
    code(extra);
    await reload(file);
    assert.equal(w.describe().systems.length, 2);
    external.remove();
    await w.step(1/60);
    assert.deepEqual([hp[id], x[id]], [43, 19]);
    const saved = w.snapshot();
    const started = Promise.withResolvers(), finish = Promise.withResolvers();
    e._runtime.sync = () => { started.resolve(); return finish.promise; };
    code(extra + ",z:'f32'");
    const pending = reload(file);
    try { await Promise.race([started.promise, pending]); e.hot.close(); } finally { finish.resolve(); }
    await assert.rejects(pending, /closed/);
    assert.deepEqual(w.snapshot(), saved);
    assert.equal('z' in w.columns.Move, false);
    assert.equal(e.hot.lastSwap.kind, 'system');
  });
});

function offline(...args) {
  return spawnSync(process.execPath, [resolve(import.meta.dirname, '../bin/threedog-native.mjs'), ...args],
    { encoding: 'utf8', windowsHide: true, timeout: 10000 });
}

function schema(topic) {
  const p = offline('--schema', topic);
  assert.equal(p.status, 0, topic + ': ' + p.stderr);
  return JSON.parse(p.stdout);
}

test('offline discovery resolves dotted action keys directly and through the printed chain', () => {
  const chain = schema('chain');
  for (const [key, text] of Object.entries(chain)) if (key.includes('.')) {
    assert.equal(schema(key), text, key);
    assert.equal(schema('chain.' + key), text, key);
  }
  assert.equal(schema('world').call, 'world');
  assert.equal(schema('rpc.engine.step').name, 'engine.step');
  const local = schema('lighting.local');
  assert.match(local, /runGame setup.*new THREE\.PointLight.*engine\.scene\.add\(lamp\)/);
  assert.match(local, /new THREE\.SpotLight.*engine\.scene\.add\(spot, spot\.target\)/);
});

test('offline discovery points task queries and mistyped paths to usable Native commands', () => {
  for (const [args, hint] of [
    [['rpc.engine.steps'], /engine\.step\b/],
    [['capture.fram'], /capture\.frame\b/],
    [['services', 'state'], /--schema services\.state/],
    [['notACapability'], /tools how --browse/],
  ]) {
    const p = offline('--schema', ...args);
    assert.equal(p.status, 1, args.join(' '));
    assert.equal(p.stdout, '');
    assert.match(p.stderr, hint);
  }
  assert.match(offline('--help').stdout, /node \.threedog\/run\.mjs tools how /);
});

test('offline alternatives and runtime validation agree before dispatch, including defaults and zero values', async t => {
  const { e, reg, call, sent } = fixture(t);
  registerSceneMethods(reg, e, {});
  const origin = [0, 0, 0], orbit = { distance: 2, yawDeg: 0 }, capture = { distance: 2, outDir: 'views' };
  const methods = (await call('engine.capabilities', { detail: true })).methods;
  for (const [name, invalid, valid] of [
    ['engine.reload', [{ kind: 'module' }, { kind: 'material', path: '' }],
      [{}, { kind: 'assets', path: '' }, { kind: 'all' }, { kind: 'material', path: 'm.js' }, { kind: 'module', path: 's.js' }]],
    ['entity.project', [{}, { id: '' }], [{ point: origin }, { id: 'scene' }, { id: '', point: origin }]],
    ['camera.lookAt', [{}, { id: '' }], [{ target: origin }, { id: 'scene', target: origin }]],
    ['camera.orbit', [orbit], [{ ...orbit, target: origin }, { ...orbit, id: 'scene' }]],
    ['camera.captureOrbit', [capture], [{ ...capture, target: origin }, { ...capture, id: 'scene' }]],
    ['ui.click', [{}, { x: 0 }, { y: 0 }, { selector: '' }],
      [{ selector: '#go' }, { x: 0, y: 0 }, { selector: '', x: 0, y: 0 }, { selector: '#go', x: 0 }]],
    ['input.gamepad', [{ action: 'down', code: '' }, { action: 'up' }, { action: 'axis', axis: 0 }, { action: 'axis', value: 0 }],
      [{ action: 'connect' }, { action: 'disconnect' }, { action: 'up', code: 'A' }, { action: 'axis', axis: 0, value: 0 }]],
  ]) {
    const card = methods.find(m => m.name === name);
    assert.ok(card.anyOf?.length, name + ' must describe alternatives');
    assert.deepEqual(schema(name).anyOf, card.anyOf, name);
    // Replace only the handler so valid clicks and captures cannot reach a device.
    const probe = 'probe.' + name;
    let dispatched = 0;
    reg.register(probe, { ...card, handler(params) { dispatched++; return params; } });
    for (const params of invalid) {
      for (const method of [probe, name]) {
        await assert.rejects(call(method, params), err => err.kind === 'arg.missing' && err.message.includes(method));
      }
    }
    assert.equal(dispatched, 0);
    for (const params of valid) assert.deepEqual(await call(probe, params), params);
    assert.equal(dispatched, valid.length);
  }
  assert.deepEqual(sent, []);
  await call('input.gamepad', { action: 'axis', axis: 0, value: 0 });
  assert.deepEqual(sent, [{ type: 'padaxis', axis: 0, value: 0 }]);
  e.assets = { reload: async path => path === 'crate.glb' };
  e.dev.reloadAssets = packs => reloadAssets(e, packs);
  assert.match(schema('engine.reload').summary, /path.*reloaded:false/);
  for (const params of [undefined, { kind: 'assets', path: '' }, { kind: 'all' }]) {
    const result = await call('engine.reload', params);
    assert.equal(result.reloaded, false);
    assert.match(result.reason, /path/);
  }
  for (const path of ['unknown.glb', 'crate.glb']) {
    assert.deepEqual(await call('engine.reload', { path }), { reloaded: path === 'crate.glb', kind: 'assets', path });
  }
  reg.register('custom.open', { handler: params => params });
  assert.deepEqual(await call('custom.open', { kind: 'module' }), { kind: 'module' });
});

test('offline lookup of RPCs and local tools is unambiguous', () => {
  const index = schema('rpc');
  for (const method of ['engine.step', 'input.sequence', 'game.checkpoint', 'camera.captureOrbit', 'entity.checkPlacement', 'capture.pixel']) {
    const card = schema(method);
    assert.equal(card.name, method);
    assert.ok(card.summary && card.params);
    assert.ok(index[method.split('.')[0]].includes(method));
  }
  assert.match(schema('chain.input.sequence'), /--frames 2,6.*view\.2\.png.*view\.6\.png.*runFrames/);
  assert.match(schema('material.reflection'), /import \* as TSL from 'three\/tsl'/);
  for (const topic of ['checkSave', 'checkSkip', 'dev.step', 'audio']) assert.ok(schema(topic));
});
