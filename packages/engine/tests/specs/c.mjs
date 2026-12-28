// Batch 3, group C specs (same format as the other files here).
// Covers budget, shadow options, HLOD, scenario option hooks, settings menu freezing gameplay, startup time (numbers only).
// For detailed performance comparison see node packages/tools/perf.mjs and docs/testing/perf.md.
// hlod switches by the render camera (core/assets/assetLod.js viewDistance), so its specs move the camera: window.look(x, z) puts it 40 m up and 10 m back from the spot, looking at it
const installLook = () => { window.look = (x, z) => { engine.camera.position.set(x, 40, z + 10); engine.camera.lookAt(x, 0, z); engine.camera.updateMatrixWorld(); }; };

import { readFileSync, readdirSync, statSync } from 'node:fs';
const src = f => readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');
const walk = d => readdirSync(new URL(`../../${d}`, import.meta.url)).flatMap(n => { const f = `${d}/${n}`; return statSync(new URL(`../../${f}`, import.meta.url)).isDirectory() ? walk(f) : f.endsWith('.js') ? [f] : []; });

export const specs = [
  {
    name: '性能预算（小城示例）',
    url: '/tests/city/index.html',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const off = engine.dev.budget.report();
        engine.dev.budget.enable({ drawCalls: 1 });
        engine.dev.step(0.1);
        const on = engine.dev.budget.report(), desc = engine.describe().perf.budget;
        engine.dev.budget.enable({});   // no limits given = nothing is checked
        engine.dev.step(0.1);
        const none = engine.dev.budget.report();
        const metric = engine.dev.budget.metric('crates', () => 99, { limit: 10 });
        const custom = engine.dev.budget.report().over.map(o => o.category);
        metric.remove(); engine.dev.budget.disable(); engine.dev._unhalt();
        return { off, on, desc: !!desc, none, custom };
      });
      check('report() is null when budget is off', r.off === null);
      check('drawCalls over limit and the top consumers are listed', r.on && !r.on.ok && r.on.over[0].category === 'drawCalls' && r.on.over[0].top.length > 0, JSON.stringify(r.on));
      check('describe().perf.budget has a report', r.desc);
      check('categories without a limit are not checked', r.none?.ok === true, JSON.stringify(r.none));
      check('module custom category metric takes effect', r.custom.includes('crates'), r.custom.join(','));
    },
  },
  {
    name: '阴影：budget 控制重画频率，阴影值是 three.js 的（小城示例，引擎太阳是级联；box 在游戏自己的灯上，见 shadow-box）',
    url: '/tests/city/index.html',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const R = engine.renderer, orig = R.render.bind(R), sun = engine.gfx.lights.sun, sh = sun.shadow;
        // the engine sun has cascades: the maps that redraw are the cascade stand-in lights', and the sun's own flags only carry the budget to them
        const drawing = () => engine.gfx.shadows.csm.lights.some(l => l.shadow.autoUpdate || l.shadow.needsUpdate);
        // counted once per engine frame: a post pass that draws the scene again (ao on a higher tier, e.g. on the GPU) calls render twice
        let n = 0, frame = 0, counted = -1;
        const step = () => { frame++; engine.dev.step(1 / 60); };
        R.render = (...a) => { if (drawing() && counted !== frame) { n++; counted = frame; } return orig(...a); };
        const def = { auto: sh.autoUpdate };
        const budget = engine.gfx.shadows.add({ kind: 'budget', light: sun, every: 4 }); sh.bias = -0.001;
        step();   // first frame (budget() requests one update)
        n = 0;
        for (let i = 0; i < 8; i++) step();
        const every4 = n, bias = sh.bias;
        budget.set({ every: 1 }); sh.bias = def.bias;
        n = 0;
        for (let i = 0; i < 4; i++) step();
        const every1 = n;
        budget.remove();
        R.render = orig; engine.dev._unhalt();
        return { def, every4, every1, bias, back: sh.autoUpdate };
      });
      check('the placeholder sun updates every frame', r.def.auto, JSON.stringify(r.def));
      check('every: 4 updates twice in 8 frames', r.every4 === 2, r.every4);
      check('bias is a three.js value the engine leaves alone', r.bias === -0.001, r.bias);
      check('every: 1 updates every frame, remove() gives autoUpdate back', r.every1 === 4 && r.back, r.every1);
    },
  },
  {
    name: '阴影：renderer.shadowMap.type 是 three.js 的值，换类型后受预算的灯下一帧就重建贴图',
    url: '/tests/city/index.html',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const sm = engine.renderer.shadowMap, T = __threedogThree, sun = engine.gfx.lights.sun, out = { def: sm.type === T.PCFShadowMap };
        const budget = engine.gfx.shadows.add({ kind: 'budget', light: sun, every: 50 });
        engine.dev.step(1 / 60); engine.dev.step(1 / 60);
        // the engine sun has cascades: the maps live on the cascade stand-in lights, the sun's own shadow.map is never drawn
        const maps = () => engine.gfx.shadows.csm.lights.map(l => l.shadow.map);
        const before = maps();
        sm.type = T.BasicShadowMap;
        engine.dev.step(1 / 60);   // renders with the new type without throwing
        const after = maps();
        out.rebuilt = before.length > 0 && before.every(Boolean) && after.every((m, i) => m && m !== before[i]);   // three rebuilds only the maps it draws that frame: the budget must draw every cascade
        sm.type = T.PCFShadowMap;
        budget.remove(); engine.dev.step(1 / 60);
        engine.dev._unhalt();
        return out;
      });
      check('default is pcf', r.def);
      check('a filter switch under a budget redraws at once, so the map is rebuilt for the new filter', r.rebuilt);
    },
  },
  {
    name: 'HLOD：远处合并成代理（C 组测试页街区）',
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      await ev(installLook);
      const r = await ev(async () => {
        const h = engine.gfx.hlod;
        await new Promise(res => { const t = () => (h.cells.length && !engine.jobs.pending ? res() : setTimeout(t, 50)); t(); });
        engine.dev.halt();
        // the fewest of three frames per view: the shadow map is redrawn every third frame here, and a count that lands on it holds the shadow draws too
        const calls = () => { let n = Infinity; for (let i = 0; i < 3; i++) { engine.dev.step(0.5); n = Math.min(n, engine.renderer.info.render.drawCalls); } return n; };
        look(0, 0); const near = calls();
        const nearVisible = engine.level.root.getObjectByName('b_3_3').visible;
        look(400, 400); const far = calls();
        const farState = { orig: engine.level.root.getObjectByName('b_3_3').layers.test(engine.camera.layers), allFar: h.cells.every(c => c.far), proxies: h.cells.reduce((n, c) => n + c.proxy.length, 0) };
        look(0, 0); const back = calls();
        const lod = engine.level.root.getObjectByName('b_0_0_LOD1').visible;
        // straight above the block, 500 m up: far by the camera, though no horizontal distance separates them; a 10° lens there sees it as 94 m: near
        const cam = engine.camera, cell = h.cells.find(c => c.originals.includes(engine.level.root.getObjectByName('b_3_3'))), fov = cam.fov;
        cam.position.set(cell.center.x, 500, cell.center.z); cam.lookAt(cell.center.x, 0, cell.center.z - 0.01); cam.updateMatrixWorld();
        h.update(); const above = cell.far;
        cam.fov = 10; cam.updateProjectionMatrix(); h.update(); const zoomed = cell.far;
        cam.fov = fov; cam.updateProjectionMatrix(); look(0, 0); h.update();
        engine.dev._unhalt();
        return { near, far, back, nearVisible, ...farState, cells: h.cells.length, lod, above, zoomed, d: engine.describe().hlod };
      });
      check('merged cells were built', r.cells > 0 && r.proxies > 0, JSON.stringify(r));
      check('camera moved 400 m away: everything switches to proxies, originals hidden', r.allFar && !r.orig, JSON.stringify(r));
      check(`draw calls drop clearly (near ${r.near} → far ${r.far})`, r.far < r.near * 0.5, `near ${r.near} → far ${r.far}`);
      check('originals visible again after moving back', r.back === r.near && r.nearVisible, `back ${r.back}`);
      check('_LOD1 nodes are hidden normally', r.lod === false);
      check('describe().hlod', r.d?.cells === r.cells, JSON.stringify(r.d));
      check('500 m straight above a cell it is far (the render camera decides, not the horizontal distance)', r.above === true, JSON.stringify(r));
      check('the same spot through a 10° lens looks near, so the originals come back', r.zoomed === false, JSON.stringify(r));
    },
  },
  {
    name: '现场参数钩子（calendar.timeOfDay、weather）与设置菜单冻结玩法',
    url: '/tests/perf/index.html?mode=city',
    async run({ page, check, ev, frames }) {
      const r = await ev(() => {
        const cal = engine._modules.get('calendar'), w = engine._modules.get('weather');
        cal.applyState(engine, { time: '18:30' }); const clock = engine.calendar.clock;
        engine.calendar.timeOfDay = 0.3; const exact = { tod: engine.calendar.timeOfDay, clock: engine.calendar.clock };
        cal.applyState(engine, { time: '0.25' }); const t = engine.calendar.timeOfDay;
        w.applyState(engine, { weather: 'rain' });
        return { clock, exact, t, weather: engine.weather.name, rain: engine.weather.current.rain, auto: engine.weather.auto };
      });
      check('time 18:30 → calendar.clock', r.clock === '18:30', r.clock);
      check('time 0.25 (text from the URL) → calendar.timeOfDay', r.t === 0.25, r.t);
      check('timeOfDay 0.3 reads back exactly and shows 07:12 (no float drift to 07:11)', r.exact.tod === 0.3 && r.exact.clock === '07:12', JSON.stringify(r.exact));
      check('weather rain applies immediately and turns off auto weather', r.weather === 'rain' && r.rain > 0.5 && !r.auto, JSON.stringify(r));
      await page.mouse.click(640, 360);
      await ev(() => engine.ui.open('settings')); await frames(2);
      // frozen: frame hooks still run, fixed steps (engine.time.now('real')) do not
      const frozen = await ev(async () => { const t = engine.time.now('real'), f = engine.time.frozen; await __t.frames(15); return { f, same: engine.time.now('real') === t }; });
      check('freezeWorld: gameplay frozen and time stopped while the menu is open', frozen.f && frozen.same, JSON.stringify(frozen));
      await ev(() => engine.ui.close('settings')); await frames(2);
      check('unfrozen after the menu closes', await ev(async () => { const t = engine.time.now('real'); await __t.until(() => engine.time.now('real') > t, 10000).catch(() => {}); return !engine.time.frozen && engine.time.now('real') > t; }));
    },
  },
  {
    name: '天空修饰层（天气层 + 游戏层相乘，互不覆盖）',
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine._modules.get('weather').applyState(engine, { weather: 'rain' }); engine.dev.step(0.1);
        // weather writes its multipliers on the effect layer of the picture points; a game's mul on top multiplies, it does not overwrite
        const P = n => engine.mod.get(n), wOf = n => P(n).holders().find(h => h.owner === 'weatherDraw')?.value;
        const w = { tint: wOf('sky.tint')?.amount };
        return { w, grey: engine.weather.current.grey, noModify: !('modify' in engine.gfx.sky) };
      });
      check('the weather holds the sky.tint point at its grey amount', Math.abs(r.w.tint - r.grey) < 1e-6, JSON.stringify(r));
      // guard: the old sky-only mechanism is gone, its name throws and points at engine.mod (one entry for shared quantities)
      check('engine.mod is the one way to change sky light: the sky has no modify()', r.noModify, JSON.stringify(r));
    },
  },
  {
    name: '[guard] pause menu: freeze stops gameplay time, ambient uTime (wind / water / clouds) keeps moving; freeze({ still: true }) stops it too',
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      const r = await ev(() => {
        const U = engine.gfx.uniforms.uTime, at = () => [engine.time.now('real'), U.value];
        const h = engine.time.freeze('menu'); const [e0, u0] = at(); engine.dev.step(0.5); const [e1, u1] = at(); h.remove();
        const s = engine.time.freeze('photo', { still: true }); const [, u2] = at(); engine.dev.step(0.5); const [, u3] = at(); s.remove();
        return { gameplay: e1 - e0, ambient: u1 - u0, still: u3 - u2 };
      });
      check('frozen: real time stays, uTime advances by the stepped time', r.gameplay === 0 && Math.abs(r.ambient - 0.5) < 0.02, JSON.stringify(r));
      check('freeze({ still: true }): uTime stops too', r.still === 0, JSON.stringify(r));
    },
  },
  {
    name: 'X：钩子出错隔离（错误分级：游戏回调出错冻结玩法、帧钩子照跑）、按键刚按下照常清空',
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const logs = [], orig = console.error; console.error = (...a) => logs.push(String(a[0]));   // expected errors must not count as console errors
        let after = 0;
        const bad1 = engine.onFrame(() => { throw new Error('坏 onFrame'); });
        const bad2 = engine.onFixed(() => { throw new Error('坏 onFixed'); });
        const good = engine.onFrame(() => { after++; });
        engine.input.justPressed.add('KeyE');
        engine.dev.step(0.2);
        const cleared = !engine.input.justPressed.has('KeyE');
        engine.dev.step(0.2);
        bad1.remove(); bad2.remove(); good.remove();
        console.error = orig; engine.dev._unhalt();
        return { after, cleared, reports: logs.length, error: engine.dev.error, frozen: engine.time.frozen };
      });
      check('onFrame after a bad hook still runs', r.after >= 6, JSON.stringify(r));
      check('input.endFrame still runs (just-pressed keys are cleared)', r.cleared, JSON.stringify(r));
      check('an error from the same hook is reported once (two bad hooks → 2 reports)', r.reports === 2, JSON.stringify(r));
      check('game callback error in test mode: engine.dev.error records it, gameplay frozen', /onFixed/.test(r.error?.where) && r.frozen, JSON.stringify(r));
    },
  },
  {
    name: 'X：HLOD 远处隐藏原件，射线照样打得到',
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      await ev(installLook);
      const r = await ev(async () => {
        const h = engine.gfx.hlod;
        await new Promise(res => { const t = () => (h.cells.length && !engine.jobs.pending ? res() : setTimeout(t, 50)); t(); });
        engine.dev.halt();
        const b = engine.level.root.getObjectByName('b_3_3');
        const down = () => engine.rays.cast([b.position.x, 200, b.position.z], [0, -1, 0])?.object?.name ?? null;
        look(0, 0); engine.dev.step(0.5); const near = down();
        look(400, 400); engine.dev.step(0.5); const far = down(), hidden = !b.layers.test(engine.camera.layers) && b.visible;
        look(0, 0); engine.dev.step(0.5);
        engine.dev._unhalt();
        return { near, far, hidden };
      });
      check('ray hits the original when near', r.near === 'b_3_3', JSON.stringify(r));
      check('ray still hits the original when it is hidden far away (proxy shown)', r.hidden && r.far === 'b_3_3', JSON.stringify(r));
    },
  },
  {
    name: "[guard] HLOD: the game's own visible wins (hidden near stays hidden after far -> near; hidden while far stays hidden; no ray hit)",
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      await ev(installLook);
      const r = await ev(async () => {
        const h = engine.gfx.hlod;
        await new Promise(res => { const t = () => (h.cells.length && !engine.jobs.pending ? res() : setTimeout(t, 50)); t(); });
        engine.dev.halt();
        const a = engine.level.root.getObjectByName('b_3_3'), b = engine.level.root.getObjectByName('b_2_2');
        const down = o => engine.rays.cast([o.position.x, 200, o.position.z], [0, -1, 0])?.object?.name ?? null;
        look(0, 0); engine.dev.step(0.5);
        a.visible = false;                                   // the game hides a building while near (burnt down)
        look(400, 400); engine.dev.step(0.5);
        b.visible = false;                                   // another one hidden while far
        const farRayB = down(b);
        look(0, 0); engine.dev.step(0.5);
        const out = { aNear: a.visible, bNear: b.visible, farRayB };
        a.visible = true; b.visible = true; engine.dev.step(0.5);
        out.shownAgain = a.visible && b.visible;
        engine.dev._unhalt();
        return out;
      });
      check('a building the game hid near stays hidden after a far -> near switch', r.aNear === false, JSON.stringify(r));
      check('a building the game hid while far stays hidden when near, and rays miss it while far', r.bNear === false && r.farRayB !== 'b_2_2', JSON.stringify(r));
      check('showing them again works', r.shownAgain, JSON.stringify(r));
    },
  },
  {
    name: '[guard] HLOD: unloading the module takes its proxies out and gives the far originals back',
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      await ev(installLook);
      const r = await ev(async () => {
        const h = engine.gfx.hlod;
        await new Promise(res => { const t = () => (h.cells.length && !engine.jobs.pending ? res() : setTimeout(t, 50)); t(); });
        engine.dev.halt();
        look(400, 400); engine.dev.step(0.5);
        const c = h.cells.find(x => x.far), m = c?.originals[0], drawn = () => m?.layers.isEnabled(0);
        const out = { far: !!c, drawnFar: drawn(), proxy: !!c?.proxy[0]?.parent };
        engine._unuse('hlod', true);
        out.drawnAfter = drawn(); out.proxyAfter = !!c?.proxy[0]?.parent?.parent;
        engine.dev._unhalt();
        return out;
      });
      check('a far original is off the drawn layer and its proxy is in the scene before', r.far && r.drawnFar === false && r.proxy, JSON.stringify(r));
      check('after unloading it is drawn again and the proxy is gone', r.drawnAfter === true && r.proxyAfter === false, JSON.stringify(r));
    },
  },
  {
    name: 'X：烘焙读回保留材质设置、射线登记随几何体释放',
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { THREE, toGLB } = threedogTest;
        const mat = new THREE.MeshLambertMaterial({ color: 0x808080, flatShading: true, transparent: true, opacity: 0.5, side: THREE.DoubleSide, emissive: 0x332211 });
        mat.userData.purpose = 'prop';
        const buf = await toGLB(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat));
        const url = URL.createObjectURL(new Blob([buf], { type: 'model/gltf-binary' })) + '#x.glb';
        const m = (await engine.assets.model(url)).getObjectByProperty('isMesh', true).material;
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat); engine.add(mesh);
        engine.rays.addStatic(mesh); const had = engine.rays.statics.has(mesh);
        mesh.geometry.dispose(); const gone = !engine.rays.statics.has(mesh); mesh.removeFromParent();
        return { purpose: m.userData.purpose, flat: m.flatShading, tr: m.transparent, op: m.opacity, side: m.side === THREE.DoubleSide,
          em: m.emissive?.getHex(), want: new THREE.Color(0x332211).getHex(), had, gone };
      });
      check('rebuilt as recorded, keeping purpose / flatShading / transparent / opacity / side / emissive', r.purpose === 'prop' && r.flat && r.tr && r.op === 0.5 && r.side && r.em === r.want, JSON.stringify(r));
      check('ray registration is removed automatically after geometry dispose', r.had && r.gone, JSON.stringify(r));
    },
  },
  {
    name: 'X：确定性（step 下 jobs 做完、stream 同步挂上、engine.random 可复现、冻结）',
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        let n = 0; engine.jobs.add(function* () { for (let i = 0; i < 200; i++) { n++; yield; } });
        engine.dev.step(1 / 30); const jobsDone = n === 200 && engine.jobs.pending === 0;
        const h = engine.stream.add({ position: [engine.view.focus.x + 2, 0, engine.view.focus.z], build: () => new threedogTest.THREE.Object3D() });
        engine.dev.step(1 / 30); const stream = { built: h.built, ready: engine.stream.ready, inScene: !!h.object?.parent }; h.remove();
        const seq = () => { engine.random.setSeed(5); return [1, 2, 3].map(() => engine.random.next()); };
        const same = JSON.stringify(seq()) === JSON.stringify(seq());
        engine.random.setSeed(9); engine.random.next(); const saved = engine.saves.collect();
        const a = engine.random.next(); engine.saves.apply(saved); const b = engine.random.next();
        const auto = () => { engine.random.setSeed(7); engine.weather.set('clear', { seconds: 0.01 }); engine.weather.auto = true; engine.dev.step(0.1); return engine.weather.name; };
        const w1 = auto(), w2 = auto(); engine.weather.auto = false;
        engine.time.freeze('xtest'); const t0 = engine.time.now('real'), c0 = engine.time.now('calendar'); engine.dev.step(1);
        const frozen = engine.time.now('real') === t0 && engine.time.now('calendar') === c0; engine.mod.get('freeze').release('xtest');
        engine.dev._unhalt();
        return { jobsDone, stream, same, resume: a === b, w1, w2, frozen };
      });
      check('generator jobs in step ignore real time and finish in one frame', r.jobsDone, JSON.stringify(r));
      check('stream sync build: built, ready and in the scene when step returns', r.stream.built && r.stream.ready && r.stream.inScene, JSON.stringify(r.stream));
      check('engine.random: same seed gives same sequence; continues the sequence after load', r.same && r.resume, JSON.stringify(r));
      check('auto weather uses engine.random (same seed, same result)', r.w1 === r.w2, JSON.stringify(r));
      check('elapsed and time.now("calendar") both stop while frozen', r.frozen, JSON.stringify(r));
    },
  },
  {
    name: 'X：读档（玩中的函数定时随快速读档去掉、vars 往返）、阴影开关、手柄键、显示名',
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        let fired = 0; engine.time.after(10, () => fired++);
        const d = engine.saves.collect(); d.parts.time.channels.calendar = engine.time.now('calendar') - 1000;
        engine.saves.apply(d); engine.dev.step(5); const early = fired; engine.dev.step(6); const late = fired;
        engine.vars.set('xKeep'); engine.vars.change('xCount', 3);
        engine.saves.apply(engine.saves.collect());
        const varsOk = engine.vars.get('xKeep') === true && (engine.vars.get('xCount') ?? 0) === 3;
        const L = new threedogTest.THREE.PointLight(); L.castShadow = false; engine.add(L);
        engine.mod('shadows.enabled', { owner: 'ctest', set: false }).remove();   // off, then the handle gives the switch back
        const shadows = { game: L.castShadow, sun: engine.gfx.lights.sun.castShadow }; engine.remove(L);
        engine.input.bind('xPad', ['KeyZ', 'PadY']);
        const pad = { custom: engine.input.keysOf('xPad').includes('PadY'), noPhoto: !engine.input.keysOf('photo').length || engine.input.keysOf('photo').every(k => !k.startsWith('Pad') || k === 'PadRB') };
        engine._modules.get('weather').applyState(engine, { weather: 'rain' });
        const d2 = engine.describe(), label = d2.weather.label, text = engine.describe.text();
        engine.dev._unhalt();
        return { early, late, varsOk, shadows, pad, label, textHas: text.includes('Weather: rain'), isDay: engine.gfx.sky.isDay === engine.gfx.sky.daylight > 0 };
      });
      // a function timer made in play belongs to the playthrough (time.after → session scope): a quick load removes it, so it never fires.
      // That a boot-time one comes back with its own delay is session-scope.mjs 'fn timer quick load'
      check('a function timer made in play is gone after a quick load (apply)', r.early === 0 && r.late === 0, JSON.stringify(r));
      check('vars: apply(collect()) keeps flags and counters', r.varsOk, JSON.stringify(r));
      check('shadows.enabled off then back on: lights the game turned off stay off, the sun is restored', r.shadows.game === false && r.shadows.sun === true, JSON.stringify(r.shadows));
      check('gamepad buttons go in the bound key list; the engine adds no pad key to photo', r.pad.custom && r.pad.noPhoto, JSON.stringify(r.pad));
      check('weather display name comes from the string table (describe label); describeText is developer English and names the id', r.label === '雨' && r.textHas, JSON.stringify(r));
      check('sky.isDay agrees with daylight', r.isDay);
    },
  },
  {
    name: 'startup time (numbers are only reported, no threshold)',
    url: '/',
    async run({ check, ev, page }) {
      for (const [name, url] of [['open world', '/'], ['city', '/tests/city/index.html']]) {
        if (url !== '/') { await page.goto(page.url().replace(/\/[^/]*$/, url)); await page.waitForFunction(() => window.engine?.ready, null, { timeout: 60000 }); }
        const s = await ev(() => engine.dev.startup);
        check(`${name}: open to playable ${s?.totalMs} ms (start to playable ${s?.startMs} ms, first-screen chunks ${s?.modules.terrain?.ready ?? '—'} ms)`, !!s);
      }
    },
  },
  {
    name: 'D2 世界模型走 engine.jobs：budgetShare 极小时一帧的 jobs 只建一个模型，engine.dev.step 一帧排空',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(() => {
        let src = null; engine.scene.traverse(o => { if (o.isMesh && !o.isInstancedMesh && !o.isSkinnedMesh && !Array.isArray(o.material)) src ??= o; });
        const W = engine.world, p = engine.players.local.character.position, N = 12, halted = engine.dev.halted;
        // a material the renderer has drawn: nothing to ready, so one build is one job step
        const h = W.define('d2job', { present: { distance: 40, build: () => new src.constructor(src.geometry, src.material) } });
        for (let i = 0; i < N; i++) W.add({ id: 'd2j' + i, kind: 'd2job', position: { x: p.x + (i % 4) * 2, y: 0, z: p.z + 2 + (i / 4 | 0) * 2 } }, { save: false });
        const built = () => { let n = 0; for (let i = 0; i < N; i++) if (W.view('d2j' + i)) n++; return n; };
        const share = [engine.jobs.budgetShare, engine.jobs.loadingShare]; engine.jobs.budgetShare = engine.jobs.loadingShare = 1e-9;   // both: the loading share applies while a live save holds the queue wide
        W._v.refresh();   // the per-frame decision (views.frame): it queues; the public world.refresh() builds on the spot
        const afterRefresh = built();
        // the browser clamps performance.now (100 us or coarser), so a tiny budget can see several steps in one clamped instant: a clock that moves 1 ms per read
        // makes the budget exactly the one step jobs always allow
        const realNow = performance.now; let t = realNow.call(performance); performance.now = () => (t += 1);
        let maxPerRun = 0, runs = 0;
        try { for (let b = built(); b < N && runs < 200; runs++) { engine.jobs.run(); const now = built(); maxPerRun = Math.max(maxPerRun, now - b); b = now; } }   // one real-time frame's jobs phase each
        finally { performance.now = realNow; }
        const allByRuns = built();
        [engine.jobs.budgetShare, engine.jobs.loadingShare] = share;
        // the same again, stepped: one dev.step drains the queue
        for (let i = 0; i < N; i++) W.remove('d2j' + i);
        for (let i = 0; i < N; i++) W.add({ id: 'd2k' + i, kind: 'd2job', position: { x: p.x + (i % 4) * 2, y: 0, z: p.z - 2 - (i / 4 | 0) * 2 } }, { save: false });
        engine.dev.halt(); engine.dev.step(1 / 60, { render: false });
        let stepped = 0; for (let i = 0; i < N; i++) if (W.view('d2k' + i)) stepped++;
        for (let i = 0; i < N; i++) W.remove('d2k' + i);
        h.remove(); engine.dev._unhalt();
        return { halted, afterRefresh, maxPerRun, runs, allByRuns, stepped, N };
      });
      const J = JSON.stringify(r);
      check('the page runs the real-time loop (the budget is the real-time one)', r.halted === false, J);
      check('the per-frame decision only queues: no model is built outside a jobs step', r.afterRefresh === 0, J);
      check('with the smallest budget a frame\'s jobs build at most one model, and all arrive', r.maxPerRun === 1 && r.allByRuns === r.N, J);
      check('one engine.dev.step builds them all', r.stepped === r.N, J);
    },
  },
  {
    name: 'D2 世界模型异步 build：结果到了以后挂场景那一步也在 jobs 里（计入每帧预算）',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        let src = null; engine.scene.traverse(o => { if (o.isMesh && !o.isInstancedMesh && !o.isSkinnedMesh && !Array.isArray(o.material)) src ??= o; });
        const W = engine.world, p = engine.players.local.character.position, halted = engine.dev.halted;
        let calls = 0;
        const h = W.define('d2async', { present: { distance: 40, build: () => { calls++; return Promise.resolve().then(() => new src.constructor(src.geometry, src.material)); } } });
        W.add({ id: 'd2a', kind: 'd2async', position: { x: p.x + 2, y: 0, z: p.z + 2 } }, { save: false });
        const share = [engine.jobs.budgetShare, engine.jobs.loadingShare]; engine.jobs.budgetShare = engine.jobs.loadingShare = 1e-9;   // both: the loading share applies while a live save holds the queue wide
        W.refresh();
        for (let i = 0; i < 200 && !calls; i++) engine.jobs.run();
        for (let i = 0; i < 20; i++) await null;   // microtasks only: the result arrives, no frame runs in between
        const arrivedViewed = !!W.view('d2a'), queued = engine.jobs.pending;
        for (let i = 0; i < 200 && !W.view('d2a'); i++) engine.jobs.run();
        const attached = !!W.view('d2a');
        [engine.jobs.budgetShare, engine.jobs.loadingShare] = share;
        W.remove('d2a'); h.remove();
        return { halted, calls, arrivedViewed, queued, attached };
      });
      const J = JSON.stringify(r);
      check('the page runs the real-time loop', r.halted === false && r.calls === 1, J);
      check('the arrived result waits for its jobs step (not attached in the promise callback)', r.arrivedViewed === false && r.queued >= 1, J);
      check('a later jobs step attaches it', r.attached, J);
    },
  },
  {
    name: 'engine.jobs cost: a step that declares work later in the frame (the sky environment prefilter) spends that much of the budget, so the steps behind it wait for the next frame',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(() => {
        const J = engine.jobs, halted = engine.dev.halted;
        // a clock that moves 0.01 ms per read: the budget (a few ms) is many reads, so only the declared cost can end the run early. Each run here is not a frame:
        // _lastRun 0 keeps it out of the measured frame interval (the budget would shrink to the fake clock's 0.01 ms between runs)
        const realNow = performance.now; let t = realNow.call(performance); performance.now = () => (t += 0.01);
        const run = () => { J._lastRun = 0; J.run(); };
        const round = cost => {
          let grant = 0, rows = 0, stop = false;
          // priorities above anything the page queues: these two run first, in this order
          J.add(() => { grant++; }, { priority: 1e9, cost });
          J.add(function* rowsJob() { while (!stop) { rows++; yield; } }, { priority: 1e9 - 1 });
          run(); const first = { grant, rows };
          run(); const second = rows - first.rows;
          stop = true; run();
          return { first, second };
        };
        let big, none, fn;
        try { big = round(1e6); none = round(0); fn = round(() => Infinity); } finally { performance.now = realNow; }
        return { halted, big, none, fn, budget: J.frameMs };
      });
      const S = JSON.stringify(r);
      check('the page runs the real-time loop (the budget is the real-time one)', r.halted === false, S);
      check('a cost over the budget: the costed step runs and nothing behind it runs in that frame', r.big.first.grant === 1 && r.big.first.rows === 0, S);
      check('the next frame runs the waiting steps under its own budget', r.big.second > 1, S);
      check('cost 0: the steps behind it run in the same frame', r.none.first.grant === 1 && r.none.first.rows > 1, S);
      check('a cost function is read at the step (Infinity: the rest of the frame)', r.fn.first.grant === 1 && r.fn.first.rows === 0, S);
    },
  },

  {
    // D2 设计测试 1、2：流式条目按自己声明的大小决定加载距离（占画面固定份额），档位只改这个距离，不改大小
    name: 'D2 流式条目的加载距离按大小：R=1500 时 2 m 半径的条目 300 m 外不建、30 m 的建；low 档距离是 high 档的 0.6 倍',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const S = engine.stream, p = engine.players.local.character.position, T = __threedogThree;
        const R0 = S.radius, Q = engine.gfx.quality, q0 = Q.preset;
        S.radius = 1500;
        const ent = (radius, d) => S.add({ position: [p.x + d, 0, p.z], radius, build: () => new T.Object3D() });
        const settle = async () => { for (let i = 0; i < 4; i++) { engine.dev.step(0.05); await new Promise(r => setTimeout(r, 0)); } };
        const hs = { small: ent(2, 300), big: ent(30, 300), mid: ent(2, 170), none: S.add({ position: [p.x + 900, 0, p.z], build: () => new T.Object3D() }), declared: S.add({ position: [p.x + 300, 0, p.z], radius: 2, distance: 400, build: () => new T.Object3D() }) };
        const read = () => Object.fromEntries(Object.entries(hs).map(([k, h]) => [k, h.built]));
        Q.preset = 'high'; await settle(); const high = read();
        Q.preset = 'low'; await settle(); const low = read();
        for (const h of Object.values(hs)) h.remove();
        Q.preset = q0; S.radius = R0;
        return { high, low };
      });
      const J = JSON.stringify(r);
      check('high: 2 m entry beyond its distance (214 m) is not built, 30 m one is, an entry that declares no size builds to R', r.high.small === false && r.high.big === true && r.high.none === true, J);
      check('an entry\'s own distance wins over the size rule', r.high.declared === true, J);
      check('high: 2 m entry at 170 m is built', r.high.mid === true, J);
      check('low: the same 2 m entry at 170 m is past its 0.6 x distance (129 m); big and unsized builds are unchanged', r.low.mid === false && r.low.big === true && r.low.none === true, J);
    },
  },
  {
    // D2 设计测试 18（M9）：近处模拟半径不再读 present 的距离，也不随档位
    name: 'D2 模拟半径与画面距离脱钩：只写了 present.distance 的种类，近处模拟半径 = world.radius',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(() => {
        const W = engine.world, T = __threedogThree, p = engine.players.local.character.position;
        const near = new Set();
        const h = W.define('d2sim', { present: { distance: 400, build: () => new T.Object3D() }, simulate: { near: rec => { near.add(rec.id); } } });
        W.add({ id: 'd2s-in', kind: 'd2sim', position: { x: p.x + W.radius - 10, y: 0, z: p.z } }, { save: false });
        W.add({ id: 'd2s-out', kind: 'd2sim', position: { x: p.x + W.radius + 40, y: 0, z: p.z } }, { save: false });
        engine.dev.halt(); engine.dev.step(1 / 30, { render: false }); const n1 = [...near].sort().join();
        const sim = W._s.radius('d2sim', W._s.sims.get('d2sim'));
        const q0 = engine.gfx.quality.preset; engine.gfx.quality.preset = 'low'; const simLow = W._s.radius('d2sim', W._s.sims.get('d2sim'));
        engine.gfx.quality.preset = q0; W.remove('d2s-in'); W.remove('d2s-out'); h.remove(); engine.dev._unhalt();
        return { sim, simLow, world: W.radius, n1 };
      });
      const J = JSON.stringify(r);
      check('the near simulation radius is world.radius, not the 400 m present distance', r.sim === r.world && r.n1 === 'd2s-in', J);
      check('the tier does not change it', r.simLow === r.world, J);
    },
  },
  {
    // D2 设计测试 3（第 5a 步范围：成员表和格子标记；替身画出来由 hlod 认领，第 5b 步）：带 standIn 的流式条目按固定替身距离加载，远处只有成员表里的一格替身
    name: 'D2 带替身的流式条目：300 m 处没建（先证明同场景无替身的条目建得出来），格子标视距内；走近后建好，成员 resident 由 pending 变 built',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const S = engine.stream, T = __threedogThree, p = engine.players.local.character.position, R0 = S.radius, step = async () => { for (let i = 0; i < 4; i++) { engine.dev.step(0.05); await new Promise(r => setTimeout(r, 0)); } };
        S.radius = 1500;
        const base = S.standIns.size;   // the world's props are members too (props have a far version): count only what this test adds
        const at = d => [p.x + d, 0, p.z + 5000];   // far from the player so only the sources this test adds count
        const mk = (d, extra) => S.add({ position: at(d), radius: 30, build: () => new T.Object3D(), ...extra });
        const ctl = mk(0, {});   // no standIn: builds out to the view range, so the scenario can build something
        const far = mk(300, { standIn: { model: 'x' } }), mid = mk(200, { standIn: { model: 'x' } });
        const src = S.addSource(at(0), { radius: 2000 });
        await step();
        const T0 = S.standIns, cellOf = h => T0.cells.get(S.cellKey(h.x, h.z))?.state;
        const out = { ctl: ctl.built, far: far.built, mid: mid.built, farRes: far.standIn.member.resident(), farCell: cellOf(far), members: T0.size - base };
        src.remove();
        const near = S.addSource(at(300), { radius: 2000 });
        await step();
        out.nearBuilt = far.built; out.nearRes = far.standIn.member.resident();
        near.remove(); for (const h of [ctl, far, mid]) h.remove(); S.radius = R0;
        out.membersAfter = T0.size - base;
        return out;
      });
      const J = JSON.stringify(r);
      check('the scenario works: an entry with no standIn, sized 30 m, builds', r.ctl === true, J);
      check('a standIn entry 200 m away (inside near 160 m x 1.1 + the cell diagonal) is built', r.mid === true, J);
      check('300 m away it is not built, its member says pending and its cell is marked for stand-ins (view)', r.far === false && r.farRes === 'pending' && r.farCell === 'view', J);
      check('with a source close by it builds and the member says built', r.nearBuilt === true && r.nearRes === 'built', J);
      check('three members while registered, none after remove()', r.members === 2 && r.membersAfter === 0, J);
    },
  },
  {
    // D2 设计测试 4（F B4 原场景，第 5a 步范围）：R = 1500，带替身的房子在 1000 m 处，全模没建；它所在的格子在成员表里，视距内，没有整片空洞靠替身顶着
    name: 'D2 远处的房子：R=1500、1000 m 处带替身的 40 m 房子不建全模（无替身的同样的房子建了），成员和格子在表里',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const S = engine.stream, T = __threedogThree, R0 = S.radius, step = async () => { for (let i = 0; i < 4; i++) { engine.dev.step(0.05); await new Promise(r => setTimeout(r, 0)); } };
        S.radius = 1500;
        const base = S.standIns.size;   // the world's props are members too: count only this test's
        const at = d => [d, 0, -6000], src = S.addSource(at(0), { radius: 2000 });
        const plain = S.add({ position: at(1000), radius: 20, build: () => new T.Object3D() });
        const house = S.add({ position: at(1000), radius: 20, standIn: { model: 'x' }, build: () => new T.Object3D() });
        await step();
        const cell = S.standIns.cells.get(S.cellKey(house.x, house.z));
        const out = { plain: plain.built, house: house.built, cell: cell?.state, inCell: cell?.members.has(house.standIn.member), ready: S.ready, members: S.standIns.size - base };
        src.remove(); plain.remove(); house.remove(); S.radius = R0;
        return out;
      });
      const J = JSON.stringify(r);
      check('without a standIn the same house is built out to the view range (the old behaviour this replaces)', r.plain === true, J);
      check('with one the full model is not built at 1000 m', r.house === false, J);
      check('its member is in a cell marked view (a drawer of stand-ins covers it), not counted in stream.ready', r.cell === 'view' && r.inCell && r.ready === true && r.members === 1, J);
    },
  },
  {
    // D2 设计测试 19（M2、小修 7）：模型形态 standIn 的校验
    name: 'D2 模型形态 standIn 的校验：positionFrom view、build 与 model 并写、model 带 build 形态的键都报 world-present；合法的写法通过',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(() => {
        const W = engine.world, T = __threedogThree, code = fn => { try { fn(); return null; } catch (e) { return e.code ?? String(e); } };
        const b = () => new T.Object3D(), model = () => 'x';
        const out = {
          view: code(() => W.define('d2v', { present: { build: b, positionFrom: 'view', standIn: { model } } })),
          both: code(() => W.define('d2b', { present: { build: b, standIn: { build: b, model } } })),
          upd: code(() => W.define('d2u', { present: { build: b, standIn: { model, update: () => {} } } })),
          notFn: code(() => W.define('d2n', { present: { build: b, standIn: { model: 'x' } } })),
          none: code(() => W.define('d2e', { present: { build: b, standIn: { radius: 3 } } })),
        };
        let h = null; out.ok = code(() => { h = W.define('d2ok', { present: { build: b, standIn: { model, radius: 500 } } }); }); h?.remove();
        let g = null; out.okBuild = code(() => { g = W.define('d2ok2', { present: { build: b, positionFrom: 'view', standIn: { build: b } } }); }); g?.remove();
        return out;
      });
      const J = JSON.stringify(r);
      check('a model form with positionFrom view is refused', r.view === 'world-present', J);
      check('build and model together are refused', r.both === 'world-present', J);
      check('a model form with the build form\'s update is refused', r.upd === 'world-present', J);
      check('model must be a function, and a standIn needs build or model', r.notFn === 'world-present' && r.none === 'world-present', J);
      check('a model form on a fixed record and a build form on a moving one are accepted', r.ok === null && r.okBuild === null, J);
    },
  },
  {
    // D2 设计测试 20（M2、M7）：没人认领成员表，模型形态的替身由 standIns 层单个画；有人认领后不再单个画，放手后回来
    name: 'D2 stand-in: orthographic corners, moving and replacing a model during a pending load',
    url: '/tests/threads/',
    notRealWebGPU: 'CPU scene matrices and deferred asset leases',
    async run({ check }) {
      const T = await import('three/webgpu');
      const { World } = await import('../../modules/world/World.js');
      const { StandInTable } = await import('../../core/stream/standInTable.js');
      const { Things } = await import('../../core/scene/things.js');
      const camera = new T.OrthographicCamera(-5, 5, 5, -5, 0.1, 100);
      camera.position.y = 20; camera.rotation.x = -Math.PI / 2;
      const stream = { cellSize: 32 }, jobs = [], released = [];
      stream.standIns = new StandInTable(stream);
      const assets = { farParts: (name, near, scale) => new Promise((resolve, reject) => {
        jobs.push({ name, scale, reject, finish: () => resolve({ parts: [], release: () => released.push(name) }) });
      }) };
      const engine = { stream, assets, camera, scene: new T.Scene(), events: { emit() {} }, time: { tick: 0 } };
      engine._things = new Things(engine);
      const w = new World(engine), s = w._v.stand, frame = () => s.frame(0.6);
      w.define('tree', { present: { build: () => new T.Group(), standIn: { model: r => r.model, radius: 500 } } });
      const a = w.add({ id: 'a', kind: 'tree', position: [5.7, 0, 5.7], model: 'oak' });
      const b = w.add({ id: 'b', kind: 'tree', position: [6.1, 0, 0], model: 'oak' });
      frame();
      check('corner in the margin is drawn, outside is not', !!w.standIn('a') && !w.standIn('b'));
      w.move('a', [2, 0, 1]); a.set({ rot: 1 }); frame();
      check('move and rotation share the table matrix and keep the lease', jobs.length === 1 && w.standIn('a').matrix.equals(s.members.get('a').handle.member.matrix));
      a.set({ scale: 2 }); frame();
      a.set({ model: 'pine' }); frame();
      check('new level and model selected', jobs.length === 3 && jobs[1].scale === 2 && jobs[2].name === 'pine');
      jobs[2].finish(); jobs[0].finish(); jobs[1].reject(new Error('obsolete')); await Promise.resolve();
      check('only the late lease returned, stale failure ignored', released.join() === 'oak' && !s.failed.has(s.members.get('a').p));
      a.set({ model: null }); frame();
      check('clearing a model returns its lease once', released.join() === 'oak,pine' && !w.standIn('a'));
      a.remove(); b.remove();
    },
  },
  {
    name: 'D2 模型形态替身：没人认领时 standIns 层单个画（画远处那一级），认领后不再单个画，放手后又画',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const W = engine.world, T = __threedogThree, S = engine.stream, p = engine.players.local.character.position, tick = () => new Promise(res => setTimeout(res, 0));
        engine.assets.manifest({ name: 'd2-far-pack', models: { d2far: () => new T.Mesh(new T.BoxGeometry(2, 2, 2), new T.MeshBasicMaterial()) } });
        const h = W.define('d2m', { present: { build: () => new T.Object3D(), standIn: { model: () => 'd2far' } } });
        W.add({ id: 'd2m-1', kind: 'd2m', position: { x: p.x + 220, y: 0, z: p.z } }, { save: false });
        const settle = async () => { for (let i = 0; i < 6; i++) { engine.dev.step(0.3); await tick(); } };
        const meshes = () => { let n = 0; W.standIn('d2m-1')?.traverse(o => { if (o.isMesh) n++; }); return n; };
        await settle(); const alone = { has: W.standIn('d2m-1') !== null, meshes: meshes() };
        const c = S.standIns.claim('test'); await settle(); const claimed = { has: W.standIn('d2m-1') !== null, flag: S.standIns.claimed };
        c.release(); await settle(); const back = { has: W.standIn('d2m-1') !== null, meshes: meshes(), flag: S.standIns.claimed };
        W.remove('d2m-1'); h.remove();
        return { alone, claimed, back };
      });
      const J = JSON.stringify(r);
      check('unclaimed: the layer draws one stand-in for the record, with the model\'s far level meshes', r.alone.has && r.alone.meshes > 0, J);
      check('claimed: no single stand-in is drawn', !r.claimed.has && r.claimed.flag === true, J);
      check('released: the layer draws it again', r.back.has && r.back.meshes > 0 && r.back.flag === false, J);
    },
  },
  {
    // D2 设计测试 9、10、11（第 5b 步）：hlod 认领成员表，按格合并「级」几何；删记录后重新合并；格子离开 1.25 R 后释放几何
    name: 'D2 hlod 合并成员：替身几何字节 ≤ 全模的 1/4（取级距表挑的那一级）；删一条记录后重新合并；格子出了 1.25 R 释放并 dispose',
    url: '/tests/lod/index.html?r=gpu',
    async run({ check, ev }) {
      const r = await ev(async () => {
        await window.d2Heavy();
        const S = engine.stream, T = S.standIns, H = engine.gfx.hlod, tick = () => new Promise(res => setTimeout(res, 0)), x0 = 3016;
        const settle = async n => { for (let i = 0; i < n; i++) { engine.dev.step(0.3); H.update(); await tick(); } };
        const bytes = g => Object.values(g.attributes).reduce((n, a) => n + a.array.byteLength, 0) + (g.index?.array.byteLength ?? 0), tris = g => (g.index?.count ?? g.attributes.position.count) / 3;
        S.radius = 400;
        const full = await engine.assets.model('d2heavy'); let fullBytes = 0, fullTris = 0; full.traverse(o => { if (o.isMesh) { fullBytes += bytes(o.geometry); fullTris += tris(o.geometry); } });
        const far = await engine.assets.farParts('d2heavy', T.near); let farTris = 0; for (const p of far.parts) farTris += tris(p.geometry); const level = far.level; far.release();
        const N = 40;
        engine.content.load({ props: Array.from({ length: N }, (_, i) => ({ id: 'h' + i, model: 'd2heavy', x: x0 + (i % 8) * 3, z: Math.floor(i / 8) * 3 })) });
        const src = S.addSource([x0, 0, 0], { radius: 500 });
        engine.camera.position.set(x0, 5, 300); engine.camera.lookAt(x0, 0, 0); engine.camera.updateMatrixWorld();
        await settle(20);
        const cells = [...H.stand.cells.values()], c = cells[0], first = c && { proxies: c.proxy.length, count: c.count, bytes: c.bytes, triangles: c.triangles, far: c.far, visible: c.proxy.every(p => p.visible) };
        const geoms = c.proxy.map(p => p.geometry); let disposed = 0; for (const g of geoms) g.addEventListener('dispose', () => disposed++);
        const baseTris = c.triangles;
        engine.world.remove('h0'); await settle(12);
        const afterRemove = { count: c.count, triangles: c.triangles, same: c.proxy[0]?.geometry === geoms[0] };
        src.remove(); const gone = { stats0: H.stand.stats() };
        await settle(12);
        const afterOut = { cells: H.stand.cells.size, disposed, stats: H.stand.stats(), inScene: geoms.some(g => engine.scene.getObjectByProperty('geometry', g)), state: T.cells.get([...T.cells.keys()][0])?.state };
        return { N, fullBytes, fullTris, farTris, level, cellsN: cells.length, first, baseTris, afterRemove, afterOut, gone };
      });
      const J = JSON.stringify(r);
      check('the table has one merged cell with all 40 members, drawn as proxies', r.cellsN === 1 && r.first?.count === r.N && r.first.proxies >= 1, J);
      check('the far level the table picks (coarsest of the model) is what is merged: triangles = N x that level', r.level === 2 && r.first?.triangles === r.N * r.farTris, J);
      check('10: stand-in geometry bytes <= 1/4 of the full geometry of the same records', r.first.bytes <= r.N * r.fullBytes / 4, J);
      check('9: removing a record merges again: one member fewer, new geometry', r.afterRemove.count === r.N - 1 && r.afterRemove.triangles === r.baseTris - r.farTris && r.afterRemove.same === false, J);
      check('11: past 1.25 R of every source the cell is released: no cell, proxy geometry disposed, out of the scene', r.afterOut.cells === 0 && r.afterOut.disposed >= 1 && r.afterOut.inScene === false && r.afterOut.stats.released >= 1, J);
    },
  },
  {
    // D2 设计测试 3、4（hlod 部分）、12、16、17：显示规则——(a) 看起来远 或 (b) 有成员 pending；absent 的成员不进替身；格子不进 stream.ready
    name: 'D2 hlod 显示规则：远处 pending 的成员画替身（镜头 10° 也一样）、看起来近且全建好的格子画原物；show 为假的成员不在替身里；替身格不进 stream.ready',
    url: '/tests/lod/index.html?r=gpu',
    async run({ check, ev }) {
      const r = await ev(async () => {
        await window.d2Heavy();
        const S = engine.stream, T = S.standIns, H = engine.gfx.hlod, W = engine.world, O = __threedogThree, tick = () => new Promise(res => setTimeout(res, 0)), x0 = 3016;
        const settle = async n => { for (let i = 0; i < n; i++) { engine.dev.step(0.3); H.update(); await tick(); } };
        const look = (x, z, y = 5) => { engine.camera.position.set(x, y, z + 0.01); engine.camera.lookAt(x, 0, z); engine.camera.updateMatrixWorld(); };
        S.radius = 1500;
        W.define('d2k', { present: { build: () => new O.Object3D(), show: rec => !rec.hidden, standIn: { model: () => 'd2heavy' } } });
        for (let i = 0; i < 3; i++) W.add({ id: 'k' + i, kind: 'd2k', position: { x: x0 + i * 4, y: 0, z: 0 }, hidden: i === 2 }, { save: false });
        const src = S.addSource([x0, 0, 0], { radius: 500 });
        look(x0, 0);
        await settle(16);
        const cell = () => [...H.stand.cells.values()].find(c => c.key === [...T.cells.keys()][0]);
        const c0 = cell(), shown = { count: c0?.count, far: c0?.far, proxyVisible: c0?.proxy.every(p => p.visible), built: !!W.view('k0') && !!W.view('k1'), hiddenBuilt: !!W.view('k2') };
        W.set('k2', { hidden: false }); await settle(12);
        const tc = [...T.cells.values()][0], unhidden = { count: cell()?.count, built: !!W.view('k2'), res: [...tc.members].map(m => m.resident()), ver: tc.version, sver: cell()?.version, job: cell()?.job };
        W.set('k2', { hidden: true }); await settle(12);
        const rehidden = { count: cell()?.count };
        // 3, 4: an entry with a standIn 1000 m from the sources is not built: its cell draws the stand-in
        const house = S.add({ position: [x0 + 1000, 0, 0], radius: 20, standIn: { model: 'd2heavy' }, build: () => new O.Object3D() });
        look(x0, 0, 20); await settle(12);
        const key = S.cellKey(house.x, house.z);
        const outside = !H.stand.cells.has(key) && house.standIn.member.cell.state === 'out';
        const wide = S.addSource([x0, 0, 0], { radius: 1500 });
        await settle(12);
        const hc = H.stand.cells.get(key);
        const entry = { built: house.built, resident: house.standIn.member.resident(), far: hc?.far, visible: hc?.proxy.some(p => p.visible), count: hc?.count };
        // 12: the camera in that cell through a 10 degree lens: it looks near, but a pending member keeps the stand-in drawn
        const fov = engine.camera.fov; engine.camera.fov = 10; engine.camera.updateProjectionMatrix(); look(house.x, house.z, 3); await settle(6);
        const lens = { far: hc?.far, visible: hc?.proxy.some(p => p.visible) };
        // built (a source beside it): the cell looks near and nothing is pending, so the original stands there
        const near = S.addSource([house.x, 0, house.z], { radius: 300 }); await settle(16);
        const built = { built: house.built, resident: house.standIn.member.resident(), far: hc?.far };
        near.remove(); engine.camera.fov = fov; engine.camera.updateProjectionMatrix();
        // 17: stand-in cells are no part of stream.ready
        const many = []; for (let i = 0; i < 300; i++) many.push(S.add({ position: [x0 - 2000 - (i % 20) * 70, 0, 2000 + Math.floor(i / 20) * 70], radius: 5, standIn: { model: 'd2heavy' }, build: () => new O.Object3D() }));
        const ready = S.ready, cells = T.stats.cells;
        for (const h of many) h.remove(); house.remove(); wide.remove(); src.remove();
        return { outside, shown, unhidden, rehidden, entry, lens, built, ready, cells, claimed: T.claimed };
      });
      const J = JSON.stringify(r);
      check('the scenario: both shown records are built, the hidden one is not', r.shown.built && !r.shown.hiddenBuilt, J);
      check('16: the hidden record is not in the stand-in (2 of 3), and the cell near the camera draws its originals', r.shown.count === 2 && r.shown.far === false && r.shown.proxyVisible === false, J);
      check('16: shown again, it joins the merge; hidden again, it leaves', r.unhidden.count === 3 && r.rehidden.count === 2, J);
      check('a source capped at 500 m does not activate the house at 1000 m', r.outside, J);
      check('3, 4: a standIn entry 1000 m from the sources is not built, its member is pending and its cell draws the stand-in', r.entry.built === false && r.entry.resident === 'pending' && r.entry.far === true && r.entry.visible === true && r.entry.count === 1, J);
      check('12: through a 10 degree lens at the cell the look is near, but the pending member keeps the stand-in', r.lens.far === true && r.lens.visible === true, J);
      check('3: built with a source beside it, nothing pending and the camera near: the stand-in goes', r.built.built === true && r.built.resident === 'built' && r.built.far === false, J);
      check('17: 300 more far cells wait on no merge: stream.ready stays true, the table has the cells', r.ready === true && r.cells >= 300 / 20, J);
      check('20: hlod holds the claim', r.claimed === true, J);
    },
  },
  {
    // D2 设计测试 15（M3、M4）：far 格子里已合批的 prop 只画替身——合批实例退出，放手后回来
    name: 'D2 合批与替身互认：far 格子里建好的 prop 实例退出合批，替身画；镜头回近后合批回来',
    url: '/tests/lod/index.html?r=gpu',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const S = engine.stream, H = engine.gfx.hlod, B = engine.gfx.batching, tick = () => new Promise(res => setTimeout(res, 0)), x0 = 3016;
        const settle = async n => { for (let i = 0; i < n; i++) { engine.dev.step(0.3); H.update(); await tick(); } };
        const look = (x, z, y = 5) => { engine.camera.position.set(x, y, z + 0.01); engine.camera.lookAt(x, 0, z); engine.camera.updateMatrixWorld(); };
        S.radius = 400;
        const n = B.minCount + 4;
        engine.content.load({ props: Array.from({ length: n }, (_, i) => ({ id: 'b' + i, model: 'plain', x: x0 + (i % 6) * 3, z: Math.floor(i / 6) * 3 })) });
        const src = S.addSource([x0, 0, 0], { radius: 500 });
        look(x0, 0); await settle(16);
        const near = { ...B.stats, far: [...H.stand.cells.values()].some(c => c.far) };
        look(x0, 300); await settle(16);
        const away = { ...B.stats, far: [...H.stand.cells.values()].some(c => c.far), held: [...H.stand.cells.values()].reduce((k, c) => k + c.held.size, 0) };
        look(x0, 0); await settle(16);
        const back = { ...B.stats, far: [...H.stand.cells.values()].some(c => c.far) };
        src.remove();
        return { n, near, away, back };
      });
      const J = JSON.stringify(r);
      check('the scenario: near, the props are batched and the cell draws originals', r.near.instances >= 8 && r.near.far === false, J);
      check('15: a far cell with the built props: stand-in drawn, the batch holds none of them', r.away.far === true && r.away.held > 0 && r.away.instances === 0, J);
      check('15: back near the batch takes them again', r.back.far === false && r.back.instances === r.near.instances, J);
    },
  },
  {
    // D2 设计测试 5（第 5b 步）：props 默认带替身；有替身的静止道具 250 m 处已建、300 m 处只有替身；不带替身的（static: false）按大小加载
    name: 'D2 props 的替身：静止 prop 250 m 已建、300 m 没建（成员在表里），static: false 的小道具 150 m 外不建',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const S = engine.stream, T = __threedogThree, W = engine.world, p = engine.players.local.character.position, R0 = S.radius, tick = () => new Promise(res => setTimeout(res, 0));
        S.radius = 1500;
        engine.assets.manifest({ name: 'd2-props', models: { d2tiny: () => new T.Mesh(new T.BoxGeometry(0.4, 0.4, 0.4), new T.MeshStandardMaterial()) } });
        const o = { x: p.x, z: p.z + 6000 }, base = S.standIns.size;
        engine.content.load({ props: [
          { id: 'p250', model: 'd2tiny', x: o.x + 250, z: o.z }, { id: 'p300', model: 'd2tiny', x: o.x + 300, z: o.z },
          { id: 'q150', model: 'd2tiny', x: o.x, z: o.z + 150, static: false }, { id: 'q40', model: 'd2tiny', x: o.x, z: o.z + 40, static: false }] });
        const src = S.addSource([o.x, 0, o.z], { radius: 2000 });
        for (let i = 0; i < 12; i++) { engine.dev.step(0.1); await tick(); }
        const out = { p250: !!W.view('p250'), p300: !!W.view('p300'), q40: !!W.view('q40'), q150: !!W.view('q150'), members: S.standIns.size - base };
        src.remove(); S.radius = R0;
        return out;
      });
      const J = JSON.stringify(r);
      check('a still prop is built to the fixed far-version look: 250 m yes, 300 m no', r.p250 === true && r.p300 === false, J);
      check('both still props are members of the table; the two moving ones are not', r.members === 2, J);
      check('a moving prop is sized: tiny at 40 m built, at 150 m not', r.q40 === true && r.q150 === false, J);
    },
  },
  {
    // D2 设计测试 21：一个量只有一份——加载距离公式只在 assetLod.js，content 的 props / templates 不读 activeRadius，core 不出现 hlod 字样（R25）
    name: 'D2 守卫：loadDistance 一份、props/templates 不读 activeRadius、core 不点名 hlod',
    url: '/',
    async run({ check }) {
      const defs = walk('core').concat(walk('modules'), walk('render')).filter(f => /export function loadDistance|LOAD_LENGTHS\s*=/.test(src(f)));
      check('loadDistance is defined only in core/assets/assetLod.js', defs.length === 1 && defs[0] === 'core/assets/assetLod.js', JSON.stringify(defs));
      const reads = ['modules/content/props.js', 'modules/content/templates.js'].filter(f => src(f).replace(/\/\/.*$/gm, '').includes('activeRadius'));
      check('props.js and templates.js do not read activeRadius (views.distance owns the view range)', reads.length === 0, JSON.stringify(reads));
      const named = walk('core').filter(f => /hlod/i.test(src(f).replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')));
      check('code in core/ does not name hlod (comments aside)', named.length === 0, JSON.stringify(named));
    },
  },
  {
    // D2 设计测试 13、14（M1）：命中挂在记录上，不挂在建出来的模型上。没建的房子由 world 的射线 provider 按原型几何测，摆放矩阵和 settle 共用 placementOf
    name: 'D2 命中不随画面加载：没建的房子默认投射能打中、各档一样；建好和没建命中点相同；static provider 进默认投射',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const T = __threedogThree, W = engine.world, R = engine.rays, tick = () => new Promise(res => setTimeout(res, 0));
        engine.dev.halt();
        const radius0 = engine.stream.radius;
        // 一个子网格离开根原点的「房子」：根的矩阵被摆放矩阵替换，子网格的局部矩阵照旧，两条路都要这样算
        engine.assets.manifest({ name: 'd2hit', models: { d2House: () => { const g = new T.Group(); const m = new T.Mesh(new T.BoxGeometry(8, 6, 8), new T.MeshStandardMaterial()); m.position.y = 3; g.add(m); return g; } } });
        const p = engine.players.local.character.position, far = { x: p.x + 1000, z: p.z }, near = { x: p.x + 400, z: p.z + 40 };   // past the fixed look a prop with a far version is built out to (near x 1.1 + cell diagonal): only a source of its own builds it
        engine.stream.radius = 300;
        engine.content.load({ props: [{ id: 'd2-far', model: 'd2House', x: far.x, z: far.z, rot: 0.5, scale: 1.5 }, { id: 'd2-near', model: 'd2House', x: near.x, z: near.z, rot: 0.3, scale: 1.2 }] });
        const ray = at => { const y = engine.ground.height(at.x, at.z) + 3; return [[at.x - 60, y, at.z + 0.5], [1, 0, 0]]; };
        const cast = (at, opts) => { const [o, d] = ray(at); const h = R.cast(o, d, opts); return h && { point: h.point.toArray().map(v => +v.toFixed(5)), id: h.thing?.id ?? null, built: !!h.object, record: h.record ?? null }; };
        for (let i = 0; i < 30; i++) { engine.dev.step(0.05); await tick(); }
        // 13：1000 m 外没建；第一次查询可能因为原型没加载返回 null（会触发预加载），之后打得中
        const farBuilt = !!W.view('d2-far');
        let low = null; engine.gfx.quality.rebase({ preset: 'low' });
        for (let i = 0; i < 60 && !low; i++) { low = cast(far); if (!low) await tick(); }
        engine.gfx.quality.rebase({ preset: 'high' }); engine.dev.step(0.05);
        const high = cast(far), farBuiltAfter = !!W.view('d2-far');
        // 14：同一条记录，建好时和没建时同一条射线的命中点
        const src = engine.stream.addSource([near.x, 0, near.z], { radius: 500 });
        for (let i = 0; i < 60 && !W.view('d2-near'); i++) { engine.dev.step(0.05); await tick(); }
        const builtHit = cast(near);
        src.remove();
        for (let i = 0; i < 60 && W.view('d2-near'); i++) { engine.dev.step(0.05); await tick(); }
        let freeHit = null; for (let i = 0; i < 60 && !freeHit; i++) { freeHit = cast(near); if (!freeHit) await tick(); }
        // core：带 static 的 provider 进默认 'static' 投射，不带的只在 'all'；occluders 投射不问 provider
        const asked = { s: 0, n: 0 }, hs = R.addProvider(() => { asked.s++; return null; }, { static: true }), hn = R.addProvider(() => { asked.n++; return null; });
        R.cast([0, 50, 0], [1, 0, 0]); const afterStatic = { ...asked };
        R.cast([0, 50, 0], [1, 0, 0], { targets: 'all' }); const afterAll = { ...asked };
        R.cast([0, 50, 0], [1, 0, 0], { targets: 'all', occluders: true }); const afterOcc = { ...asked };
        hs.remove(); hn.remove();
        engine.stream.radius = radius0;
        return { farBuilt, farBuiltAfter, low, high, builtHit, freeHit, afterStatic, afterAll, afterOcc };
      });
      const J = JSON.stringify(r);
      const same = (a, b) => !!a && !!b && a.point.every((v, i) => Math.abs(v - b.point[i]) < 1e-4);
      check('13: the far house is not built (stream.radius 300 m)', r.farBuilt === false && r.farBuiltAfter === false, J);
      check('13: low tier: a default cast hits the unbuilt house, hit.thing.id and hit.record name the record', r.low?.id === 'd2-far' && r.low.record === 'd2-far' && r.low.built === false, J);
      check('13: high tier hits it at the same point', r.high?.id === 'd2-far' && same(r.low, r.high), J);
      check('14: built, the house is hit through its model (no record hit on top)', r.builtHit?.built === true && r.builtHit.id === 'd2-near' && r.builtHit.record === null, J);
      check('14: torn down, the same ray hits the same point through the record', r.freeHit?.record === 'd2-near' && same(r.builtHit, r.freeHit), J);
      check('a static provider is asked by the default cast, a plain one only by targets all', r.afterStatic.s === 1 && r.afterStatic.n === 0 && r.afterAll.s === 2 && r.afterAll.n === 1, J);
      check('an occluders cast asks no provider', r.afterOcc.s === 2 && r.afterOcc.n === 1, J);
    },
  },
  {
    // D2 设计 §3.5 的性能要求：xz 距离超过该种类最大半径的记录不调 shape；far = Infinity 也不对每条记录都调。用调用次数断言，不用毫秒
    name: 'D2 命中 provider 的筛选：1 万条没建的记录，一条射线只对射线旁的记录调 shape',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(() => {
        const T = __threedogThree, W = engine.world, R = engine.rays;
        engine.dev.halt();
        const p = engine.players.local.character.position, x0 = p.x + 2000, z0 = p.z + 2000, N = 100, step = 4;
        const box = new T.Mesh(new T.BoxGeometry(1, 1, 1), new T.MeshBasicMaterial({ side: T.DoubleSide }));   // double-sided: the vertical ray starts inside a box
        let calls = 0;
        const h = W.define('d2shape', { present: { distance: 1, build: () => new T.Object3D(),
          shape: { at: rec => { calls++; return { object: box, matrix: new T.Matrix4().makeTranslation(rec.position.x, 0.5, rec.position.z) }; }, reach: () => 1 } } });
        for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) W.add({ id: `d2s-${i}-${j}`, kind: 'd2shape', position: { x: x0 + i * step, y: 0, z: z0 + j * step } }, { save: false });
        const row = 37, o = [x0 - 10, 0.5, z0 + row * step];
        calls = 0; const inf = R.cast(o, [1, 0, 0]); const infCalls = calls;
        calls = 0; const fin = R.cast(o, [1, 0, 0], { far: 50 }); const finCalls = calls;
        calls = 0; const up = R.cast([x0 + 8, 0.5, z0 + 8], [0, 1, 0]); const upCalls = calls;
        for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) W.remove(`d2s-${i}-${j}`);
        h.remove();
        return { inf: inf?.record ?? null, infCalls, fin: fin?.record ?? null, finCalls, up: up?.record ?? null, upCalls };
      });
      const J = JSON.stringify(r);
      check('far = Infinity: the nearest record on the ray is hit, and shape is asked only for the 100 records of that row (of 10 000)', r.inf === 'd2s-0-37' && r.infCalls === 100, J);
      check('far = 50 m: only the records the segment reaches are asked (x0 - 10 .. x0 + 40: 11 records)', r.fin === 'd2s-0-37' && r.finCalls === 11, J);
      check('a vertical ray from inside a box asks only that record', r.up === 'd2s-2-2' && r.upCalls === 1, J);
    },
  },
];
