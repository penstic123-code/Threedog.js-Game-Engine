#!/usr/bin/env node
// engine.js 的几处行为断言（WARP 上跑）：engine.draw 路径下灯池照常更新、time.freeze 停模拟、describe().camera 跟 engine.camera、
// world.evaluating 在没有 auto 系统时为 false；quality 只收 'auto' / 档名 / 对象、engine.draw 只读；换相机 / 场景通知画质管线；
// 画面时钟（Quality 的自动曝光读的环境时间 time.now('ambient')）跟着固定步走、冻结 still 时不动；engine.input 是 3.x 的 Input（define / push 能用）。
import '../src/register.js';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');
const { runFrames } = await import('../src/scripted.js');
const { createLightPool } = await import('../src/lightPool.js');

let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

// quality: false 曾被静默当成 auto（还打开了光追）：现在报错，指向 draw
let bad = null;
try { createEngine({ headless: true, warp: true, quality: false }); } catch (e) { bad = e; }
check(bad?.code === 'native-quality-option', `quality: false throws native-quality-option (got ${bad?.code ?? 'no error'})`);

const engine = createEngine({ tools: true, data: true, title: 'engine-draw', name: 'engine-draw', width: 128, height: 128, headless: true, warp: true, draw: (s, c) => engine.renderer.render(s, c) });
await engine.start();
try {
  check(engine.quality === null, 'draw given: no quality manager');
  check(engine.data.evaluating === false, 'data.evaluating false without auto systems');

  // the pool's real lights get intensity through the draw road
  const pool = createLightPool(engine.scene, { point: 1 });
  pool.add({ x: 0, y: 1, z: 0 }, { type: 'point', intensity: 10, distance: 8 });
  engine.camera.position.set(0, 1, 3);
  const t0 = performance.now();
  while (performance.now() - t0 < 4000 && !(pool.lights[0].intensity > 0)) await engine.dev.step(1 / 60);
  check(pool.lights[0].intensity > 0, 'engine.draw path: lightPool real light lit');

  // describe follows a replaced camera
  const cam2 = new THREE.PerspectiveCamera(50, 1, 0.1, 100); cam2.position.set(7, 8, 9);
  engine.camera = cam2;
  check(engine.describe('camera').camera.x === 7, 'describe().camera follows engine.camera');

  // engine.draw is fixed at createEngine
  let threw = null;
  try { engine.draw = () => {}; } catch (e) { threw = e; }
  check(threw instanceof TypeError, 'engine.draw is read-only');

  // swapping camera / scene tells the quality pipeline (a stand-in records the calls)
  const heard = [];
  engine.quality = { setCamera: c => heard.push(['camera', c]), _changeContent: s => heard.push(['content', s]), describe: () => ({}) };
  const cam3 = new THREE.PerspectiveCamera(60, 1, 0.1, 50);
  engine.camera = cam3;
  engine.scene = new THREE.Scene();
  check(heard[0]?.[0] === 'camera' && heard[0][1] === cam3 && heard[1]?.[0] === 'content' && heard[1][1] === engine.scene, `camera / scene swap reach the quality pipeline (${heard.map(h => h[0]).join(',')})`);
  engine.quality = null;
  engine.camera = cam2;

  // the picture's clock is the ambient time: dev.step(s) moves it by s, a scripted frame by one fixed step
  const ambient = () => engine.time.now('ambient');
  const c0 = ambient();
  await engine.dev.step(0.25);
  check(Math.abs(ambient() - c0 - 0.25) < 1e-9, `ambient time follows dev.step (moved ${(ambient() - c0).toFixed(4)})`);
  const before = ambient();
  await runFrames(engine, 3);
  check(Math.abs(ambient() - before - 3 / 60) < 1e-9, 'ambient time: scripted frames move it by fixedDt each');

  // engine.input is 3.x's Input: declare, simulate, read in the fixed step; contexts work
  engine.input.define('jumpTest', { keys: ['KeyJ'] });
  let pressedInFixed = 0;
  engine.input.simulate('jumpTest', true);
  await runFrames(engine, 2, { update: () => { if (engine.input.pressed('jumpTest')) pressedInFixed++; } });
  engine.input.simulate('jumpTest', false);
  check(pressedInFixed === 1, `input: a press counts once in the fixed step (${pressedInFixed})`);
  const menu = engine.input.push('menu');
  await runFrames(engine, 1);
  check(engine.input.contexts.at(-1) === 'menu' && !engine.input.down('moveForward'), 'input: push(context) works');
  menu.remove();

  // time.freeze stops the simulation; the picture's clock (ambient time) keeps moving unless { still: true }
  const h = engine.time.freeze('test');
  const tick = engine.time.tick, clockAtFreeze = ambient();
  await runFrames(engine, 5);
  check(engine.time.tick === tick, 'time.freeze: simulation does not advance');
  check(ambient() > clockAtFreeze, 'time.freeze: ambient time advances when not still');
  const hs = engine.time.freeze('still', { still: true });
  const clockAtStill = ambient();
  await runFrames(engine, 3);
  check(ambient() === clockAtStill, 'time.freeze({ still: true }): ambient time stands still');
  hs.remove();
  h.remove();
  await runFrames(engine, 5);
  check(engine.time.tick > tick, 'after unfreeze the simulation advances');
} finally { await engine.dispose(); }
process.exit(failed ? 1 : 0);
