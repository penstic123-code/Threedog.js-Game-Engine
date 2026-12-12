// Appearance open points (sky clouds, terrain ground color, vegetation): defaults draw what they always drew, new
// parameters take effect, replacement GLSL compiles, and the settings survive the worker boundary.
// Sky pixel checks render the dome material into a small render target and compare bytes.

export const specs = [
  {
    name: '[守] 天空云：horizon / fade / opacity / noise 参数生效；cumulus 与自定义 TSL 编译通过且画面不同；错误写法报错给改法',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { THREE, createEngine, sky } = threedogTest, R = engine.renderer, out = {};
        const rt = new THREE.WebGLRenderTarget(24, 24), cam = new THREE.PerspectiveCamera(100, 1, 0.1, 1000);
        const shot = async (mat, pitch) => {
          const sc = new THREE.Scene(), m = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), mat);
          m.scale.setScalar(500); m.frustumCulled = false; sc.add(m);
          cam.rotation.set(pitch, 0.4, 0, 'YXZ');
          let err = ''; const e0 = console.error; console.error = (...a) => { err += a.join(' '); };
          R.setRenderTarget(rt); R.render(sc, cam);
          const bytes = await R.readRenderTargetPixelsAsync(rt, 0, 0, 24, 24);
          R.setRenderTarget(null); console.error = e0;
          return { px: Array.from(bytes).join(','), err: err.slice(0, 400) };
        };
        const make = clouds => {
          const e = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'appearance-sky' });
          try { e.use(sky({ clouds: { coverage: 1, ...clouds } })); } catch (err) { e.dispose(); return { error: err.message }; }
          e.gfx.uniforms.uWeatherCloud.value = 0.6; e.gfx.uniforms.uTime.value = 40; e.gfx.sky.uniforms.uNight.value = 0.2;
          return { e, mat: e.gfx.sky.dome.material };
        };
        const base = make({});
        const cloudy = (await shot(base.mat, 0.5)).px;
        base.e.gfx.uniforms.uWeatherCloud.value = 0; const clear = (await shot(base.mat, 0.5)).px; base.e.gfx.uniforms.uWeatherCloud.value = 0.6;
        out.hasClouds = cloudy !== clear;
        out.defaults = ['uCloudHorizon', 'uCloudOpacity', 'uCloudSoft', 'uCloudRelief'].map(k => base.e.gfx.sky.uniforms[k].value).join() + '|' + base.e.gfx.sky.uniforms.uCloudFade.value.toArray() + '|' + base.e.gfx.sky.uniforms.uCloudMul.value.toArray() + '|' + base.e.gfx.sky.uniforms.uCloudWeights.value.toArray();
        // parameters take effect, shown by a different picture with the same coverage and no compile error
        const param = async (clouds) => { const m = make(clouds), s = await shot(m.mat, 0.9); m.e.dispose(); return s; };
        const ref = (await shot(base.mat, 0.9)).px;
        out.horizon = (await param({ horizon: 0.8 })).px !== ref;
        out.opacity = (await param({ opacity: 0.3 })).px !== ref;
        out.fade = (await param({ fade: [0.2, 0.9] })).px !== ref;
        out.noise = (await param({ noise: { weights: [0.2, 0.4, 0.4], scales: [4, 9] } })).px !== ref;
        const cum = make({ kind: 'cumulus' }), cs = await shot(cum.mat, 0.9);
        out.cumulus = { err: cs.err, differs: cs.px !== ref };
        cum.e.gfx.sky.uniforms.uSunDir.value.set(1, 0.5, 0).normalize(); const sunA = (await shot(cum.mat, 0.9)).px;
        cum.e.gfx.sky.uniforms.uSunDir.value.set(-1, 0.5, 0).normalize();
        out.cumulusSun = (await shot(cum.mat, 0.9)).px !== sunA;   // lighting follows the sun direction
        const hook = (h) => { const x = make({}); if (x.error) return x; try { x.e.gfx.sky.clouds(h); } catch (err) { x.e.dispose(); return { error: err.message }; } return { e: x.e, mat: x.e.gfx.sky.dome.material }; };
        const cust = hook({ tsl: ({ dir, lit, shade, cover, tsl: T, uniforms }) => {
          const n = dir.x.mul(3).sin().mul(0.5).add(0.5);
          return T.vec4(T.mix(shade, lit, n).mul(uniforms.uTint), T.smoothstep(T.float(1).sub(cover), 1, n));
        }, uniforms: { uTint: new THREE.Color(1, 0.5, 0.5) } });
        const ct = await shot(cust.mat, 0.9);
        out.custom = { err: ct.err, differs: ct.px !== ref, hasUniform: !!cust.e.gfx.sky.uniforms.uTint };
        out.errKind = make({ kind: 'cumulous' }).error;
        out.errUniform = hook({ tsl: ({ tsl: T }) => T.vec4(1, 1, 1, 0), uniforms: { uBad: 'red' } }).error;
        for (const x of [base, cum, cust]) x.e?.dispose();
        rt.dispose();
        return out;
      });
      check('云确实画出来了', r.hasClouds);
      check('默认参数 = 旧写死值（0.08 / 0.9 / 0.3、渐隐 0-0.18、倍率 2.7 6.1、权重 .6 .3 .1）', r.defaults === '0.08,0.9,0.3,5|0,0.18|2.7,6.1|0.6,0.3,0.1', r.defaults);
      check('horizon / opacity / fade / noise 参数各自改变画面', r.horizon && r.opacity && r.fade && r.noise, JSON.stringify([r.horizon, r.opacity, r.fade, r.noise]));
      check("kind: 'cumulus' 编译通过、画面不同于默认", r.cumulus.err === '' && r.cumulus.differs, JSON.stringify(r.cumulus));
      check('cumulus 受光随太阳方向变化', r.cumulusSun);
      check('engine.gfx.sky.clouds({ tsl, uniforms }) 编译通过、画面不同，uniform 在 sky.uniforms 里', r.custom.err === '' && r.custom.differs && r.custom.hasUniform, JSON.stringify(r.custom));
      check('kind 写错：报错并给出可选值与相近名', /kind 'cumulous'.*'plane' \| 'cumulus'.*did you mean 'cumulus'/.test(r.errKind), r.errKind);
      check('uniforms 类型不支持：报错说明可用类型', /uniforms\.uBad must be a number/.test(r.errUniform), r.errUniform);
    },
  },
  {
    name: '[守] 地面着色：terrain({ variation }) 默认逐位等于旧写法；blend / jitter / patches 生效；配置能 structuredClone 进 worker 且结果相同；自定义地面材质（贴图 + 三向投影补丁）跨区块无缝并能编译',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(() => {
        const { THREE, createTerrain, terrainMaterial, applyEffects } = threedogTest, R = engine.renderer, out = {};
        const base = { seed: 5, colors: { a: 0x4a7c3a, b: 0x6a9c4a, r: 0x777777 }, biomeColors: { default: ['a', 'b'] }, steep: [{ maxNormalY: 0.7, colors: ['r'] }],
          height: '(x,z,n)=>n.fbm(x*0.02,z*0.02,3)*12' };
        const hash = c => { let h = 0; for (const k of ['col', 'pos']) for (const v of c[k]) h = (h * 31 + Math.round(v * 1e6)) | 0; return h; };
        // meshChunk, the bare mesh: buildChunk adds skirts under the border, which are not part of what these goldens hold
        // golden values computed with the pre-variation terrainGen (same config), so "default unchanged" is checked against the old code, not itself
        out.smooth = hash(createTerrain({ ...base, shading: 'smooth' }).meshChunk(1, -2));
        out.flat = hash(createTerrain({ ...base, shading: 'flat' }).meshChunk(1, -2));
        const cfg = (v) => ({ ...base, shading: 'smooth', variation: v });
        const h = v => hash(createTerrain(cfg(v)).meshChunk(1, -2));
        out.emptyVar = h({}) === out.smooth;
        out.blend = h({ blend: { size: 10 } }) !== out.smooth && h({ blend: { strength: 2 } }) !== out.smooth;
        out.jitter = h({ jitter: { size: 0.5, min: 0.8, range: 0.3 } }) !== out.smooth;
        out.patches = h({ patches: { size: 90, strength: 0.3 } }) !== out.smooth;
        out.levels = h({ patches: { size: 90, strength: 0.3, levels: 4 } }) !== h({ patches: { size: 90, strength: 0.3 } });
        out.tint = h({ patches: { size: 90, strength: 0.5, tint: 0xff0000 } }) !== h({ patches: { size: 90, strength: 0.5 } });
        const v = { patches: { size: 60, strength: 0.3, levels: 3, tint: 0x884422 }, blend: { size: 12, strength: 1.5 }, jitter: { size: 0.5, min: 0.9, range: 0.1 } };
        out.worker = hash(createTerrain(structuredClone(cfg(v))).meshChunk(1, -2)) === h(v);   // the Worker receives exactly this clone
        // custom ground material: texture map on the chunk uv, and a triplanar patch from the world position
        const T = createTerrain({ seed: 1, height: '(x,z,n)=>0', shading: 'smooth' });
        const a = T.meshChunk(0, 0), b = T.meshChunk(1, 0), c = T.meshChunk(0, 1), CH = T.CHUNK;
        let seam = true;   // every vertex's uv equals world xz / chunk size, so the neighbour's first column has the same uv as this one's last
        for (const [ch, ox, oz] of [[a, 0, 0], [b, CH, 0], [c, 0, CH]]) for (let i = 0; i < ch.pos.length / 3; i++)
          if (Math.abs(ch.uv[i * 2] - (ox + ch.pos[i * 3]) / CH) > 1e-6 || Math.abs(ch.uv[i * 2 + 1] - (oz + ch.pos[i * 3 + 2]) / CH) > 1e-6) seam = false;
        const maxU = Math.max(...a.uv.filter((_, i) => i % 2 === 0)), minU = Math.min(...b.uv.filter((_, i) => i % 2 === 0));
        const maxV = Math.max(...a.uv.filter((_, i) => i % 2 === 1)), minV = Math.min(...c.uv.filter((_, i) => i % 2 === 1));
        out.uvSeam = seam && Math.abs(maxU - 1) < 1e-6 && Math.abs(minU - 1) < 1e-6 && Math.abs(maxV - 1) < 1e-6 && Math.abs(minV - 1) < 1e-6;
        const px = 32, data = new Uint8Array(px * px * 4);
        for (let i = 0; i < px * px; i++) { const n = (Math.sin(i % px * 0.7) + Math.sin(Math.floor(i / px) * 0.5) + 2) / 4 * 255; data.set([n, n * 0.8, n * 0.6, 255], i * 4); }
        const map = new THREE.DataTexture(data, px, px); map.wrapS = map.wrapT = THREE.RepeatWrapping; map.colorSpace = THREE.SRGBColorSpace; map.repeat.set(8, 8); map.needsUpdate = true;
        const triplanar = { name: 'triplanar', tsl: { color: c => {
          const T = c.tsl, wp = T.positionWorld.mul(0.1), n = T.normalWorld.abs();
          const w = n.div(n.x.add(n.y).add(n.z).max(1e-4));
          const col = T.texture(map, wp.zy).rgb.mul(w.x).add(T.texture(map, wp.xz).rgb.mul(w.y)).add(T.texture(map, wp.xy).rgb.mul(w.z));
          return T.vec4(c.color.rgb.mul(col), c.color.a);
        } } };
        const mats = [terrainMaterial(new THREE.MeshLambertMaterial({ vertexColors: true, map }), { assets: {} }),
          terrainMaterial(applyEffects(new THREE.MeshLambertMaterial({ vertexColors: true }), { clouds: false, patches: [triplanar] }), { assets: {} })];
        const err0 = console.error; let logged = ''; console.error = (...x) => { logged += x.join(' '); };
        const sc = new THREE.Scene(), cam = new THREE.OrthographicCamera(-CH, CH, CH, -CH, 1, 500); cam.position.set(CH, 100, CH / 2); cam.lookAt(CH, 0, CH / 2);
        sc.add(new THREE.HemisphereLight(0xffffff, 0x888888, 2));
        mats.forEach((m, k) => [[a, 0], [b, CH]].forEach(([ch, ox]) => {
          const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(ch.pos, 3)); g.setAttribute('normal', new THREE.BufferAttribute(ch.nor, 3));
          g.setAttribute('color', new THREE.BufferAttribute(ch.col, 3)); g.setAttribute('uv', new THREE.BufferAttribute(ch.uv, 2));
          const mesh = new THREE.Mesh(g, m); mesh.position.set(ox, 0, 0); sc.add(mesh);
        }));
        const rt = new THREE.WebGLRenderTarget(64, 32); R.setRenderTarget(rt); R.render(sc, cam); R.setRenderTarget(null); rt.dispose();
        console.error = err0;
        out.errors = logged.slice(0, 300);
        return out;
      });
      check('默认地面颜色逐位等于旧写法（smooth / flat 两种着色的区块颜色+位置哈希）', r.smooth === 770401374 && r.flat === -1268058350, `${r.smooth} ${r.flat}`);
      check('variation: {} 与不写一样', r.emptyVar);
      check('blend.size / blend.strength / jitter / patches / levels / tint 各自改变区块颜色', r.blend && r.jitter && r.patches && r.levels && r.tint, JSON.stringify(r));
      check('variation 经 structuredClone（worker 配置）后结果相同', r.worker);
      check('地面 uv = 世界 xz / 区块大小：相邻区块在接缝处 uv 相等（贴图平铺跨区块无缝）', r.uvSeam);
      check('自定义地面材质（map 和三向投影补丁）带云影 / 季节后能编译渲染，无报错', r.errors === '', r.errors);
    },
  },
  {
    name: '[守] 风摆：1 万株草（一个 InstancedMesh）= 1 次 draw call（附耗时）',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { THREE, applyEffects } = threedogTest, R = engine.renderer, out = {};
        const rt = new THREE.WebGLRenderTarget(48, 48);
        const blade = new THREE.ConeGeometry(0.15, 2, 3).translate(0, 1, 0);
        const colors = new Float32Array(blade.attributes.position.count * 3).fill(0.6); blade.setAttribute('color', new THREE.BufferAttribute(colors, 3));
        const N = 10000, bench = async (wind) => {
          const sc = new THREE.Scene(); sc.add(new THREE.HemisphereLight(0xffffff, 0x888888, 2));
          const m = applyEffects(new THREE.MeshLambertMaterial({ vertexColors: true }), { wind, clouds: false });
          const im = new THREE.InstancedMesh(blade, m, N), mat = new THREE.Matrix4();
          for (let i = 0; i < N; i++) im.setMatrixAt(i, mat.makeTranslation((i % 100) - 50, 0, Math.floor(i / 100) - 50));
          im.frustumCulled = false; sc.add(im);
          const c2 = new THREE.PerspectiveCamera(60, 1, 0.1, 400); c2.position.set(0, 12, 40); c2.lookAt(0, 0, 0);
          R.setRenderTarget(rt); R.render(sc, c2);   // warm-up: compile + upload
          R.info.reset(); const t0 = performance.now();
          for (let i = 0; i < 5; i++) R.render(sc, c2);
          await R.readRenderTargetPixelsAsync(rt, 0, 0, 1, 1);   // wait for the GPU, otherwise this times only the CPU side
          const ms = (performance.now() - t0) / 5, calls = R.info.render.drawCalls / 5, tris = R.info.render.triangles / 5;
          R.setRenderTarget(null); im.dispose(); m.dispose();
          return { ms: +ms.toFixed(1), calls, tris };
        };
        out.none = await bench(0); out.wind = await bench(0.3);
        rt.dispose();
        return out;
      });
      check('1 万株草（一个 InstancedMesh）每帧 1 次 draw call；耗时（软件渲染，只看相对值）：无风 / 默认风', r.none.calls === 1 && r.wind.calls === 1, JSON.stringify([r.none, r.wind]));
    },
  },
];
