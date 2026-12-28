#!/usr/bin/env node
// Verifies 3.x Engine on nativeHost: lifecycle, describe(), Seam 2 single-owner guards (shadows, post), and WebWorkerShim.
import '../src/register.js';
import assert from 'node:assert/strict';
import { isolateTestSession, tempProject } from './fixtures/tempProject.mjs';
isolateTestSession();
const devRoot = tempProject('threedog-host-');
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');

const engine = createEngine({ devRoot, saveDir: devRoot, autoExposure: true, tools: true, streaming: true, data: true, title: 'host-check', name: 'host-check', width: 128, height: 128, headless: true, lights: false, warp: true, quality: 'low' });
const centerRgb = () => {
  const px = engine.renderer.readPixels();
  const i = ((engine.height >> 1) * engine.width + (engine.width >> 1)) * 4;
  return [px[i], px[i + 1], px[i + 2]];
};

try {
  // 1. Engine + nativeHost lifecycle & describe()
  assert.equal(engine.phase, 'constructed');
  await engine.start();
  assert.equal(engine.phase, 'running');
  assert.equal(engine.ready, true);

  const d = engine.describe();
  assert.equal(d.renderer.backend, 'native-d3d12');
  assert.equal(d.renderer.requested, d.renderer.backend);
  assert.equal(d.renderer.compute, 'compute-shaders');
  assert.doesNotMatch(d.render.text, /game-supplied renderer/);
  const { env } = engine.dev.catalog('picture');
  assert.equal(env.backend, d.renderer.backend);
  assert.equal(env.renderer, 'NativeRenderer');
  assert.ok(typeof d.renderer.gpu === 'string' && d.renderer.gpu.length > 0, `expected non-empty gpu name, got ${JSON.stringify(d.renderer.gpu)}`);
  assert.equal(d.quality.levels.shadows, 'low');   // quality: 'low' is the preset the engine's graphics points start from
  assert.equal(d.data.entities, 0);

  // 2. Seam 2a: the removed engine.tier is gone, not read-only
  const hasFix = (e, code) => e.code === code && typeof e.fix === 'string' && e.fix.length > 0;
  assert.equal(engine.tier, undefined);
  assert.equal(engine.mod.has('tier'), false);

  // 3. Seam 2c: engine.gfx.shadows is core's own on native too (the sun policy gives a casting game sun its cascades, render/shadows.js); only the master switch is the engine's point Quality reads
  assert.equal(typeof engine.gfx.shadows.enabled, 'boolean');
  const sun = new THREE.DirectionalLight(0xffffff, 3);
  sun.position.set(2, 4, 3);
  sun.castShadow = true;
  engine.scene.add(sun);
  engine.gfx.shadows.enabled = false;   // the master switch is the engine's point, the same as in the browser (examples/quality-shadows-check.mjs checks the picture)
  assert.equal(engine.gfx.shadows.enabled, false);
  engine.gfx.shadows.enabled = true;
  assert.equal(typeof engine.gfx.shadows.sunBox, 'undefined', 'the sky has no shadow box to ask for any more');
  const boxHandle = engine.gfx.shadows.add({ kind: 'box', light: sun, extent: 10 });
  assert.equal(typeof boxHandle?.set, 'function');
  assert.equal(typeof boxHandle?.remove, 'function');
  assert.equal(sun.shadow.camera.right, 10);
  assert.equal(sun.shadow.camera.left, -10);
  boxHandle.set({ extent: 12 });
  assert.equal(sun.shadow.camera.right, 12);
  boxHandle.remove();

  const prevMapSize = sun.shadow.mapSize.x;
  engine.gfx.shadows.setMapSize(sun, 512);
  assert.equal(sun.shadow.mapSize.x, 512, 'setMapSize is core\'s: the light\'s size changes');
  engine.gfx.shadows.setMapSize(sun, prevMapSize);

  // adaptive quality runs on this host, but the picture's size is the upscaler's render preset (Quality.resolutionStep), never the renderer's pixel ratio
  assert.equal(engine.host.canAdaptResolution(), false);
  engine.view.adaptive.on = true;
  const scale0 = engine.renderer.getPixelRatio();
  const { adapt } = await import('../../engine/core/scene/adaptive.js');
  const a = engine.view.adaptive, resolutionStep = engine.host.resolutionStep;
  let level = 0, frame = 0;
  const changes = [];
  engine.host.resolutionStep = () => ({
    lowered: () => level > 0,
    down() { if (level === 2) return false; level++; changes.push(frame); return true; },
    up() { level--; changes.push(frame); },
  });
  a.steps = ['resolution'];
  const feed = (cpu, gpu, n = 180) => {
    for (let i=0;i<n;i++,frame++) adapt(engine, 1/60, Math.max(cpu,gpu ?? 0), false, gpu);
  };
  feed(40, 3); feed(40, null);
  assert.equal(level,0,'CPU overload and absent timestamps preserve resolution');
  feed(3,40);
  assert.equal(level,2);
  for (let k=0;k<8;k++) { feed(3,4,30); feed(3,40,30); }
  assert.equal(level,2);
  feed(3,4,960);
  assert.equal(level,0);
  assert.equal(changes.length,4);
  assert.ok(changes.slice(1).every((x,i)=>x-changes[i]>=59));
  console.log('adaptive CPU, GPU, recovery and boundary crossings',changes);
  a.steps = null;
  engine.host.resolutionStep = resolutionStep;
  for (let i = 0; i < 400; i++) engine._adapt(1 / 60, 100, false, 100);   // 100 ms frames for 6.7 s: overload, past the grace time
  assert.equal(engine.renderer.getPixelRatio(), scale0, 'the renderer pixel ratio is never moved on a host that sizes its own picture');
  assert.equal(engine.describe().render.scale.hostSizesPicture, true);
  assert.equal(engine.describe().render.scale.adaptive, true, 'the controller runs: it lowers the other steps');
  if (engine.quality.describe().levels.resolutionNotches > 0) assert.match(engine.dev.budget.notice() ?? '', /resolution preset/, 'the resolution notches the host took are in the notice');
  const rs = engine.host.resolutionStep();
  assert.ok(rs && typeof rs.down === 'function' && typeof rs.up === 'function', 'the host gives core its own resolution step');
  assert.equal(rs.down(), !!engine.quality.upscaler && engine.quality.res !== 'performance', 'a step down exists only with an upscaler that has a coarser preset');
  while (rs.lowered()) rs.up();
  assert.equal(engine.quality.describe().levels.resolutionNotches, 0);
  engine.view.adaptive.on = false;

  const budgetHandle = engine.gfx.shadows.add({ kind: 'budget', light: sun, every: 2 });
  assert.equal(typeof budgetHandle?.set, 'function');
  assert.equal(typeof budgetHandle?.remove, 'function');
  budgetHandle.set({ every: 1 });
  budgetHandle.remove();

  const cascadesHandle = engine.gfx.shadows.add({ kind: 'cascades', light: sun, count: 2 });
  assert.equal(typeof cascadesHandle?.set, 'function');
  assert.equal(typeof cascadesHandle?.remove, 'function');
  cascadesHandle.set({ maxFar: 80 });
  cascadesHandle.remove();

  // 4. Seam 2b: engine.gfx.post conflicts + role-held AO + valid ldr splicing + renderOnce()
  assert.throws(() => { engine.gfx.post.antialias = true; }, e => hasFix(e, 'native-post-conflict'));
  // the method string reads like the browser's: 'taa' while the upscaler runs, 'fxaa' without; writing another valid method records preference instead of throwing
  const aaNow = engine.gfx.post.antialias;
  assert.ok(aaNow === 'taa' || aaNow === 'fxaa', `antialias reads a method, got ${aaNow}`);
  assert.equal(aaNow, engine.quality?.upscaleMode ? 'taa' : 'fxaa');
  engine.gfx.post.antialias = aaNow;
  const altAA = 'off';
  engine.gfx.post.antialias = altAA;
  assert.equal(engine.gfx.post._aaPreferred, altAA, 'post.antialias records preferred method instead of throwing');
  if (aaNow === 'taa') assert.ok(engine.gfx.post._aaHeld, 'temporal upscaler holds the preference');
  else {
    assert.equal(engine.gfx.post.antialias, 'off');
    assert.equal(engine.gfx.post._aaHeld, null);
  }
  engine.gfx.post.antialias = aaNow;
  assert.throws(() => engine.gfx.post.add({ name: 'badScene', slot: 'scene', node: c => c }), e => hasFix(e, 'native-post-conflict'));
  // postBuffers defaults to on-demand true, so needsBuffers effects are accepted seamlessly
  const bufFx = engine.gfx.post.add({ name: 'okBuf', slot: 'hdr', needsBuffers: ['normal'], node: c => c });
  assert.ok(bufFx && bufFx.name === 'okBuf', 'needsBuffers post effect mounts cleanly with default on-demand postBuffers');
  bufFx.remove();

  // role-driven effects have no chain node here: Quality reads their params (aoSource / exposureSource). AO is held only where the ray GI already carries it (this is tier low, the raster path)
  const aoFx = engine.gfx.post.add({ name: 'gameAO', slot: 'hdr', about: { acts: 'ao' }, node: c => c });
  assert.equal(engine.quality.caps.path === 'rays', !aoFx.enabled, 'gameAO is held off exactly where the ray GI carries the occlusion');
  if (aoFx.enabled) {   // the raster path: the built-in 'ao' off and the game's own ao-role effect on, aoSource reads the game's params (found by role, as the exposure source is)
    const stockAo = engine.gfx.post.get('ao'), wasOn = stockAo?.enabled;
    if (stockAo) stockAo.enabled = false;
    aoFx.params.radius = 0.77;
    assert.equal(engine.quality.aoSource()?.radius, 0.77, "aoSource gives the game's ao effect params while the built-in ao is off");
    if (stockAo) stockAo.enabled = wasOn;
  }
  aoFx.remove();
  const warns = [];
  const warn = console.warn; console.warn = (...a) => { warns.push(a.join(' ')); };
  const stock = engine.gfx.post.get('autoExposure');
  assert.ok(stock, 'the engine adds its autoExposure effect on native too: it is the one entry for exposure');
  stock.enabled = false;   // Quality reads the first enabled exposure effect
  const exFx = engine.gfx.post.add({ name: 'gameExposure', slot: 'hdr', about: { acts: 'exposure' }, params: { key: 0.18, min: 0.5, max: 2 }, node: c => c });
  const src = engine.quality.exposureSource();
  console.warn = warn;
  assert.ok(exFx.enabled && !warns.some(w => w.includes('held off')), 'an exposure-role effect is on, not held off');
  assert.ok(src && src.min === 0.5 && src.max === 2, 'Quality reads the effect params: ' + src?.min + ' ' + src?.max);
  exFx.remove();
  assert.equal(engine.quality.exposureSource(), null, 'every exposure effect off: Quality pins exposure to 1');
  stock.enabled = true;
  assert.ok(engine.quality.exposureSource(), 'the stock effect on again: Quality meters');

  engine.scene.background = new THREE.Color(0x808080);
  const box = new THREE.Mesh(new THREE.BoxGeometry(1.5, 1.5, 1.5), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.4 }));
  engine.scene.add(box, new THREE.HemisphereLight(0xffffff, 0xaaaaaa, 2));
  engine.camera.position.set(0, 0.5, 3);
  engine.camera.lookAt(0, 0, 0);
  engine.camera.updateMatrixWorld();

  await engine.dev.step(1 / 60);
  await engine.dev.step(1 / 60);
  const [r0, g0, b0] = centerRgb();
  assert.ok(r0 > 20 && g0 > 20 && b0 > 20, `expected bright baseline pixel, got [${r0}, ${g0}, ${b0}]`);

  const fx = engine.gfx.post.add({
    name: 'greenTint',
    slot: 'ldr',
    params: { g: 0.2 },
    node: (c, { tsl: T, p }) => T.vec4(c.r.mul(0), c.g.mul(p.g), c.b.mul(0), c.a),
  });
  engine.gfx.renderOnce();
  const [r1, g1, b1] = centerRgb();
  assert.ok(r1 === 0 && b1 === 0 && g1 > 0, `expected green-only pixel, got [${r1}, ${g1}, ${b1}]`);

  fx.set({ g: 1.0 });
  engine.gfx.renderOnce();
  const [r2, g2, b2] = centerRgb();
  assert.ok(r2 === 0 && b2 === 0 && g2 > g1, `expected brighter green after live uniform set (${g1} -> ${g2}), got [${r2}, ${g2}, ${b2}]`);

  fx.remove();
  engine.gfx.renderOnce();
  const [r3, g3, b3] = centerRgb();
  assert.ok(r3 > 0 && b3 > 0 && g3 > 0, `expected restored pixel after fx.remove(), got [${r3}, ${g3}, ${b3}]`);

  // 5. WebWorkerShim: pureLane round-trip, ArrayBuffer transfer, and onerror fallback
  const t0 = performance.now();
  const pureLane = engine.threads.pureLane();
  const pureFn = engine.threads.pure((rec, dt) => { rec.v += dt; return rec.v * 2; }, 'host-check');
  pureLane.broadcast({ def: 'k', src: pureFn.src, label: 'host-check' }, 'def:k');
  const pureOut = await pureLane.run({ call: 'k', items: [[{ v: 1 }, 0.5], [{ v: 10 }, 1]] });
  assert.ok(pureLane.size >= 1, `expected >= 1 worker in pureLane, got ${pureLane.size}`);
  assert.equal(pureOut[0].args[0].v, 1.5);
  assert.equal(pureOut[1].value, 22);
  assert.ok(performance.now() - t0 < 5000, 'pureLane round-trip took >= 5000ms');

  const serveUrl = new URL('../../engine/core/threads/threadServe.js', import.meta.url).href;
  const xferUrl = new URL('data:text/javascript,' + encodeURIComponent(
    `import { serve } from ${JSON.stringify(serveUrl)}; serve(m => ({ len: m.buf.byteLength, sum: m.buf.reduce((a, b) => a + b, 0) }));`,
  ));
  const xferLane = engine.threads.lane({ create: () => new Worker(xferUrl, { type: 'module' }), local: () => m => ({ len: m.buf.byteLength, sum: 0 }) });
  const buf = new Uint8Array(64).fill(3);
  const xferOut = await xferLane.run({ buf }, [buf.buffer]);
  assert.equal(buf.byteLength, 0, 'transferred buffer should be detached on main thread');
  assert.equal(xferOut.len, 64);
  assert.equal(xferOut.sum, 192);

  const crashLane = engine.threads.lane({
    create: () => new Worker(new URL('data:text/javascript,throw new Error("boom")')),
    local: () => x => x * 3,
  });
  const crashOut = await crashLane.run(7);
  assert.equal(crashOut, 21);
  assert.equal(crashLane.size, 0);

  console.log(`[native-host-check] ok (${d.renderer.gpu})`);
} finally {
  await engine.dispose();
}
process.exit(0);
