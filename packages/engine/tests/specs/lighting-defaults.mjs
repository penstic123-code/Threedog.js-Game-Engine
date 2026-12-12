// [守] 引擎默认光照（demo 第 1 轮发现 1 和 13）。
// 一、昼夜亮度：装了 calendar + sky，夜里 MeshStandardMaterial 的地面必须明显比白天暗。
// 以前底线的中性房间环境图强度恒定 0.5，不跟时间走，夜里把整条街照得跟白天一样；现在房间图在天空下跟着 keyframes 的环境光列变暗。
// 守的是"不许绕开"：真渲染一张 PBR 地面量亮度（不是只读 scene.environmentIntensity），默认 keyframes 和风格自己很暗的夜 keyframes 各一次；
// describe().look.env.source 要说出是哪张图、跟不跟时间；游戏直接写 scene.environmentIntensity 时引擎让出、不再改它。
// 二、贴地阴影：sun 阴影的 bias 是阴影相机 0-1 深度里的量，深度范围是几百米，旧默认 -0.0006 约等于十几到二十几 cm，
// 离地 25 cm 以内的东西（角色身体、箱子底）在地上没有影子。守法：一块离地 10 cm 的薄板，只进阴影图不进画面，量它在地上的影子深浅；sky 和无 sky 底线各一次。

const PAGE = '/tests/threads/';

export const specs = [
  {
    // [guard] one default ambient source (render/lights.js): without a sky the engine's only fill is a sky-ground map on scene.environment whose irradiance
    // is the old hemisphere light's, E(n) = 0.95 * (G + (1 - G) * (1 + n.y) / 2) with G = linear #606060. Measured, not read: a white Lambert plane per normal,
    // sun off, drawn straight into a half-float target (no tone curve, no exposure, no AO, no GI), linear radiance x PI = irradiance.
    // A HemisphereLight of the same colours in a lights: false engine is measured the same way as the reference the map replaces
    name: '[guard] default ambient: one sky-ground map gives the hemisphere irradiance (0.950 / 0.531 / 0.111 up / side / down), one bake, owned and given way',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, THREE } = threedogThreads, T = threedogThreads.all;
        const N = { up: [0, 1, 0], down: [0, -1, 0], px: [1, 0, 0], nx: [-1, 0, 0], pz: [0, 0, 1], nz: [0, 0, -1], upDiag: [1, 1, 0], downDiag: [0, -1, 1] };
        const measure = async E => {
          const R = E.renderer, rt = new THREE.RenderTarget(4, 4, { type: THREE.HalfFloatType }), out = {};
          const plane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshLambertMaterial({ color: 0xffffff })); E.scene.add(plane);
          const cam = new THREE.OrthographicCamera(-0.25, 0.25, 0.25, -0.25, 0.1, 10);
          for (const [k, n] of Object.entries(N)) {
            const v = new THREE.Vector3(...n).normalize();
            plane.lookAt(v); cam.up.set(0, Math.abs(v.y) > 0.99 ? 0 : 1, Math.abs(v.y) > 0.99 ? 1 : 0); cam.position.copy(v).multiplyScalar(2); cam.lookAt(0, 0, 0);
            R.setRenderTarget(rt); R.render(E.scene, cam); const px = await R.readRenderTargetPixelsAsync(rt, 0, 0, 4, 4); R.setRenderTarget(null);
            out[k] = [0, 1, 2].map(c => +(THREE.DataUtils.fromHalfFloat(px[5 * 4 + c]) * Math.PI).toFixed(4));
          }
          plane.removeFromParent(); plane.geometry.dispose(); plane.material.dispose(); rt.dispose();
          return out;
        };
        const PM = THREE.PMREMGenerator.prototype, from = PM.fromScene; let bakes = 0;
        PM.fromScene = function (...a) { bakes++; return from.apply(this, a); };
        try {
          const E = mk(T.createEngine, 'amb-default', { autoExposure: false });
          await E.start(); E.gfx.lights.sun.intensity = 0;
          const env = E._defaultEnv, startBakes = bakes, map = await measure(E);
          E.scene.environmentIntensity = 0; const zero = await measure(E); E.scene.environmentIntensity = 1;
          for (const preset of ['low', 'ultra', 'medium']) { E.gfx.quality.rebase({ preset }); E.dev.step(1 / 30); }
          const tiers = { same: E._defaultEnv === env && E.scene.environment === env.texture, bakes: bakes - startBakes, size: env.texture.image?.width ?? env.target.width };
          let freed = 0; env.target.addEventListener('dispose', () => freed++);
          E.use(T.sky({ time: '12:00' })); E.dev.step(1 / 30);
          const sky = { gone: E._defaultEnv === null, freed, env: !!E.scene.environment && E.scene.environment !== env.texture };
          E.unuse('sky'); E.dev.step(1 / 30);
          const back = { map: !!E._defaultEnv && E.scene.environment === E._defaultEnv.texture, intensity: E.scene.environmentIntensity, hemis: E.scene.children.filter(o => o.isHemisphereLight).length };
          const last = E._defaultEnv; let lastFreed = 0; last.target.addEventListener('dispose', () => lastFreed++);
          E.dispose();
          const disposed = { freed: lastFreed, env: E.scene.environment, hemis: E.scene.children.filter(o => o.isHemisphereLight).length };

          const H = mk(T.createEngine, 'amb-hemi', { lights: false, autoExposure: false });
          H.scene.add(new THREE.HemisphereLight(0xffffff, 0x606060, 0.95)); await H.start();
          const hemi = await measure(H), hemiEnv = !!H.scene.environment || !!H._defaultEnv; H.dispose();

          const mine = new THREE.Texture(), G = mk(T.createEngine, 'amb-game'); G.scene.environment = mine; await G.start();
          const game = { kept: G.scene.environment === mine, baked: !!G._defaultEnv, intensity: G.scene.environmentIntensity }; G.dispose();

          const canvas = document.createElement('canvas'), own = new THREE.WebGPURenderer({ canvas }), X = mk(T.createEngine, 'amb-ext', { canvas, renderer: own });
          await X.start(); const external = { baked: !!X._defaultEnv && X.scene.environment === X._defaultEnv.texture }; X.dispose(); own.dispose();
          return { map, zero, hemi, hemiEnv, tiers, sky, back, disposed, game, external };
        } finally { PM.fromScene = from; }
      });
      const G = 0.11697, target = ny => 0.95 * (G + (1 - G) * (1 + ny) / 2), j = JSON.stringify(r);
      const near = (v, want, tol) => v.every(c => Math.abs(c - want) <= want * tol);
      // down gets 8%: the map measures +7% there (0.119 for 0.111, 0.8% of the upward value): +5.4% is three's PMREM itself, whose roughest level spreads light across
      // even a sharp horizon (measured with a 0.005 band), +1.5% is the soft 0.1 band. The constants stay the hemisphere's: the target is its energy, not this number
      check('up / side / down normals: 0.950 / 0.531 / 0.111 per channel, within 5% up and side, 8% down',
        near(r.map.up, 0.95, 0.05) && ['px', 'nx', 'pz', 'nz'].every(k => near(r.map[k], target(0), 0.05)) && near(r.map.down, target(-1), 0.08), j);
      check('diagonal normals (45 degrees up and down) follow the same formula within 5%', near(r.map.upDiag, target(Math.SQRT1_2), 0.05) && near(r.map.downDiag, target(-Math.SQRT1_2), 0.05), j);
      const side = ['px', 'nx', 'pz', 'nz'].map(k => r.map[k][1]), mid = side.reduce((a, b) => a + b) / 4;
      check('the four side normals agree within 2% (no direction of its own around the vertical)', side.every(v => Math.abs(v - mid) <= mid * 0.02), j);
      check('the map matches a HemisphereLight of the same colours at 0.95 on every normal (5%, 8% facing down)', Object.keys(r.map).every(k => r.map[k].every((c, i) => Math.abs(c - r.hemi[k][i]) <= r.hemi[k][i] * (k === 'down' ? 0.08 : 0.05))) && !r.hemiEnv, j);
      check('environmentIntensity 0 leaves no fill at all', Object.values(r.zero).every(v => v.every(c => c === 0)), j);
      check('one bake: quality tiers change nothing (same map, no new bake)', r.tiers.same && r.tiers.bakes === 0, j);
      check('a sky installed after start takes over: the default map is freed and off the scene, the sky\'s map is on', r.sky.gone && r.sky.freed === 1 && r.sky.env, j);
      check('the sky removed: the default map is back at intensity 1, no hemisphere light anywhere', r.back.map && r.back.intensity === 1 && r.back.hemis === 0, j);
      check('dispose frees the map and takes it off the scene', r.disposed.freed === 1 && r.disposed.env === null, j);
      check("a game's own scene.environment set before start is kept and nothing is baked", r.game.kept && !r.game.baked && r.game.intensity === 1, j);
      check('a renderer the game passed in gets the same map', r.external.baked, j);
    },
  },
  {
    // [guard] a game that put its own map on scene.environment owns the intensity that goes with it: letting the engine's default map go
    // (dispose, or a sky installed later) must not write environmentIntensity back, even when the game's value equals the engine's old default
    name: "[guard] default environment: a game's own environment map keeps its intensity when the engine lets its default map go",
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, THREE } = threedogThreads, T = threedogThreads.all;
        const E = mk(T.createEngine, 'env-own');
        await E.start();
        const engineMap = E.scene.environment, mine = new THREE.Texture();
        E.scene.environment = mine; E.scene.environmentIntensity = 0.25;
        E.dispose();
        return { engineMap: !!engineMap, intensity: E.scene.environmentIntensity };
      });
      check('the engine installed its default map, the game replaced it; after dispose the game\'s intensity 0.25 stays', r.engineMap && r.intensity === 0.25, JSON.stringify(r));
    },
  },
  {
    name: '[守] contact shadows: a thin caster 10 cm above the ground leaves a visible shadow under the default sun (sky and the no-sky baseline)',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, THREE } = threedogThreads, T = threedogThreads.all, { createEngine } = T, out = {};
        const run = async (key, withSky) => {
          const E = mk(createEngine, key);
          if (withSky) E.use(T.calendar({ time: '09:30' }), T.sky());
          const g = new THREE.Mesh(new THREE.PlaneGeometry(200, 200).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x888888, roughness: 0.9 }));
          g.receiveShadow = true; E.scene.add(g);
          // 只进阴影图：colorWrite / depthWrite 关掉，主画面里看不见也不挡地面，阴影贴图用自己的深度材质照样画它
          const plate = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.05, 0.8), new THREE.MeshStandardMaterial({ colorWrite: false, depthWrite: false }));
          plate.castShadow = true; plate.position.set(0, 0.1, 0); E.scene.add(plate);
          await E.start(); E.dev.step(1 / 30); E.dev.step(1 / 30);
          const N = 48, R = E.renderer, rt = new THREE.WebGLRenderTarget(N, N);
          const cam = new THREE.OrthographicCamera(-2, 2, 2, -2, 0.5, 50); cam.position.set(0, 20, 0); cam.lookAt(0, 0, 0);
          R.setRenderTarget(rt); R.render(E.scene, cam); const px = new Uint8Array(await R.readRenderTargetPixelsAsync(rt, 0, 0, N, N)); R.setRenderTarget(null); rt.dispose();
          let mn = 1e9, mx = 0; for (let i = 0; i < N * N; i++) { const v = px[i * 4] + px[i * 4 + 1] + px[i * 4 + 2]; mn = Math.min(mn, v); mx = Math.max(mx, v); }
          const o = { ratio: Math.round(mn / mx * 1000) / 1000, bias: E.gfx.lights.sun.shadow.bias, cast: E.gfx.lights.sun.castShadow };
          E.dispose();
          return o;
        };
        out.sky = await run('cs-sky', true);
        out.base = await run('cs-base', false);
        return out;
      });
      check('sky: the darkest ground under the plate is under 80% of lit ground (old bias: 98%, no shadow)', r.sky.cast && r.sky.ratio < 0.8, JSON.stringify(r.sky));
      check('no sky (render baseline): the same', r.base.cast && r.base.ratio < 0.8, JSON.stringify(r.base));
    },
  },
  {
    // 天空替每个游戏做的两个画面决定（tint 跟天空的光变暗、星星跟云量变暗）默认开，各自能在 look.sky dim 里关掉。
    // 守的是"不许绕开"：真读穹顶 uniform / 真渲染星空，开和关各一次
    name: '[guard] sky dim: dim.tint and dim.stars default on (tint dark at night, stars gone under full cloud) and each switches off',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, THREE } = threedogThreads, T = threedogThreads.all, { createEngine } = T, out = {};
        const lum = c => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
        const run = async (key, dim) => {
          const E = mk(createEngine, key);
          E.use(T.calendar({ time: '23:30' }), T.sky({ starDensity: 0.2, ...(dim ? { dim } : {}) }));
          await E.start();
          const m = E.mod('sky.tint', { owner: 'test', value: { color: 0xffffff, amount: 1, horizon: 1 } });
          E.dev.step(1 / 30); E.dev.step(1 / 30);
          const top = lum(E.gfx.sky.uniforms.uTop.value);
          m.remove(); E.dev.step(1 / 30);
          // stars: look straight up at the night dome, sum the brightness, clear sky against full cloud cover (uWeatherCloud is the weather's value)
          const R = E.renderer, S = 32, rt = new THREE.WebGLRenderTarget(S, S);
          const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 5000); cam.position.set(0, 2, 0); cam.up.set(0, 0, 1); cam.lookAt(0, 100, 0);
          const shot = async cloud => { E.gfx.uniforms.uWeatherCloud.value = cloud; R.setRenderTarget(rt); R.render(E.scene, cam); const px = new Uint8Array(await R.readRenderTargetPixelsAsync(rt, 0, 0, S, S)); R.setRenderTarget(null);
            let n = 0; for (let i = 0; i < S * S; i++) if (px[i * 4] + px[i * 4 + 1] + px[i * 4 + 2] > 400) n++; return n; };
          const clear = await shot(0), cloudy = await shot(1);
          rt.dispose(); E.dispose();
          return { top, clear, cloudy };
        };
        out.on = await run('dim-on');
        out.off = await run('dim-off', { tint: false, stars: false });
        out.tintOnly = await run('dim-tint', { tint: false });
        return out;
      });
      check('default: a white sky.tint at 23:30 stays dark (dimmed by the sky\'s light)', r.on.top < 0.3, JSON.stringify(r.on));
      check('dim.tint false: the same tint keeps its full color at night', r.off.top > 0.9 && r.tintOnly.top > 0.9, JSON.stringify(r));
      check('default: stars show on a clear night and are gone under full cloud cover (a few bright pixels left: the moon)', r.on.clear > 50 && r.on.cloudy < r.on.clear * 0.1, JSON.stringify(r.on));
      check('dim.stars false: stars stay through full cloud cover; dim.tint false alone leaves the star dimming on', r.off.cloudy > r.off.clear * 0.9 && r.tintOnly.cloudy < r.tintOnly.clear * 0.1, JSON.stringify(r));
    },
  },
];
