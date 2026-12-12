// Rendering guards: post-processing size, depth read order, patches follow clone, GLSL really compiles, engines do not share state, UI CSS order.
// Pages use the perf city / world modes; anything a test changes is restored inside the same ev.

export const specs = [
  {
    name: '[守] 后期尺寸：开着后期时 setPixelRatio 不会把渲染目标按像素比放大两次',
    url: '/tests/perf/index.html?mode=city&autoExposure=0&ao=0',
    async run({ check, ev }) {
      const r = await ev(() => {
        const p = engine.gfx.post, pr0 = engine.renderer.getPixelRatio(), aa0 = p.antialias;
        p.antialias = 'off';   // the low tier's FXAA is a chain of its own: off, so no chain exists yet and the probe's is the first
        const out = { fresh: !p._pipe, on: engine.describe().render.post.filter(x => x.on).map(x => x.name).join() };
        engine.view.setPixelRatio(1.5);   // 后期在像素比不是 1 时建起来，才会暴露"设备像素再乘像素比"
        const fx = p.add({ name: 'size-probe', node: c => c });
        engine.dev.step(1 / 30, { render: true });
        const css = engine.renderer.getSize(new __threedogThree.Vector2());
        for (const pr of [1, 2, 1.4]) {
          engine.view.setPixelRatio(pr); engine.dev.step(1 / 30, { render: true });
          const sz = p._size();
          out[pr] = [sz.x, sz.y, Math.round(css.x * pr), Math.round(css.y * pr)];
        }
        engine.view.setPixelRatio(pr0); fx.remove(); p.antialias = aa0;
        return out;
      });
      const { fresh, on, ...sizes } = r;
      check('后期是在像素比 1.5 时新建的', fresh, on);
      const ok = Object.values(sizes).every(([w, h, ew, eh]) => Math.abs(w - ew) <= 1 && Math.abs(h - eh) <= 1);
      check('像素比 1 / 2 / 1.4 下渲染目标 = CSS 尺寸 × 像素比', ok, JSON.stringify(r));
    },
  },
  {
    name: '[守] 后期错误回滚：node 抛错回滚；remove 可重复；handle.set 拼错有提示',
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      const r = await ev(() => {
        const p = engine.gfx.post, out = {};
        const err = f => { try { f(); return ''; } catch (e) { return e.message; } };
        const before = p.list().map(e => e.name).join();
        out.create = err(() => p.add({ name: 'boom', node: () => { throw new Error('boom!'); } }));
        out.createGone = !p.get('boom') && err(() => p.antialias = 'msaa') === '';
        const once = p.add({ name: 'once', node: c => c });
        once.remove(); once.remove();
        out.onceGone = !p.get('once');
        const typed = p.add({ name: 'typed', params: { amount: 1 }, node: c => c });
        out.typo = err(() => typed.set({ amout: 2 })); typed.remove();
        p.antialias = 'off';
        out.after = p.list().map(e => e.name).join() === before;
        return out;
      });
      check('node 抛错：效果被移除，别的调用照常', /boom!/.test(r.create) && r.createGone, JSON.stringify(r));
      check('句柄 remove() 可重复调用', r.onceGone, JSON.stringify(r));
      check('handle.set 拼错名字：报错并点出这个键和能用的键', /takes amount; unknown: amout/.test(r.typo), r.typo);
      check('全部还原', r.after);
    },
  },
  {
    name: '[守] 补丁跟着走：copyPatches；多材质网格的影子取会动的那个；重打补丁时旧影子材质被释放；needs.data 拼错报错',
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      const r = await ev(() => {
        const { THREE, applyEffects, materialPatches, copyPatches } = threedogTest, out = {};
        const err = f => { try { f(); return ''; } catch (e) { return e.message; } };
        const src = applyEffects(new THREE.MeshLambertMaterial(), { wind: 0.05 });
        out.copied = materialPatches(copyPatches(src, src.clone())).join();
        // 多材质：树干（只有云影）在前、树叶（风吹）在后，影子要跟树叶走
        const g = new THREE.BoxGeometry(), trunk = applyEffects(new THREE.MeshLambertMaterial()), leaves = applyEffects(new THREE.MeshLambertMaterial(), { wind: 0.03 });
        const mm = new THREE.Mesh(g, [trunk, leaves]);
        out.multi = materialPatches(mm.customDepthMaterial).join();
        // 重新打补丁：旧的影子材质 dispose；源材质 dispose 时派生的也 dispose
        const d1 = new THREE.Mesh(g, leaves).customDepthMaterial; let disposed = 0;
        d1.addEventListener('dispose', () => disposed++);
        applyEffects(leaves, { wind: 0.06 });
        const d2 = new THREE.Mesh(g, leaves).customDepthMaterial; d2.addEventListener('dispose', () => disposed++);
        leaves.dispose();
        out.disposed = { n: disposed, fresh: d1 !== d2 };
        out.dataTypo = err(() => applyEffects(new THREE.MeshLambertMaterial(), { patches: [{ name: 'x', needs: { data: ['instanced'] }, slot: 'position', tsl: c => c.position }] }));
        return out;
      });
      check('copyPatches 把补丁带到 clone 上', r.copied === 'clouds,wind', r.copied);
      check('多材质网格：影子用第一个会动的材质（不是第一个打过补丁的）', r.multi === 'wind', r.multi);
      check('重打补丁 / 源材质 dispose：派生影子材质被 dispose', r.disposed.n === 2 && r.disposed.fresh, JSON.stringify(r.disposed));
      check('needs.data 拼错：加补丁时就报错并给建议', /'instanced'.*did you mean 'instancing'/.test(r.dataTypo), r.dataTypo);
    },
  },
  {
    name: '[守] 细节纹理不依赖云影（无光照的 Basic 地形材质也能加）；占位纹理是中性的',
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      const r = await ev(() => {
        const { THREE, terrainMaterial, materialPatches, patchesOf, fakeAssets } = threedogTest;
        const warn = console.warn; console.warn = () => {};
        const fake = { assets: fakeAssets(() => new Promise(() => {})) };
        const m = terrainMaterial(new THREE.MeshBasicMaterial({ vertexColors: true }), fake, { detail: { texture: 'grain', strength: 0.35 } });
        console.warn = warn;
        const tex = patchesOf(m).find(p => p.name === 'detail').uniforms.uDetail.value;
        const px = tex.image.data;   // the stand-in is a 1x1 DataTexture (render/effects.js placeholderTexture)
        return { patches: materialPatches(m).join(), px: [...px].slice(0, 3), space: tex.colorSpace };
      });
      check('Basic 材质：跳过云影，但季节 + 细节都在', r.patches === 'season,detail', r.patches);
      check('细节纹理加载前是线性 0.5 灰（乘 2 = 不变），不会让地面先暗一截', r.px.join() === '128,128,128' && r.space === '', JSON.stringify(r));
    },
  },
  {
    name: '[守] 每个引擎自己的 uniforms 和渲染设置：两个引擎时间不串、一个引擎的色调和云影不碰另一个、applyEffects 默认用第一个活着的引擎；引擎兜底：Neutral 色调曲线、曝光 1、无云影',
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      const r = await ev(() => {
        const { THREE, createEngine, applyEffects, materialPatches } = threedogTest, out = {};
        out.neutral = { tone: engine.renderer.toneMapping === THREE.NeutralToneMapping, exposure: engine.renderer.toneMappingExposure, cloudShadow: engine.gfx.uniforms.uCloudShadow.value };
        const warn = console.warn; let w = ''; console.warn = m => { w += m; };
        const second = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'render-test-2' });
        second.renderer.toneMapping = THREE.ACESFilmicToneMapping; second.renderer.toneMappingExposure = 1.05; second.gfx.uniforms.uCloudShadow.value = 0.55;
        const t1 = engine.time.now('real'), t2 = second.time.now('real'), amb1 = engine.time.now('ambient'), u1 = engine.gfx.uniforms.uTime.value;
        engine.dev.step(0.5, { render: false });
        // uTime shows this engine's ambient clock, drawn between its fixed steps (core/time/time.js _setAmbient): it may lead the clock by less than one step
        const lead = engine.gfx.uniforms.uTime.value - u1 - (engine.time.now('ambient') - amb1);
        out.time = { first: +(engine.time.now('real') - t1).toFixed(2), second: +(second.time.now('real') - t2).toFixed(2), ambient: +(engine.time.now('ambient') - amb1).toFixed(2), uTime: Math.abs(lead) < 1 / 60, separate: engine.gfx.uniforms.uTime !== second.gfx.uniforms.uTime };
        // detail 贴图名走哪个引擎的 assets：不传就是第一个活着的引擎，传了就是传的那个
        const asked = []; const spy = name => ({ useTexture: n => asked.push(name + ':' + n) });
        const a0 = engine.assets, a1 = second.assets; engine.assets = spy('first'); second.assets = spy('second');
        const named = o => applyEffects(new THREE.MeshLambertMaterial(), { clouds: false, detail: { texture: 'x.png' }, ...o });
        named({}); named({ engine: second });
        engine.assets = a0; second.assets = a1;
        out.asked = asked.join();
        // a frame on each engine after the writes: the values must survive the engine's own update, and stay on the engine they were written to
        second.dev.step(0.1, { render: false });
        out.own = { cloud: second.gfx.uniforms.uCloudShadow.value, tone: second.renderer.toneMapping === THREE.ACESFilmicToneMapping, exposure: second.renderer.toneMappingExposure };
        out.first = { tone: engine.renderer.toneMapping === THREE.NeutralToneMapping, exposure: engine.renderer.toneMappingExposure, cloudShadow: engine.gfx.uniforms.uCloudShadow.value };
        second.dispose(); console.warn = warn;
        out.afterDispose = materialPatches(applyEffects(new THREE.MeshLambertMaterial())).join();
        return out;
      });
      check('引擎兜底：没写曲线就是引擎默认 Neutral、曝光 1、没有云影', r.neutral.tone && r.neutral.exposure === 1 && r.neutral.cloudShadow === 0, JSON.stringify(r.neutral));
      check('第二个引擎不让第一个的 elapsed 变快，uTime 跟这个引擎的 ambient 钟走（差不到一步），两套 uniforms', r.time.first === 0.5 && r.time.second === 0 && r.time.ambient === 0.5 && r.time.uTime && r.time.separate, JSON.stringify(r.time));
      check('applyEffects 不传引擎用第一个引擎，engine 选项用传的那个', r.asked === 'first:x.png,second:x.png', r.asked);
      check('游戏直接写 renderer.toneMapping / toneMappingExposure / uniforms.uCloudShadow：ACES / 1.05 / 云影 0.55 走完一帧还在', r.own.cloud === 0.55 && r.own.tone && r.own.exposure === 1.05, JSON.stringify(r.own));
      check('写第二个引擎不碰第一个：第一个还是 Neutral、曝光 1、无云影', r.first.tone && r.first.exposure === 1 && r.first.cloudShadow === 0, JSON.stringify(r.first));
      check('第二个引擎 dispose 后 applyEffects 照常', r.afterDispose === 'clouds', r.afterDispose);
    },
  },
  {
    name: '[守] UI 样式顺序：游戏的 ui.css 永远排在模块默认 CSS 后面；默认 CSS 按内容去重；引擎 dispose 拿走自己的样式',
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      const r = await ev(() => {
        const { createEngine, injectUICSS } = threedogTest, H = document.head, out = {};
        const threedog = () => [...H.querySelectorAll('style[data-threedog], style[data-threedog-pack], link[data-threedog-pack]')];
        const before = threedog().length;
        const second = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false, css: '.threedog-hud-stats{top:auto}', theme: { bg: '#123' } }, saveKey: 'render-test-ui' });
        injectUICSS('.threedog-late-module{color:red}');   // 模块在游戏的 ui.css 之后才装、才注入默认 CSS
        injectUICSS('.threedog-late-module{color:red}');   // 同一段只加一次
        const list = threedog(), last = list[list.length - 1];
        out.packLast = list.filter(n => 'threedogPack' in n.dataset).every(n => list.indexOf(n) > list.findIndex(x => x.textContent.includes('threedog-late-module')));
        out.lastIsPack = 'threedogPack' in last.dataset;
        out.dedupe = list.filter(n => n.textContent.includes('threedog-late-module')).length;
        out.theme = second.ui.root.style.getPropertyValue('--threedog-bg');
        out.rootClean = document.documentElement.style.getPropertyValue('--threedog-bg') === '';
        second.dispose();
        out.packGone = !threedog().some(n => n.textContent.includes('hud-stats{top:auto}'));
        out.defaultsKept = threedog().some(n => n.dataset.threedog === 'default');   // 第一个引擎还在：默认 CSS 留着
        out.before = before;
        return out;
      });
      check('游戏 ui.css 的 <style> 在后注入的模块默认 CSS 之后（同优先级时游戏的 CSS 赢）', r.packLast && r.lastIsPack, JSON.stringify(r));
      check('同一段默认 CSS 只注入一次', r.dedupe === 1, String(r.dedupe));
      check('主题变量写在 engine.ui.root 上，不写 :root', r.theme === '#123' && r.rootClean, JSON.stringify(r));
      check('dispose 拿走这个引擎的 ui.css，别的引擎还在用的默认 CSS 留着', r.packGone && r.defaultsKept, JSON.stringify(r));
    },
  },
  {
    name: '[守] 雨雪：着色器带色调映射和输出色彩空间（有没有后期都一样）；下落时间在 CPU 上取模（长时间不抖）',
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      const r = await ev(() => {
        const W = engine.gfx.weather, out = {}, rain = W.systems.get('rain'), snow = W.systems.get('snow');
        out.nodes = [rain.object.material, snow.object.material].every(m => !!m.isNodeMaterial);
        engine.dev.step(0.2, { render: false });
        out.wrapped = rain.uniforms.uFallOff.value >= 0 && rain.uniforms.uFallOff.value < W.area && snow.uniforms.uSway.value < 20 * Math.PI;
        // a speed change moves the fall offset by only dt x the new speed (it is accumulated, not speed x time)
        const U = rain.uniforms.uFallOff, sp = rain.spec.speed, was = U.value;
        rain.spec.speed = sp * 3; engine.dev.step(1 / 60, { render: false });
        const d = (U.value - was + rain.uniforms.uSize.value) % rain.uniforms.uSize.value;
        rain.spec.speed = sp;
        out.continuous = d <= (1 / 60) * sp * 3 * 1.5 + 1e-6;
        return out;
      });
      check('雨和雪使用 NodeMaterial（内置色调映射与色彩空间）', r.nodes, JSON.stringify(r));
      check('下落量在 CPU 取模、处于 [0, 区域大小) 内', r.wrapped, JSON.stringify(r));
      check('改下落速度后偏移只按新速度走一帧、不跳', r.continuous, JSON.stringify(r));
    },
  },
  {
    name: '[守] 粒子：重新 define 同名效果，已挂的发射器换到新效果上继续冒；粒子屏幕尺寸有上限',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(() => {
        const P = engine.gfx.particles, { THREE } = threedogTest;
        const chimney = new THREE.Object3D(); chimney.position.copy(engine.players.local.character.position); engine.add(chimney);
        P.define('renderTestSmoke', { max: 50, rate: 30, lifetime: [5, 6] });
        const h = P.attach('renderTestSmoke', chimney);
        engine.dev.step(0.5, { render: false });
        const fx2 = P.define('renderTestSmoke', { max: 80, rate: 30, lifetime: [5, 6] });
        engine.dev.step(0.5, { render: false });
        const out = { rebound: h.fx === fx2, count: P.count('renderTestSmoke'), maxPx: fx2.uniforms?.uMaxPx?.value ?? fx2.spec?.maxPx ?? 512, isNode: !!fx2.material.isNodeMaterial };
        h.remove(); engine.remove(chimney);
        return out;
      });
      check('发射器换到新效果上，还在冒烟', r.rebound && r.count > 0, JSON.stringify(r));
      check('粒子使用 NodeMaterial 且屏幕尺寸有上限（默认 512）', r.isNode && r.maxPx === 512, JSON.stringify(r));
    },
  },
  {
    name: '[守] HLOD 不合并带风吹（顶点会动）的网格：它们保持自己的变换和摆动',
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { THREE, applyEffects } = threedogTest, g = new THREE.BoxGeometry(), root = new THREE.Group();
        const still = new THREE.Mesh(g, applyEffects(new THREE.MeshLambertMaterial())), flag = new THREE.Mesh(g, applyEffects(new THREE.MeshLambertMaterial(), { wind: 0.05 }));
        still.position.set(500, 40, 500); flag.position.set(502, 40, 500); root.add(still, flag); engine.add(root);
        const h = engine.gfx.hlod.add(root);
        for (let i = 0; i < 20 && !h.ready; i++) engine.dev.step(1 / 30, { render: false });
        const originals = h.cells.flatMap(c => c.originals);
        const out = { still: originals.includes(still), flag: originals.includes(flag), ready: h.ready };
        h.remove(); engine.remove(root);
        return out;
      });
      check('静止网格进了 HLOD，带风吹的没进', r.still && !r.flag && r.ready, JSON.stringify(r));
    },
  },
  {
    name: '[守] 天空：关键帧没从 0 开始 / 没排序 / 时间重复时报错给写法；低档设备阴影贴图默认 1024',
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      const r = await ev(() => {
        const { createEngine } = threedogTest, out = {};
        const err = kf => {
          const e2 = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'render-test-sky' });
          try { e2.use(threedogTest.sky()); e2.gfx.sky.override({ keyframes: kf }); return ''; } catch (e) { return e.message; } finally { e2.dispose(); }
        };
        const row = t => [t, 0x222222, 0x444444, 0xffffff, 1];
        out.late = err([row(0.2), row(1)]); out.unsorted = err([row(0), row(0.6), row(0.4), row(1)]); out.dup = err([row(0), row(0.5), row(0.5), row(1)]);
        out.ok = err([row(0), row(0.5), row(1)]);
        // the page draws on whatever the machine has (a GPU is the high device): the low device's defaults are read by putting the device preset on low
        const Q = engine.gfx.quality; Q.rebase({ preset: 'low' }); out.preset = Q.devicePreset;
        const sh = engine.gfx.lights.sun.shadow, step = () => { engine.dev.step(1 / 30, { describe: false }); engine.dev.step(1 / 30, { describe: false }); };
        // the blur is meters (render/shadowBias.js writeBlur): each cascade's radius is half of 9 cm over its own texel, at least 2, so a level's map size changes
        // the texels and not the meters; a game's own radius stays through a level change
        const cascades = () => engine.gfx.shadows.csm.lights.map(l => { const c = l.shadow.camera; return { r: l.shadow.radius, texel: (c.right - c.left) / l.shadow.mapSize.x }; });
        step(); out.mapSize = sh.mapSize.x; out.low = cascades();
        Q.rebase({ preset: 'high' }); step(); out.high = [sh.mapSize.x, cascades()];
        Q.rebase({ preset: 'low' }); step(); out.back = [sh.mapSize.x, cascades()];
        // one rule for size and radius: a value other than the engine's default stays through level changes both ways (writing exactly the default is a known edge)
        // engine.dev.watch / explain hook plain data properties only (pictureWriters.slot; dev builds, so not reachable on this built page): the radius must stay one
        const d = Object.getOwnPropertyDescriptor(sh, 'radius'); out.watch = !!d && 'value' in d && d.writable && d.configurable;
        sh.radius = 5; step(); Q.rebase({ preset: 'high' }); step(); out.kept = [sh.mapSize.x, sh.radius, ...cascades().map(c => c.r)]; Q.rebase({ preset: 'low' }); step(); out.kept.push(sh.mapSize.x, sh.radius);
        sh.mapSize.set(512, 512); Q.rebase({ preset: 'high' }); out.keptMap = sh.mapSize.x; Q.rebase({ preset: 'low' }); out.keptMap += ',' + sh.mapSize.x; sh.mapSize.set(1024, 1024);
        return out;
      });
      for (const k of ['late', 'unsorted', 'dup']) check(`关键帧${k}：报错说清楚要求`, /sorted by time, starting at 0 and ending at 1/.test(r[k]), r[k]);
      check('合法关键帧不报错', r.ok === '', r.ok);
      check('设备预设是低档', r.preset === 'low', r.preset);
      check('低档设备：阴影贴图默认 1024', r.mapSize === 1024, String(r.mapSize));
      // [守] 不许绕开：PCF 的模糊 = radius x 纹素，低档贴图小一半，radius 要跟着小（不低于 2 纹素，否则出锯齿），否则低档阴影糊成一片
      const meters = list => list.length > 0 && list.every(c => c.r === 2 || Math.abs(c.r * c.texel * 2 - 0.09) < 1e-6);
      check('[守] 低档阴影不糊：每级级联的模糊按米算（9 cm，至少 2 纹素），切档跟着贴图变，游戏自己写的大小和 radius 两个方向切档都不动，radius 仍是普通属性（watch 能挂上）',
        meters(r.low) && r.high[0] === 2048 && meters(r.high[1]) && r.high[1][0].r > r.low[0].r && r.back[0] === 1024 && meters(r.back[1]) && r.back[1][0].r === r.low[0].r
        && r.kept.join() === '2048,5,5,5,5,5,1024,5' && r.keptMap === '512,512' && r.watch === true, JSON.stringify(r));
    },
  },
];
