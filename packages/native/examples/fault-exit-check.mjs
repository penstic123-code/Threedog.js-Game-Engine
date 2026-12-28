#!/usr/bin/env node
// 帧内出错的统一出口（src/faults.js）：每一级故意出一次错，断言玩家看到的提示、errors.log、降级结果，以及画面没变黑（读像素）。
//   材质级   一个着色器 DXC 编不过 -> 只有那个材质换成替身并报名字，别的照画
//   资源级   损坏的模型文件（后台烘焙失败，core reportError）-> 提示 + 日志带文件名和错误码，其余画面照常；缺失的文件是带码的明确报错
//   帧级     逃出引擎 tick 的错（时钟的 catch）-> 提示 + 日志，游戏不停；连着出错 60 帧才停
//   致命     设备丢失（走时钟的 catch、走 render 两条路、建缓冲时）和持续出错 -> 提示、保存、循环停住、onFatal 被调，之后的 dispose 走完
// WARP 上跑，不需要真显卡。
import '../src/register.js';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const THREE = await import('three/webgpu');
const { vec3 } = await import('three/tsl');
const { createEngine } = await import('../src/engine.js');
const { native, tagNativeError } = await import('../src/addon.js');

let failed = false;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed = true; };
const quiet = [console.error, console.warn];
const hush = () => { console.error = console.warn = () => {}; };
const loud = () => { [console.error, console.warn] = quiet; };

const W = 96, H = 96;
/** the picture: how many pixels of a half differ from the background, and their mean brightness (a black or frozen half has none / ~0) */
function half(engine, right) {
  const px = engine.renderer.readPixels(), bg = [px[0], px[1], px[2]];
  let n = 0, sum = 0;
  for (let y = 0; y < H; y++) for (let x = right ? W / 2 : 0; x < (right ? W : W / 2); x++) {
    const i = (y * W + x) * 4, d = Math.abs(px[i] - bg[0]) + Math.abs(px[i + 1] - bg[1]) + Math.abs(px[i + 2] - bg[2]);
    if (d > 30) { n++; sum += px[i] + px[i + 1] + px[i + 2]; }
  }
  return { n, mean: n ? sum / n / 3 : 0 };
}
const steps = async (engine, n) => { for (let k = 0; k < n; k++) await engine.dev.step(1 / 60); };
const lines = file => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** an engine with two boxes (left good, right with `rightMaterial`), the toasts the player would see collected in `shown` */
async function make(rightMaterial, o = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'faults-'));
  const fatals = [];
  const engine = createEngine({ tools: true, state: { files: true }, title: 'fault-exit', name: 'fault-exit', width: W, height: H, headless: true, lights: false, warp: true, quality: 'low', saveDir: dir, onFatal: info => { fatals.push(info); }, ...o });
  await engine.start();
  const shown = [], getUi = engine.ui.get.bind(engine.ui);
  engine.ui.get = name => (name === 'toast' ? { show: t => shown.push(t) } : getUi(name));
  engine.scene.background = new THREE.Color(0x203040);
  engine.scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2));
  const left = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshBasicNodeMaterial({ color: 0x33aa55 })); left.position.x = -0.45;
  const right = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), rightMaterial ?? new THREE.MeshBasicNodeMaterial({ color: 0xcc5533 })); right.position.x = 0.45; right.name = 'right box';
  engine.scene.add(left, right);
  engine.camera.position.set(0, 0.3, 1.8); engine.camera.lookAt(0, 0, 0); engine.camera.updateMatrixWorld();
  return { engine, dir, file: join(dir, 'errors.log'), shown, fatals, left, right };
}

// ---- material: a shader DXC refuses ----
{
  const BAD = '0.4242';
  const bad = new THREE.MeshBasicNodeMaterial({ colorNode: vec3(0.4242, 0.1717, 0.9191) }); bad.name = 'broken paint';
  const t = await make();
  const createShader = native.createShader;
  try {
    await steps(t.engine, 4);
    const before = half(t.engine, true);
    check(before.n > 100, `before the failure the right box is drawn (${before.n} px)`);
    native.createShader = (code, ...a) => { if (String(code).includes(BAD)) throw tagNativeError(new Error('NativeBackend: DXC failed:\nerror: injected\n--- HLSL\n' + code)); return createShader(code, ...a); };
    t.right.material = bad;   // a program nobody compiled yet: it compiles, and fails, now
    hush(); await steps(t.engine, 4); loud();
    const f = t.engine.faults.describe(), e = lines(t.file).find(l => l.level === 'material');
    check(!!e && e.code === 'native-shader-failed', `log has a material entry with code (${e?.code})`);
    check(/broken paint/.test(e?.message ?? '') && /right box/.test(e?.message ?? ''), 'the entry names the material and the mesh');
    check(!/--- HLSL/.test(e?.message ?? ''), 'the long HLSL is not in the entry');
    check(t.shown.length === 1 && /stand-in|代替/.test(t.shown[0].text) && t.shown[0].kind === 'error', `the player is told once (${t.shown.map(s => s.text)})`);
    check(f.standIns.length === 1 && t.right.material.isMeshBasicNodeMaterial && t.right.material !== bad, 'the mesh now has the stand-in material');
    check(t.left.material.isMeshBasicNodeMaterial && !t.left.material.name.startsWith('stand-in'), 'the other mesh keeps its material');
    const l = half(t.engine, false), r = half(t.engine, true);
    check(r.n > 100 && r.mean > 40, `the right half is not black: the stand-in draws (${r.n} px, mean ${r.mean.toFixed(0)})`);
    check(l.n > 100 && l.mean > 40, `the left half is still drawn (${l.n} px, mean ${l.mean.toFixed(0)})`);
    check(!t.engine.faults.describe().stopped && t.fatals.length === 0, 'the game was not stopped');
  } finally { native.createShader = createShader; loud(); await t.engine.dispose(); }
}

// ---- resource: a missing file is a clear error; a corrupt one is reported through the exit ----
{
  const root = mkdtempSync(join(tmpdir(), 'faults-root-')); mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'assets', 'broken.glb'), Buffer.from('this is not a glb file at all'));
  const t = await make(null, { devRoot: root });
  try {
    let missing = null;
    try { await t.engine.assets.model('nothing-here'); } catch (e) { missing = e; }
    check(missing?.code === 'asset-not-found' && /nothing-here/.test(missing.message) && /manifest|assets/.test(missing.message), `a missing model is a coded error naming it (${missing?.code})`);
    hush();
    let corrupt = null;
    try { await t.engine.assets.model('broken'); } catch (e) { corrupt = e; }
    await t.engine.assets.settle();   // the bake worker has to be done before the engine goes: a corrupt file is the case that used to crash the next engine
    await steps(t.engine, 3); await sleep(100); await steps(t.engine, 2);
    loud();
    const e = lines(t.file).find(l => l.level === 'resource' && l.code !== 'asset-not-found');
    check(!!corrupt || !!e, `the corrupt model failed (${corrupt?.code ?? e?.code})`);
    check(!!e && /^asset-/.test(e.code) && /broken\.glb/.test(e.message), `through the exit: log has a resource entry naming the file (${e?.code}: ${e?.message?.slice(0, 80)})`);
    check(t.shown.some(s => /file|文件/.test(s.text)), `the player is told a file could not be read (${t.shown.map(s => s.text)})`);
    const l = half(t.engine, false), r = half(t.engine, true);
    check(l.n > 100 && r.n > 100 && l.mean > 40 && r.mean > 40, `the picture is still drawn (${l.n}/${r.n} px)`);
  } finally { loud(); await t.engine.dispose(); }
}

// ---- frame: an error that escapes the tick, through the clock's catch ----
{
  const t = await make(null);
  try {
    await steps(t.engine, 3);
    hush();
    t.engine.host.frames.request(() => { throw new Error('boom outside the tick'); });
    await sleep(80);
    loud();
    const e = lines(t.file).find(l => l.level === 'frame');
    check(!!e && /boom outside the tick/.test(e.message), 'log has the frame entry');
    check(t.shown.some(s => /picture|画面/.test(s.text)), 'the player is told');
    check(!t.engine.faults.describe().stopped && t.fatals.length === 0, 'one bad frame does not stop the game');
    await steps(t.engine, 2);
    const l = half(t.engine, false), r = half(t.engine, true);
    check(l.n > 100 && r.n > 100, `the picture is still drawn after it (${l.n}/${r.n} px)`);
  } finally { loud(); await t.engine.dispose(); }
}

// ---- fatal 1: device removed, found by the clock's catch (present / poll) ----
{
  const t = await make(null, { actions: true, threads: 0 });
  try {
    await steps(t.engine, 3);
    let live;
    const written = [];
    t.engine.events.on('save:written', slot => written.push(slot));
    hush();
    t.engine.host.frames.request(() => {
      t.engine._runtime.halted = false;
      t.engine._loop();
      t.engine.saves.save('manual');
      live = !!t.engine.saves._live;
      throw tagNativeError(new Error('NativeBackend: device-removed: DXGI_ERROR_DEVICE_HUNG'));
    });
    for (let i = 0; i < 100 && !t.fatals.length; i++) await sleep(20);
    loud();
    const e = lines(t.file).find(l => l.level === 'fatal');
    check(!!e && e.code === 'native-device-removed' && e.fix?.length > 20, `log has the fatal entry with code and fix (${e?.code})`);
    check(t.shown.some(s => /closes|退出/.test(s.text)), 'the player is told the game closes');
    check(!t.shown.some(s => /was saved|已保存/.test(s.text)), 'the first fatal toast never promises a successful write');
    check(live && written.join() === 'manual,auto', 'the live save and fatal autosave finish in order without another gameplay frame');
    check(!!t.engine.faults.describe().stopped && t.engine.dev.halted, 'the loop is stopped');
    check(t.fatals.length === 1 && t.fatals[0].code === 'native-device-removed', 'onFatal ran once');
    check(lines(t.file).some(l => l.final && l.saved === true) && existsSync(join(t.dir, 'auto.json')), 'the playthrough was saved before the game closed (final log line, auto slot on disk)');
  } finally { loud(); await t.engine.dispose(); }
}

// ---- fatal 2: device removed inside the draw (render), which core's soft step would swallow ----
{
  const t = await make(null);
  const beginPass = native.beginPass;
  try {
    await steps(t.engine, 3);
    native.beginPass = () => { throw tagNativeError(new Error('NativeBackend: device-removed: DXGI_ERROR_DEVICE_REMOVED')); };
    hush(); await steps(t.engine, 2); await sleep(100); loud();
    check(lines(t.file).some(l => l.level === 'fatal' && l.where === 'render' && l.code === 'native-device-removed'), 'a device lost in the draw reaches the exit');
    check(t.engine.faults.describe().stopped && t.fatals.length === 1, 'the loop stopped and onFatal ran once');
  } finally { native.beginPass = beginPass; loud(); await t.engine.dispose(); }
}

// ---- fatal 3: every draw throws for a while: stop instead of a frozen picture ----
{
  const t = await make(null);
  const beginPass = native.beginPass;
  try {
    await steps(t.engine, 3);
    native.beginPass = () => { throw new Error('createTexture failed (injected)'); };
    hush(); await steps(t.engine, 5); loud();
    check(lines(t.file).some(l => l.level === 'render') && t.shown.some(s => /picture|画面/.test(s.text)) && !t.engine.faults.describe().stopped, 'a few failing draws are told once, the game goes on');
    native.beginPass = beginPass;
    await steps(t.engine, 2);
    check(half(t.engine, true).n > 100, 'a good draw afterwards clears the count and the picture is back');
    native.beginPass = () => { throw new Error('createTexture failed (injected)'); };
    hush(); await steps(t.engine, 70); loud();
    const e = lines(t.file).find(l => l.level === 'fatal');
    // onFatal runs after the autosave of the playthrough, which is sliced over jobs: wait for it, do not race it
    for (let i = 0; i < 100 && !t.fatals.length; i++) await sleep(50);
    check(!!e && e.code === 'native-frame-failing' && t.engine.faults.describe().stopped && t.fatals.length === 1, `60 failing draws in a row stop the game (${e?.code})`);
  } finally { native.beginPass = beginPass; loud(); await t.engine.dispose(); }
}

// ---- fatal 4: a scripted run (check scripts, bin/run.mjs) stops at the frame the device was lost, with the fault's code, not at its next readPixels ----
{
  const { runFrames } = await import('../src/scripted.js');
  const t = await make(null);
  const beginPass = native.beginPass;
  try {
    await runFrames(t.engine, 3);
    native.beginPass = () => { throw tagNativeError(new Error('NativeBackend: device-removed: DXGI_ERROR_DEVICE_HUNG')); };
    hush();
    const err = await runFrames(t.engine, 30).then(() => null, e => e);
    loud();
    check(err?.code === 'native-device-removed' && /stopped at frame 0/.test(err.message), `runFrames throws the fault at once (${err?.code}: ${err?.message?.split('\n')[0]})`);
  } finally { native.beginPass = beginPass; loud(); await t.engine.dispose(); }
}

// ---- fatal 5: the device is lost while a new mesh's vertex buffer is made: the shutdown after it (onFatal's dispose) runs to the end ----
// three's Attributes keeps a half entry when the backend's create throws; its dispose then gave three's FinalizationRegistry an undefined token and threw (NativeRenderer _dropFailedAttributes)
{
  const t = await make(null);
  const createBuffer = native.createBuffer;
  try {
    await steps(t.engine, 3);
    t.engine.scene.add(new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshBasicNodeMaterial()));
    native.createBuffer = () => { throw tagNativeError(new Error('NativeBackend: device-removed: DXGI_ERROR_DEVICE_REMOVED (then: createBuffer failed)')); };
    hush(); await steps(t.engine, 2); await sleep(100); loud();
    check(t.fatals.length === 1 && t.fatals[0].code === 'native-device-removed', 'a device lost while a buffer is made reaches the exit');
  } finally { native.createBuffer = createBuffer; loud(); }
  const err = await t.engine.dispose().then(() => null, e => e);
  check(err === null, `the shutdown after it runs to the end (${err?.message ?? 'no error'})`);
}

process.exit(failed ? 1 : 0);
