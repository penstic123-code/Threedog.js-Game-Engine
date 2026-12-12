// 美术自由：游戏自己的 style能给任意材质、抗锯齿开后期不丢。页面用 perf 的 city 模式（style 是空对象，测试里临时换 materials 再还原）。
// [守] 这些检查防止以后有人把材质入口改回"只认几种类型"、或让后期链再次丢掉 MSAA。

export const specs = [
  {
    name: '[守] 抗锯齿：画布没有自带 MSAA，MSAA 只属于后期渲染目标；抗锯齿是方法，运行中写就生效，不会把后期打开；预设不选方法，设置页的选择当场生效',
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const p = engine.gfx.post, samples = () => p._pipe ? p._pipe.scenePass.renderTarget.samples : null;
        const out = { canvas: engine.renderer.samples > 0, start: p.antialias };
        // the engine's own autoExposure and ao (defaults) are effects, so they would keep the post chain on: off here, this case is about MSAA alone
        for (const n of ['autoExposure', 'ao']) { const fx = p.get(n); if (fx) fx.enabled = false; }   // ao runs at every preset, so it would keep the chain on as well
        p.antialias = out.start === 'msaa' ? 'off' : 'msaa'; engine.dev.step(1 / 30, { render: true });
        out.flip = { active: p.active, built: !!p._pipe };
        p.antialias = 'msaa';
        const h = engine.gfx.post.add({ name: 'glow', node: c => c }); engine.dev.step(1 / 30, { render: true });
        out.fx = { active: p.active, s: samples() };
        p.antialias = 'off'; engine.dev.step(1 / 30, { render: true });
        out.fxOff = samples();
        h.remove(); engine.dev.step(1 / 30, { render: true });
        out.off = { active: p.active };
        p.antialias = out.start;
        // a preset sets precision, never a method: the method stays; the settings row is the player's pick and works at once, reset gives the game's back
        engine.settings.applyPreset('high'); out.high = p.antialias;
        engine.settings.applyPreset('low'); out.low = p.antialias;
        engine.settings.applyPreset('auto');
        engine.settings.set('antialias', 'off'); out.rowOff = p.antialias;
        engine.settings.reset('antialias'); out.rowBack = p.antialias;
        // no effect on: the frame draws straight to the canvas, and writing the method changes no route and builds nothing
        const made = () => threedogTest.createEngine({ canvas: document.createElement('canvas'), antialias: true, headless: true, autoExposure: false, ao: false, ui: { loading: false }, urlState: false, saveKey: 'art-aa' });
        const E = made(); await E.start();
        out.own = { canvas: E.renderer.samples > 0, active: E.gfx.post.active };
        E.gfx.post.antialias = 'off'; E.gfx.post.render(0); out.own.offActive = E.gfx.post.active; out.own.offBuilt = !!E.gfx.post._pipe;
        E.dispose();
        return out;
      });
      check('引擎自己建的画布没有自带 MSAA，不论抗锯齿开局值', r.canvas === false && r.own.canvas === false, JSON.stringify(r));
      // the chain must never run only to carry MSAA with no effect: that made the cheap preset cost more than the middle one
      check('没开效果：不走后期；运行中改抗锯齿：仍不走后期，什么也不建', r.own.canvas === false && !r.own.active && !r.own.offActive && !r.own.offBuilt, JSON.stringify(r.own));
      check('没开效果时，写成另一种方法也不走后期', !r.flip.active && !r.flip.built, JSON.stringify(r.flip));
      check('开效果：走后期，渲染目标 4 倍采样', r.fx.active && r.fx.s === 4, JSON.stringify(r.fx));
      check('开着效果关抗锯齿：渲染目标运行中变 0 采样', r.fxOff === 0, JSON.stringify(r.fxOff));
      check('去掉效果：回到直接画', !r.off.active, JSON.stringify(r.off));
      check('画质预设不选抗锯齿方法：这一局的方法不变', r.high === r.start && r.low === r.start, JSON.stringify(r));
      check('设置页的抗锯齿选择运行中立刻生效，reset 回到游戏和设备的方法', r.rowOff === 'off' && r.rowBack === r.start, JSON.stringify(r));
    },
  },
  {
    name: '[守] 后期槽位：按 scene/hdr/输出/ldr/final 和 order 排，scene 槽唯一，remove 后恢复，参数和开关只走句柄',
    url: '/tests/perf/index.html?mode=city&autoExposure=0',
    async run({ check, ev }) {
      const r = await ev(() => {
        const p = engine.gfx.post, made = {}, seenK = {};
        const fx = (name, slot, order, more = {}) => ({ name, slot, order, params: { k: 1 }, ...more,
          node: (input, { params }) => { made[name] = (made[name] || 0) + 1; seenK[name] = params.k; return input; } });
        const err = f => { try { f(); return ''; } catch (e) { return e.message; } };
        const chain = () => p._pipe?.order ?? [];
        const hs = [fx('grain', 'ldr', 0), fx('aa', 'final', 0), fx('late', 'hdr', 50), fx('early', 'hdr', -5), fx('lut', 'ldr', -1)].map(e => p.add(e));
        const off = p.add(fx('lazy', 'hdr', 0, { enabled: false }));
        engine.dev.step(1 / 30, { render: true });
        const out = { order: chain().join(), list: p.list().map(e => e.name).join(), lazyBuilt: !!made.lazy };
        const px = p.add(fx('pixel', 'scene', 0));
        out.scene = chain()[0];
        out.dupScene = err(() => p.add(fx('pixel2', 'scene', 0)));
        out.dupName = err(() => p.add(fx('grain', 'hdr', 0)));
        out.badSlot = err(() => p.add(fx('x', 'post', 0)));
        px.remove(); out.restored = chain()[0];
        p.get('late').set({ k: 7 });
        out.rebuilt = { made: made.late, k: seenK.late };
        out.enableMissing = p.get('nope');
        p.get('lazy').enabled = true; out.lazyNow = chain().includes('lazy');
        for (const h of [...hs, off]) h.remove();
        out.after = chain().join();
        return out;
      });
      check('链顺序：scene render → hdr(按 order) → 输出 → ldr(按 order) → final', r.order === 'scene render,early,ao,late,output (tone mapping),lut,grain,aa', r.order);   // ao: the engine's own effect, on by default
      check('list 按渲染顺序', r.list === 'early,lazy,ao,late,fxaa,upscale,lut,grain,aa', r.list);   // ao, fxaa, upscale: the engine's own effects, in their slots
      check('关着的效果不建实现', r.lazyBuilt === false && r.lazyNow === true);
      check('scene 槽排在最前，remove 后恢复', r.scene === 'pixel' && r.restored === 'scene render');
      check('scene 槽只能一个、重名、未知槽都报错给改法', /remove it first/.test(r.dupScene) && /already added/.test(r.dupName) && /unknown slot 'post'/.test(r.badSlot), JSON.stringify(r));
      check('set 重建并拿到新参数', r.rebuilt.made >= 2 && r.rebuilt.k === 7, JSON.stringify(r.rebuilt));
      check('get 不存在的名字返回 undefined', r.enableMissing === undefined);
      check('全部 remove 后链里只剩引擎自己的 ao', r.after === 'scene render,ao,output (tone mapping)', r.after);
    },
  },
  {
    name: '[守] 补丁组合：风吹 + 季节 + 云影叠在一个材质上各自生效；冲突、缺依赖、uniform 撞名、缓存键不跟代码都报错；影子和点光距离材质带风',
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      const r = await ev(() => {
        const { THREE, applyEffects, patchMaterial, materialPatches } = threedogTest;
        const out = {};
        const err = f => { try { f(); return ''; } catch (e) { return e.message; } };
        const m = applyEffects(new THREE.MeshLambertMaterial(), { wind: 0.04, season: 'foliage' });
        out.names = materialPatches(m).join();
        const g = new THREE.BoxGeometry(), mesh = new THREE.Mesh(g, m);
        out.depth = materialPatches(mesh.customDepthMaterial).join(); out.dist = materialPatches(mesh.customDistanceMaterial).join();
        out.distKind = !!mesh.customDistanceMaterial?.isMeshDistanceMaterial;
        // 冲突：一个声明和风吹不能共存的补丁
        out.conflict = err(() => applyEffects(m, { patches: [{ name: 'stiff', conflicts: ['wind'], slot: 'position', tsl: c => c.position }] }));
        out.reverse = err(() => patchMaterial(applyEffects(new THREE.MeshLambertMaterial(), { patches: [{ name: 'stiff', conflicts: ['wind'], slot: 'position', tsl: c => c.position }] }), [{ name: 'wind', cacheKey: 9, slot: 'position', tsl: c => c.position }]));
        out.needs = err(() => applyEffects(new THREE.MeshLambertMaterial(), { clouds: false, patches: [{ name: 'speck', needs: { patches: ['clouds'] }, slot: 'color', tsl: c => c.color }] }));
        out.uniform = err(() => applyEffects(new THREE.MeshLambertMaterial(), { patches: [{ name: 'mine', uniforms: { uTime: { value: 0 } }, slot: 'color', tsl: c => c.color }] }));
        out.after = materialPatches(m).join();
        return out;
      });
      check('补丁按顺序叠上', r.names === 'clouds,season,wind', JSON.stringify(r));
      check('阴影深度材质和点光距离材质都只带风吹', r.depth === 'wind' && r.dist === 'wind' && r.distKind, r.depth + '/' + r.dist);
      check('声明冲突的补丁报错（两个方向都查）', /'wind' and 'stiff' cannot be combined/.test(r.conflict) && /'stiff' and 'wind' cannot be combined/.test(r.reverse), r.conflict + ' | ' + r.reverse);
      check('缺依赖补丁报错', /needs patch 'clouds'/.test(r.needs), r.needs);
      check('uniform 撞名报错', /uniform named 'uTime'/.test(r.uniform), r.uniform);
      check('报错的补丁没加进去', r.after === 'clouds,season,wind', r.after);
    },
  },
  {
    // two wind entries, different scope: a species' wind object is that species' own sway; vegetation.setSway() is the shape of every number-amplitude species.
    // sway() once passed the object as an amplitude: a shader that does not compile, and the species' own sway lost
    name: "[guard] vegetation.setSway() reshapes number-wind species and leaves a species' own wind object alone (no NaN in the shader)",
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(() => {
        const { THREE, patchesOf } = threedogTest, V = engine.vegetation, g = new THREE.BoxGeometry(), L = engine.gfx.vegetation;
        const ownFn = c => c.position.add(c.tsl.vec3(0.125, 0, 0));
        const customFn = c => c.position.add(c.tsl.vec3(0.5, 0, 0));
        V.define('swayOwn', { geometry: g, wind: { amplitude: 0.1, tsl: ownFn }, rule: { perChunk: 0 } });
        V.define('swayNum', { geometry: g, wind: 0.2, rule: { perChunk: 0 } });
        const windOf = n => patchesOf([L.kind(n).material].flat()[0]).find(p => p.name === 'wind');
        const out = {};
        const beforeOwn = windOf('swayOwn').tsl, beforeNum = windOf('swayNum').tsl;
        L.setSway({ tsl: customFn });
        const customOwn = windOf('swayOwn').tsl, customNum = windOf('swayNum').tsl;
        L.setSway(null);
        const backOwn = windOf('swayOwn').tsl, backNum = windOf('swayNum').tsl;
        out.ownKept = customOwn === beforeOwn && backOwn === beforeOwn;
        out.numMoved = customNum !== beforeNum && backNum !== customNum;
        out.noNaN = [windOf('swayOwn'), windOf('swayNum')].every(p => !String(p.cacheKey).includes('NaN'));
        return out;
      });
      const j = JSON.stringify(r);
      check('no NaN reaches a wind patch', r.noNaN, j);
      check("the species' own sway stays through setSway(spec) and setSway(null)", r.ownKept, j);
      check('a number-wind species takes the sway() shape and setSway(null) restores the built-in sway', r.numMoved, j);
    },
  },
  {
    name: '植被：实例挂上摆动影子材质，自定义材质也加上风吹（effects: false 可关）',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(() => {
        const { THREE, materialPatches } = threedogTest, ims = [];
        engine.scene.traverse(o => { if (o.isInstancedMesh && materialPatches(o.material).includes('wind')) ims.push(o); });
        const custom = new THREE.MeshToonMaterial(), raw = new THREE.MeshToonMaterial(), g = new THREE.BoxGeometry();
        engine.vegetation.define('artTestA', { geometry: g, material: custom, wind: 0.02, rule: { perChunk: 0 } });
        engine.vegetation.define('artTestB', { geometry: g, material: raw, effects: false, rule: { perChunk: 0 } });
        return { n: ims.length, depth: ims.length > 0 && ims.every(o => o.customDepthMaterial?.isMeshDepthMaterial), custom: materialPatches(custom).join(), raw: materialPatches(raw).length };
      });
      check('摆动的植被实例都有 customDepthMaterial', r.depth, JSON.stringify(r));
      check('自定义材质加上了云影 / 季节 / 风吹', r.custom === 'clouds,season,wind', r.custom);
      check('effects: false 时不动材质', r.raw === 0);
    },
  },
  {
    name: '[守] 水的材质入口：engine.gfx.water.material 整个换掉水面材质（只有游戏自己选的补丁），uniforms 和波浪补丁可读；不是材质时报错',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(() => {
        const { THREE, applyEffects, materialPatches } = threedogTest, W = engine.gfx.water, own = W.material;
        const waves = W.patches.find(p => p.name === 'waves');
        const m = W.material = applyEffects(new THREE.MeshToonMaterial({ color: 0x3a8acf }), { clouds: false, patches: [waves] });
        const out = { toon: W.material === m && m.isMeshToonMaterial, patches: materialPatches(m).join(), uTime: W.uniforms.uWavePhase === waves.uniforms.uWavePhase && !!W.uniforms.uWave,
          builtin: materialPatches(own).join() };
        try { W.material = 42; out.bad = ''; } catch (e) { out.bad = e.message; }
        W.material = own;
        return out;
      });
      check('自定义材质生效，只有自己选的波浪补丁', r.toon && r.patches === 'waves', JSON.stringify(r));
      check('拿到共享 uniforms（uWavePhase 与波浪补丁同一个对象）', r.uTime);
      check('默认水面仍是内置波浪 + 菲涅尔', /waves/.test(r.builtin) && /fresnel/.test(r.builtin), r.builtin);
      check('不是材质时报错给写法', /takes a three.js Material/.test(r.bad), r.bad);
    },
  },
];
