#!/usr/bin/env node
// 光追与超分的回退链（quality.js resolveMethod）与设置行背后的点：要的值卡跑不了就沿链落到下一个（光追 → 光栅；DLSS → FSR 3 → 无），
// 点里仍是玩家要的值（不悄悄改），engine.describe().renderer.method 写 asked / running / fallbacks（要什么、跑什么、为什么）；
// 设置行读 engine._backend.methods：卡不支持的值带原因；设置里选一个值 = 点的 settings 层，运行时生效。
// 用法：node examples/quality-methods-check.mjs
import '../src/register.js';
const { createEngine } = await import('../src/engine.js');
const { resolveMethod, defaultRays } = await import('../src/quality.js');

let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };
for (const [vramMB, software, expected] of [[0,false,false],[2048,false,false],[4096,false,false],[5999,false,false],[6000,false,false],[8192,true,false],[8192,false,false],[24576,false,false]])
  check(defaultRays({ vramMB, software }) === expected, 'initial ray request for ' + vramMB + ' MB, software=' + software);
const J = JSON.stringify;

// 1. the chain, on cards made up from what the renderer reports (no GPU involved)
const card = (rayQuery, dlss, dlssRR, fsr3) => ({ info: { upscale: { dlss, dlssRR, fsr3 } }, backend: { adapter: 'test card', raytracingSupported: rayQuery } });
const R = (c, rt, upscaler) => { const r = resolveMethod(c, { rt, upscaler }); return { m: r.method, n: r.notes.map(x => `${x.point}:${x.asked}->${x.got}`) }; };
let r = R(card(true, true, true, true), true, 'fsr3');
check(r.m.rt === true && r.m.upscaler === 'auto' && r.n.join() === 'render.upscaler:fsr3->dlss-rr', `ray card, fsr3 asked: the ray path runs, the upscaler is Ray Reconstruction (${J(r)})`);
r = R(card(true, true, true, true), true, 'dlss');
check(r.m.rt === true && r.n.length === 0, `ray card, dlss asked: no step down (${J(r)})`);
r = R(card(false, true, false, true), true, 'dlss');
check(r.m.rt === false && r.m.upscaler === 'dlss' && r.n.join() === 'render.rayTracing:true->false', `no ray hardware: ray tracing falls to the raster path, DLSS stays (${J(r)})`);
r = R(card(true, true, false, true), true, 'auto');
check(r.m.rt === false && r.m.upscaler === 'dlss', `ray hardware but no Ray Reconstruction: raster path (${J(r)})`);
r = R(card(false, false, false, true), false, 'dlss');
check(r.m.upscaler === 'fsr3' && r.n.join() === 'render.upscaler:dlss->fsr3', `no DLSS: the next one in the chain, FSR 3 (${J(r)})`);
r = R(card(false, false, false, false), false, 'dlss');
check(r.m.upscaler === 'off' && r.n.join() === 'render.upscaler:dlss->off', `neither: none (${J(r)})`);
r = R(card(false, false, false, false), false, 'fsr3');
check(r.m.upscaler === 'off', `fsr3 on a card without it: none (${J(r)})`);
r = R(card(false, true, false, true), false, 'auto');
check(r.m.upscaler === 'dlss' && r.n.length === 0, `auto: the best the card has, no note (${J(r)})`);
r = R(card(false, false, false, false), false, 'off');
check(r.m.upscaler === 'off' && r.n.length === 0, 'off stays off');
let threw = null; try { R(card(false, false, false, false), false, 'bogus'); } catch (err) { threw = err.code; }
check(threw === 'native-quality-option', `an unknown upscaler name is a mistake, not a fallback (${threw})`);

// 2. an engine: what the menu offers, a pick on the settings layer, a stored choice the card cannot run
// Simulate only the memory report. The actual GPU and supported methods stay real.
const { native } = await import('../src/addon.js');
const adapter = native.queryAdapter;
const small = process.argv.includes('--small-vram');
if (small) native.queryAdapter = () => ({ ...adapter(), vramMB: 2048 });
const engine = createEngine({ tools: true, title: 'quality-methods', name: 'quality-methods', width: 192, height: 108, headless: true, quality: { preset: 'high', log: false } });
await engine.start();
const ask = (name, v) => engine.mod.get(name).take({ owner: 'methods-check', layer: 'settings', set: v });
const settled = async () => { for (let i = 0; i < 400 && (engine.quality?.pending || !engine.quality?.prepared); i++) await engine.dev.step(1 / 60); await engine.dev.step(1 / 60); };
try {
  await settled();
  const up = engine.mod.get('render.upscaler'), rt = engine.mod.get('render.rayTracing');
  const caps = engine.quality.caps;
  const initial = engine.describe().renderer.method;
  check(!rt.value() && initial.asked.rt === false && initial.running.rt === false && caps.path === 'raster',
    'high preset starts raster without requesting ray tracing');
  const backend = engine.renderer.backend;
  const rayState = backend.raytracingSupported ? caps.dlssRR : false;
  if (small) check(caps.path === 'raster' && caps.ceiling === 'low' && !rt.value(), 'small VRAM starts raster at low even when rays are supported');
  const asChoice = c => [c.value, c.available ?? (c.why ? false : true)];
  const offers = up.choices().map(asChoice), rtOffers = rt.choices().map(asChoice);
  check(J(rtOffers) === J([[false, true], [true, rayState]]), `the menu offers ray tracing as the card can run it (${J(rtOffers)})`);
  check(J(offers) === J([['auto', true], ['off', true], ['dlss', caps.dlss], ['fsr3', caps.fsr3]]), `the menu offers the upscalers the card has, the others with a reason (${J(offers)})`);
  check(up.choices().filter(c => c.why).every(c => /not available on/.test(c.why)), 'a value the card lacks says why');

  // a pick lands on the settings layer and runs
  ask('render.rayTracing', false); await settled();
  check(engine.quality.caps.path === 'raster' && engine.describe().renderer.method.running.rt === false, 'ray tracing off picked: the raster path runs');
  // a card that lost DLSS (the renderer reports it): the ask stays, the run falls to FSR 3 and says so
  const fsr = backend.probeUpscale({ fsr3: true }).fsr3;
  check(up.choices().map(asChoice).find(([v]) => v === 'fsr3')?.[1] === fsr, 'menu reflects an explicit probe even if opened while support was unknown');
  if (fsr === true) {
    // upscaleInfo is a detached snapshot. Substitute only the vendor response.
    const probe = backend.probeUpscale;
    backend.probeUpscale = req => ({ ...probe.call(backend, req), dlss: false, dlaa: false });
    try {
      ask('render.upscaler', 'dlss'); await settled();
      const m = engine.describe().renderer.method;
      check(up.value() === 'dlss', 'the point keeps what the player asked (dlss)');
      check(engine.quality.upscaleMode === 'fsr3' && m.running.upscaler === 'fsr3', `DLSS not available: FSR 3 runs (${engine.quality.upscaleMode})`);
      check(m.asked.upscaler === 'dlss' && m.fallbacks.length === 1 && m.fallbacks[0].asked === 'dlss' && m.fallbacks[0].got === 'fsr3' && /DLSS is not available/.test(m.fallbacks[0].why), `describe says asked dlss, running fsr3, why (${J(m.fallbacks)})`);
      check(m.refused === null && engine.faults.describe().last.every(e => e.code !== 'native-quality-switch'), 'a fallback is no refusal and tells no error');
      const before = engine.quality;
      ask('render.upscaler', 'fsr3'); await settled();
      check(engine.quality === before && engine.describe().renderer.method.fallbacks.length === 0, 'asking what already runs builds nothing and the note goes');
    } finally { delete backend.probeUpscale; }
  }
  up.release('methods-check'); rt.release('methods-check'); await settled();
  check(engine.describe().renderer.method.running.rt === (caps.path === 'rays'), 'the picks released: the game\'s own method runs again');
} finally { native.queryAdapter = adapter; await engine.dispose(); }
process.exit(failed ? 1 : 0);
