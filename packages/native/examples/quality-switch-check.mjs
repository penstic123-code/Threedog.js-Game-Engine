#!/usr/bin/env node
// 运行时切换渲染路径与放大器（engine.js switchQuality）：改共享点 render.rayTracing / render.upscaler，窗口不出黑帧（drawReady 拖住），新 Quality 先 dispose 旧的再建；
// 失败：新的 dispose，按旧方法再建；玩家的点值不动（不替他改回），engine.describe().renderer.method.refused 说明要什么、跑什么、为什么，同一请求不再重试；
// 卡不支持的放大器：拆旧之前就拒绝。快速 A→B→A：每次切换开跑时现读点，最后落在 A；首次 prepare 途中的切换等它结束再拆。
// 用法：node examples/quality-switch-check.mjs [--rounds N]（来回切 N 轮，默认 2；浸泡用大 N）
import '../src/register.js';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');

const ri = process.argv.indexOf('--rounds'), N = ri > 0 ? +process.argv[ri + 1] : 2;
let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

const engine = createEngine({ tools: true, title: 'quality-switch', name: 'quality-switch', width: 256, height: 144, headless: true, lights: false, quality: { preset: 'high', log: false } });
await engine.start();
const ask = (name, v) => engine.mod.get(name).take({ owner: 'switch-check', layer: 'settings', set: v });
const frames = async n => { for (let i = 0; i < n; i++) await engine.dev.step(1 / 60); };
const settled = async () => { for (let i = 0; i < 400 && (engine.quality?.pending || !engine.quality?.prepared); i++) await engine.dev.step(1 / 60); };
const mem = () => { engine.renderer.readPixels(); const m = engine.renderer.frame.describe().memory; return { handles: m.handles, dlss: m.dlssViewports, fsr: m.fsr3Contexts }; };
try {
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(20, 20).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x888888 }));
  const box = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial({ color: 0xaa5533 }));
  box.position.y = 1; box.castShadow = true; ground.receiveShadow = true;
  const sun = new THREE.DirectionalLight(0xffffff, 3); sun.position.set(3, 10, 4); sun.castShadow = true;
  engine.scene.add(ground, box, sun);
  engine.camera.position.set(6, 4, 8); engine.camera.lookAt(0, 1, 0);
  await settled(); await frames(6);
  const q0 = engine.quality, backend = engine.renderer.backend;
  const rays = !!backend.raytracingSupported && backend.probeUpscale({ dlssRR: true }).dlssRR === true;
  check(q0.caps.path === 'raster', `default start is raster path (${q0.caps.path})`);
  console.log(`start: path ${q0.caps.path}, upscaler ${q0.upscaleMode ?? 'none'}, raysAvailable ${rays}`);

  // 1. rt off / on: a new Quality each time when rays are available, the old one disposed, the picture keeps drawing
  const seen = [];
  let h0 = null;
  for (let k = 0; k < N; k++) {
    for (const rt of [true, false]) {
      const before = engine.quality;
      ask('render.rayTracing', rt);
      await settled(); await frames(4);
      seen.push(engine.quality.caps.path);
      if (rays) {
        check(engine.quality !== before && before._disposed === true, `round ${k + 1} rt=${rt}: a new Quality, the old one disposed`);
        check(engine.quality.caps.path === (rt ? 'rays' : 'raster'), `round ${k + 1} rt=${rt}: path ${engine.quality.caps.path}`);
      } else {
        check(engine.quality === before && !before._disposed && engine.quality.caps.path === 'raster', `round ${k + 1} rt=${rt}: no ray hardware, stays raster without rebuild`);
      }
    }
    const m = mem();
    if (k === 1) h0 = m;
    if (k >= 2 && h0) check(m.handles <= h0.handles, `round ${k + 1}: handles ${m.handles} <= ${h0.handles}`);
  }
  // 2. the upscaler
  if (backend.probeUpscale({ fsr3: true }).fsr3 === true) {
    ask('render.rayTracing', false); await settled();
    ask('render.upscaler', 'fsr3'); await settled(); await frames(4);
    check(engine.quality.upscaleMode === 'fsr3', 'upscaler fsr3 asked: fsr3 runs');
    ask('render.upscaler', 'off'); await settled(); await frames(4);
    check(engine.quality.upscaleMode === null, 'upscaler off: none');
  }
  // Keep the actual method on auto so a rejected point also tests DLAA at HD.
  ask('render.rayTracing', false);
  ask('render.upscaler', 'auto'); await settled(); await frames(4);
  const live = engine.quality, base = live.res, ratio = live.upscaler?.ratio;
  if (live.upscaleMode === 'dlss' && base === 'native') {
    ask('render.upscaler', 'dlss'); await frames(2);
    check(live === engine.quality && live.res === 'quality' && live.upscaler.ratio === 1.5, 'explicit DLSS uses its own scale without a rebuild');
    ask('render.upscaler', 'auto'); await frames(2);
    check(live === engine.quality && live.res === base && live.upscaler.ratio === ratio, 'auto restores DLAA without a rebuild');
  }
  if (live.upscaler) {
    const a = engine.view.adaptive;
    a.on = true;
    a.steps = ['resolution'];
    check(engine.host.resolutionStep().down(), 'host takes a resolution notch');
    await frames(1);
    check(live.upscaler.ratio > ratio, 'lower resolution actually reaches the upscaler');
    a.on = false;
    check(!engine.host.resolutionStep().lowered(), 'the fixed preset immediately releases the host hold');
    await frames(2);
    check(live.res === base && live.upscaler.ratio === ratio, 'fixed preset restores full render scale');
    a.steps = null;
  }
  // 3. failure: keep the previous method and resolution, report the rejected point
  const prev = { path: engine.quality.caps.path, up: engine.quality.upscaleMode }, errs0 = engine.faults.describe().count;
  ask('render.upscaler', 'bogus');
  await settled(); await frames(4);
  check(engine.quality.caps.path === prev.path && engine.quality.upscaleMode === prev.up && engine.quality.prepared, `failed switch: the previous method runs again (${engine.quality.caps.path}, ${engine.quality.upscaleMode ?? 'none'})`);
  check(engine.mod.get('render.upscaler').value() === 'bogus', 'failed switch: the point keeps what the player asked');
  check(engine.quality === live && live.res === base && live.upscaler?.ratio === ratio, 'failed switch cannot resize the running picture');
  const method = engine.describe().renderer.method;
  check(method.refused?.asked.upscaler === 'bogus' && method.running.upscaler !== 'bogus' && /bogus/.test(method.refused.why), `describe says what was asked, what runs, why (${JSON.stringify(method)})`);
  const errsAfter = engine.faults.describe().count;
  await frames(30);
  check(engine.faults.describe().count === errsAfter, 'the refused request is not tried again every frame');
  const last = engine.faults.describe().last.filter(e => e.code === 'native-quality-switch');
  check(engine.faults.describe().count > errs0 && last.length > 0, `native-quality-switch told (${last[0]?.message?.slice(0, 90)})`);
  const px = engine.renderer.readPixels(); let lum = 0; for (let i = 0; i < px.length; i += 4) lum += px[i] + px[i + 1] + px[i + 2];
  check(lum > 0, 'the picture after the failed switch is not black');
  engine.mod.get('render.upscaler').release('switch-check'); await settled(); await frames(2);
  check(engine.describe().renderer.method.refused === null, 'the point back on a working value: nothing refused');

  // 4. A -> B -> A: every switch reads the points when it starts, so a request taken back before it ran builds nothing; one taken back while it runs ends on A
  ask('render.rayTracing', true); await settled(); await frames(3);   // A: the start's method (section 2 left ray tracing off)
  const a0 = engine.quality;
  ask('render.rayTracing', false); ask('render.rayTracing', true);
  await settled(); await frames(3);
  check(engine.quality === a0 && !a0._disposed, 'A, B, A in one breath: the running Quality is untouched');
  ask('render.rayTracing', false);
  await frames(1);   // the switch to B is running (or done)
  ask('render.rayTracing', true);
  await settled(); await frames(4);
  check(engine.quality.caps.path === (rays ? 'rays' : 'raster') && engine.quality.prepared && !engine.quality._disposed, `A, B (running), A: ends on ${engine.quality.caps.path}`);
  check(engine.describe().renderer.method.running.rt === rays, 'the method that runs is the one the points ask for');
  // on a card without ray hardware the ray request runs what already runs: no rebuild
  if (!rays) {
    const before = engine.quality;
    ask('render.rayTracing', false); await settled(); await frames(2);
    check(engine.quality === before, 'ray tracing asked on a card without it: the raster path that runs is kept');
  }

  // 5. a switch asked while the first prepare is in flight: it waits for it, then the new Quality is built, no half-torn one
  await engine.dispose();
  const e2 = createEngine({ tools: true, title: 'quality-switch-2', name: 'quality-switch-2', width: 256, height: 144, headless: true, lights: false, quality: { preset: 'high', log: false } });
  try {
    e2.scene.add(new THREE.Mesh(new THREE.PlaneGeometry(20, 20).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x888888 })), new THREE.AmbientLight(0xffffff, 1));
    e2.camera.position.set(6, 4, 8); e2.camera.lookAt(0, 0, 0);
    // the request lands inside the first prepare() call, before its first await: the switch queues while the preparation is in flight
    const { Quality } = await import('../src/quality.js');
    const prepare = Quality.prototype.prepare;
    let asked = false;
    Quality.prototype.prepare = function (...a) {
      if (!asked) {
        asked = true;
        Quality.prototype.prepare = prepare;
        if (rays) e2.mod.get('render.rayTracing').take({ owner: 'switch-check', layer: 'settings', set: true });
        else e2.mod.get('render.upscaler').take({ owner: 'switch-check', layer: 'settings', set: 'off' });
      }
      return prepare.apply(this, a);
    };
    const started = e2.start();
    await started;
    check(asked, 'the request was made inside the first prepare');
    for (let i = 0; i < 400 && (e2.quality?.pending || !e2.quality?.prepared); i++) await e2.dev.step(1 / 60);
    if (rays) {
      check(e2.quality.prepared && !e2.quality._disposed && e2.quality.caps.path === 'rays', `switch during the first prepare: a prepared ray Quality runs (${e2.quality.caps.path})`);
    } else {
      check(e2.quality.prepared && !e2.quality._disposed && e2.quality.upscaleMode === null, `switch during the first prepare: a prepared no-upscaler Quality runs (${e2.quality.upscaleMode ?? 'none'})`);
    }
    check(e2.faults.describe().last.every(e => e.code !== 'native-quality-switch'), 'no switch failure was told');
    await e2.dev.step(1 / 60);
  } finally { await e2.dispose(); }
} finally { if (engine.phase !== 'disposed') await engine.dispose(); }
process.exit(failed ? 1 : 0);
