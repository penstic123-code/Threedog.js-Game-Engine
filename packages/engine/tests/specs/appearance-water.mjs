// Water and weather drawing hooks (recipes/18): parameters take effect, wrong settings throw or warn with the fix.

const HELPERS = `
  const { THREE, createEngine, water, weather, sky } = threedogTest;
  const R = engine.renderer;
  const make = (_, mods) => {
    const e = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'appearance-water' });
    try { e.use(...mods); } catch (err) { e.dispose(); return { error: err.message }; }
    return { e };
  };
  const shot = async (what, cam, size = 32) => {
    const rt = new THREE.WebGLRenderTarget(size, size), sc = new THREE.Scene();
    sc.background = new THREE.Color(0x203040);
    sc.add(new THREE.HemisphereLight(0xffffff, 0x445566, 1.5));
    const sun = new THREE.DirectionalLight(0xffffff, 2); sun.position.set(5, 10, 3); sc.add(sun);
    sc.add(what.isMaterial ? new THREE.Mesh(new THREE.PlaneGeometry(40, 40, 40, 40).rotateX(-Math.PI / 2), what) : what);
    let err = ''; const e0 = console.error; console.error = (...a) => { err += a.join(' '); };
    R.setRenderTarget(rt); R.render(sc, cam);
    const bytes = await R.readRenderTargetPixelsAsync(rt, 0, 0, size, size);
    R.setRenderTarget(null); console.error = e0; rt.dispose();
    return { px: Array.from(bytes).join(','), err: err.slice(0, 400) };
  };
`;
const page = fn => new Function(`${HELPERS}\nreturn (${fn})();`);

export const specs = [
  {
    name: '[守] 水面外观：depthColor / foam 生效；写错报错给改法',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(page(async () => {
        const out = {}, cam = new THREE.PerspectiveCamera(60, 1, 0.1, 200); cam.position.set(0, 6, 14); cam.lookAt(0, 0, 0);
        const at = (shader, opts = {}) => { const m = make({}, [water({ sea: false, ...opts })]); if (m.error) return m; m.e.gfx.uniforms.uTime.value = 37.5;
          try { m.e.gfx.water.setShader(shader); } catch (err) { m.e.dispose(); return { error: err.message }; } return m; };
        const def = at({}).e;
        const base = await shot(def.gfx.water.material, cam);
        out.err0 = base.err;
        const differs = async shader => { const m = at(shader); if (m.error) return m.error; const s = await shot(m.e.gfx.water.material, cam); m.e.dispose(); return s.err || (s.px !== base.px); };
        out.depthView = await differs({ depthColor: { shallow: 0x55ddcc, deep: 0x082040 } });
        out.depthWave = await differs({ depthColor: { shallow: 0x55ddcc, deep: 0x082040, by: 'wave' } });
        out.foam = await differs({ foam: { color: 0xffffff, start: 0.2, end: 0.6 } });
        out.badBy = at({ depthColor: { by: 'veiw' } }).error;
        const badFoam = at({ foam: { colour: 0xffffff } }); badFoam.e?.dispose();
        out.badKey = badFoam.error ?? ''; out.badKeyBuilt = !!badFoam.e;
        try { const m = make({}, [water({ sea: false, segmnets: 8 })]); m.e?.dispose(); out.optKey = ''; } catch (err) { out.optKey = err.message; }
        def.dispose();
        return out;
      }));
      check('默认水面无编译错误', !r.err0, r.err0);
      check('depthColor 按视角 / 按波高、foam 波峰泡沫都改变画面且能编译', r.depthView === true && r.depthWave === true && r.foam === true, JSON.stringify([r.depthView, r.depthWave, r.foam]));
      check('写错：by 拼错报错给可选值', /did you mean 'view'/.test(r.badBy || ''), String(r.badBy));
      check('写错键：shader({ foam }) / water() 选项拼错开发时报错，给近似名', /colour/.test(r.badKey) && /`color`/.test(r.badKey) && !r.badKeyBuilt && /segmnets/.test(r.optKey) && /`segments`/.test(r.optKey), `${r.badKey} | ${r.optKey}`);
    },
  },
  {
    name: '[守] 天气粒子：形状 / 大小 / 密度曲线 / 速度 / 颜色生效；闪电外观可换；engine.gfx.weather.defineField 注册自己的粒子；写错报错给改法',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(page(async () => {
        const out = {}, cam = new THREE.PerspectiveCamera(70, 1, 0.1, 100); cam.position.set(3, 2, 5); cam.updateMatrixWorld();
        const types = { clear: {}, wet: { rain: 1, snow: 1, wind: 1.5 }, ashfall: { ash: 1 } };
        const at = (wst, opts = {}) => { let m; try { m = make({}, [sky(), weather({ types, start: 'wet', particles: 3000, ...wst, ...opts })]); } catch (x) { return { error: x.message }; } if (m.error) return m;
          m.e.dev.step(0.3, { render: false }); m.e.gfx.weather.apply(cam); return m; };
        const sys = (e, k) => e.gfx.weather.systems.get(k);
        const def = at({}).e, rain = sys(def, 'rain'), snow = sys(def, 'snow');
        const px = async o => { const p = o.parent, vis = o.visible, fc = o.frustumCulled; o.visible = true; o.frustumCulled = false; const res = await shot(o, cam, 48); o.visible = vis; o.frustumCulled = fc; if (p) p.add(o); return res; };
        const r0 = await px(rain.object), s0 = await px(snow.object);
        const n = def.gfx.weather.particles; const busy = q => new Set(q.px.split(',')).size > 4;
        out.ok = busy(r0) && busy(s0) && !r0.err && !s0.err;
        out.err0 = r0.err + s0.err;
        out.drawn = rain.object.visible && snow.object.visible && rain.object.geometry.drawRange.count === n * 2;
        // parameters
        const look = at({ rain: { color: 0xff2020, length: 2, speed: 5, density: a => a * 0.25 }, snow: { shape: 'soft', size: 60, maxSize: 20, sway: 4 } }).e;
        const lr = sys(look, 'rain'), ls = sys(look, 'snow');
        out.density = lr.object.geometry.drawRange.count === Math.floor(n * 0.25) * 2;
        out.params = lr.uniforms.uLen.value === 2 && ls.uniforms.uSwayAmp.value === 4 && ls.uniforms.uPx.value === 60 && (await px(lr.object)).px !== r0.px && (await px(ls.object)).px !== s0.px;
        out.points = !sys(at({ rain: { shape: 'square', size: 30 } }).e, 'rain').object.isLineSegments;
        // game-defined systems
        const g = at({}).e;
        const ash = g.gfx.weather.defineField('ash', { shape: 'soft', color: 0x555555, size: 14, speed: 0.8, sway: 3 }).system;
        g.weather.set('ashfall', { seconds: 0.01 }); g.dev.step(0.2, { render: false }); g.gfx.weather.apply(cam);
        out.ash = ash.object.parent === g.scene && ash.object.name === 'weather-ash' && ash.object.visible && !(await px(ash.object)).err;
        // a system of the game's own: it adds its Object3D and reads weather.current; the engine neither adds nor shows it, and rain keeps its own system
        const own = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1)); g.scene.add(own);
        own.visible = g.weather.current.ash > 0.02;
        out.own = own.parent === g.scene && own.visible && g.weather.current.ash > 0.9 && !!g.gfx.weather.systems.get('ash');
        g.gfx.weather.defineField('rain', { shape: 'square', size: 30 });
        out.replaced = !g.gfx.weather.systems.get('rain').object.isLineSegments && !g.scene.getObjectByName('weather-rain')?.isLineSegments;
        out.zero = at({}, { types: { clear: {}, dusk: { grey: 0.4 } }, start: 'clear' }).e.gfx.weather.systems.size === 0;
        const bare = make({}, [weather({ types, start: 'wet', particles: 40, rain: { count: 30 } })]);
        if (bare.e) { bare.e.dev.step(0.3, { render: false }); bare.e.gfx.weather.apply(cam); }
        out.noSky = { error: bare.error, rain: sys(bare.e, 'rain')?.count, snow: sys(bare.e, 'snow')?.count, shown: sys(bare.e, 'rain')?.object.visible };
        bare.e?.dispose();
        const err = fn => { try { fn(); return ''; } catch (e) { return e.message; } };
        out.badField = err(() => g.gfx.weather.defineField('ahs', {}));
        out.badShape = at({ snow: { shape: 'sqare' } }).error;
        out.badDensity = at({ rain: { density: 0.5 } }).error;
        out.badKey = [at({ rain: { colour: 0xffffff } }), at({ overcastColr: 1 })].map(m => { m.e?.dispose(); return String(m.error ?? ''); }).join(' | ');
        for (const e of [def, look, g]) e.dispose();
        return out;
      }));
      check('默认雨（线）和雪（圆点）渲染有像素、无编译错误；雨按密度曲线画满', r.ok && r.drawn, r.err0);
      check('密度曲线、长度、颜色、大小、飘移、soft 形状生效；square 形状把雨换成点', r.density && r.params && r.points, JSON.stringify([r.density, r.params, r.points]));
      check('weather.defineField：自己的字段画粒子；游戏自己的 Object3D 读 weather.current，引擎不管；同名替换内置雨；不用就不建', r.ash && r.own && r.replaced && r.zero, JSON.stringify([r.ash, r.own, r.replaced, r.zero]));
      check('[guard] weather without a sky module draws its particles; weather({ particles }) and rain.count stand as given', !r.noSky.error && r.noSky.rain === 30 && r.noSky.snow === 40 && r.noSky.shown, JSON.stringify(r.noSky));
      check('写错：字段不存在列出可用字段；形状拼错给近似名；density 不是函数给写法', /ashfall: \{ ahs: 1 \}/.test(r.badField) && /did you mean 'square'/.test(r.badShape || '') && /density: a => a \* a/.test(r.badDensity || ''), `${r.badField} | ${r.badShape} | ${r.badDensity}`);
      check('写错键：weather({ rain }) / weather() 拼错提示近似名', /`color`/.test(r.badKey) && /overcastColor/.test(r.badKey), r.badKey);
    },
  },
  {
    // 不许绕开: rain and snow must not fall through a roof into a house (inventory R14); the open side must keep all of its particles
    name: '[guard] weather under a roof: rain and snow stop at the first static surface overhead, the open side keeps its particles, a removed roof lets them through',
    url: '/tests/weather-roof/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const r = await ev(() => window.weatherRoofRun());
      console.log('  weather under a roof:', JSON.stringify(r));
      for (const k of ['wet', 'snowy']) {
        const { roofed, open, drawn, after } = r[k], j = JSON.stringify(r[k]);
        check(`${k}: the overhead map was drawn, and drawn again when the roof left and came back`, drawn.draws >= 1 && after.draws >= drawn.draws + 2, j);
        check(`${k}: under the roof (left half) ${roofed.left} lit pixels (none), with the roof gone ${open.left} (over 200)`, roofed.left === 0 && open.left > 200, j);
        check(`${k}: the open side (right half) keeps its particles: ${roofed.right} with the roof, ${open.right} without (within 10%)`, roofed.right > 200 && Math.abs(roofed.right - open.right) <= 0.1 * open.right, j);
      }
    },
  },
  {
    name: '[守] 水面没有雾时反射天空地平线色：没写雾的夜里水面不发亮；没有天空才用灰色',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(page(() => {
        const a = make({}, [sky(), water({ sea: false })]).e, b = make({}, [water({ sea: false })]).e;
        const out = { sky: a.gfx.water._reflects() === a.gfx.uniforms.uSkyHorizon.value, grey: b.gfx.water._reflects().getHex() === 0xcccccc };
        a.scene.fog = new THREE.Fog(0x123456, 1, 2); out.fog = a.gfx.water._reflects() === a.scene.fog.color;
        a.dispose(); b.dispose();
        return out;
      }));
      check('雾优先，没雾跟天空的地平线色，没天空才是灰色', r.sky && r.grey && r.fog, JSON.stringify(r));
    },
  },
];
