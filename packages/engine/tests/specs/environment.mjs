// engine.gfx.sky.environment (modules/sky/environment.js): the sky starts it itself into the scene (the sky owns scene.environment) unless the game's own map is there; written only into what it is handed, rebuilt on an interval not per frame,
// released on remove and dispose. The picture check is only "a frame renders"; the harness counts console errors as failures.

// The real Sky module and job queue, with no renderer or GPU context.
async function fixture() {
  const T = await import('three/webgpu');
  const { sky } = await import('../../modules/sky/skyModule.js');
  const { createUniforms } = await import('../../render/effects.js');
  const { Events } = await import('../../core/base/events.js');
  const scene = new T.Scene(), sun = new T.DirectionalLight(), handles = [];
  scene.add(sun);
  const handle = () => ({ remove() {} });
  let level = 'low';
  const point = { value: () => level, watch: handle }, empty = { value: () => 0, forEachValue() {} };
  const e = { scene, renderer: { initialized: true }, _renderProfile: {}, i18n: { set() {} }, time: { freeze() {} }, _hookErrors: new Set(), _commits: { epoch: 0 }, _phases: { list: [] },
    has: () => false, events: new Events(), onBeforeDraw: handle, _runtime: { adopt() {} },
    gfx: { lights: { sun }, uniforms: createUniforms(), quality: { running: () => level, addAutoStep: handle } },
    mod: { define: handle, has: () => true, get: n => n === 'gfx.environment' ? point : empty } };
  const def = sky(), s = def.install(e, { track: h => handles.push(h) });
  return { e, s, level: v => { level = v; }, dispose() { for (const h of handles.reverse()) h.remove(); def.dispose(e); } };
}

export const specs = [
  {
    name: '[guard] sky: default dome switches to a physical table and failed hooks leave the current stack and dome intact',
    url: '/tests/threads/',
    notRealWebGPU: 'Node TSL hooks and CPU atmosphere tables',
    async run({ check }) {
      const { s, dispose } = await fixture();
      const L = s.light, U = s.uniforms, m = s.dome.material, dummy = U.uSkyView.value;
      const refused = fn => { try { fn(); } catch (err) { return err.code === 'sky-option'; } return false; };
      try {
        s.update();
        check('reading the planet preserves the default analytic sky', s.atmosphere.height > 0 && L.mode === 'stylized' && !L.atm && !L.view && U.uSkyView.value === dummy);
        const planet = s.atmosphere, first = planet.rayleighScattering[0];
        planet.rayleighScattering[0] *= 2;
        check('editing a snapshot leaves the shared defaults alone', s.atmosphere.rayleighScattering[0] === first);
        let ok = true;
        s.layer('probe', { tsl: c => ok ? c.tsl.vec4(c.color, 0) : null });
        ok = false; const before = m.colorNode;
        check('a rejected rebind keeps the analytic sky', refused(() => { s.atmosphere = {}; }) &&
          L.mode === 'stylized' && !L.atm && U.uSkyView.value === dummy && m.colorNode === before);
        ok = true; s.atmosphere = {}; s.update();
        const map = U.uSkyView.value, physical = m.colorNode;
        check('one new color node for the real table', physical !== before && physical.isNode && map !== dummy && map.image.width === L.view.width &&
          map.image.data.some((v, i) => i % 4 !== 3 && v > 0) && U.uSkyMode.value === 1 && U.uSkyStylized.value === 0);
        s.atmosphere = {}; s.update();
        check('the same texture and node are reused on a table refill', U.uSkyView.value === map && m.colorNode === physical);
        check('bad radiance leaves the original stack and gain', refused(() => s.override({ radiance: () => null, sky: { gain: 3 } })) &&
          !L.overrides.length && m.colorNode === physical && U.uSkyGain.value.x === 1);
        const color = c => c.tsl.vec4(1);
        s.clouds({ uniforms: { uAlpha: 0.3 }, tsl: c => c.clouds });
        const alpha = U.uAlpha;
        s.layer('reader', { tsl: c => c.tsl.vec4(c.uniforms.uAlpha.mul(2)) });
        const withReader = m.colorNode, version = m.version;
        check('built-in, duplicate and still referenced uniforms cannot be replaced or dropped',
          refused(() => s.clouds({ uniforms: { uAlpha: 1, uFogColor: 1 }, tsl: color })) &&
          refused(() => s.layer('bad', { uniforms: { uSunDir: 1 }, tsl: color })) &&
          refused(() => s.layer('bad', { uniforms: { uAlpha: 1 }, tsl: color })) && refused(() => s.clouds(null)) &&
          U.uAlpha === alpha && alpha.value === 0.3 && m.colorNode === withReader && m.version === version);
        s.layer('reader', null);
        s.clouds({ uniforms: { uAlpha: [1, 2, 3] }, tsl: c => c.uniforms.uAlpha.value.isVector3 ? c.clouds : null });
        check('a new hook sees the new type and keeps the old handle', U.uAlpha === alpha && alpha.value.isVector3);
        s.clouds(null);
        check('removing a provider after its reader releases the key', !('uAlpha' in U));
        let valid = true;
        s.override({ name: 'first', radiance: c => valid ? c.radiance : null });
        const last = s.override({ name: 'last', radiance: c => c.radiance }), current = m.colorNode;
        valid = false;
        check('failed remove keeps the working hook on top', refused(last.remove) && m.colorNode === current && L.overrides.at(-1) === 'last');
        valid = true; last.remove(); last.remove();
        check('the same handle can retry exactly once', m.colorNode !== current && L.overrides.join() === 'first');
      } finally { dispose(); }
    },
  },
  {
    name: '[guard] sky: failed PMREM builds settle or throw once, retain borrowed textures and can be retried',
    url: '/tests/threads/',
    notRealWebGPU: 'Node jobs with an injected PMREM generator',
    async run({ check }) {
      const { s, e, level, dispose } = await fixture();
      const fault = new Error('capture'), build = s._envBuild, disc = s.uniforms.uSunDisc;
      let fail = true, attempts = 0, freed = 0;
      const refused = fn => { try { fn(); } catch (err) { return err === fault; } return false; };
      s._envBuild = function () {
        this._pmrem ??= {
          fromScene(scene, blur, near, far, { size, renderTarget }) {
            attempts++;
            if (fail) throw fault;
            return renderTarget ?? { texture: {}, width: size, dispose() { freed++; } };
          },
          dispose() {},
        };
        return build.call(this);
      };
      try {
        const tick = () => { s._envFrame(0); e.jobs.run({ deterministic: true }); };
        e.renderer.initialized = false; tick();
        check('an uninitialized renderer still waits', !s._envSettled() && attempts === 0);
        disc.value = 0.35;
        e.renderer.initialized = true; tick(); await Promise.resolve(); tick();
        check('the first failed job reports the original error without a retry loop', refused(() => s._envSettled()) && attempts === 1 && !e.jobs.pending && !refused(() => s._envCheck()));
        check('synchronous retry cleans up a failed capture', refused(() => s.addEnvironment()) && !s._env && !s._pmrem && disc.value === 0.35);
        fail = false;
        const borrowed = { dispose() { throw new Error('foreign texture'); } };
        let value = borrowed, locked = true;
        const into = { get environment() { return value; }, set environment(v) { if (locked) throw fault; value = v; } };
        check('a refused destination frees the new target only', refused(() => s.addEnvironment({ into })) && !s._env && value === borrowed && freed === 1);
        locked = false;
        const h = s.addEnvironment({ into }), old = h.texture;
        check('a clean retry publishes and settles', old && old === value && s._envSettled());
        locked = true;
        check('refilling an existing target does not free it on failure', refused(() => s._envBuild()) && h.texture === old && freed === 1);
        level('high');
        check('failed resize keeps the published target', refused(() => s._envBuild()) && h.texture === old && freed === 2);
        locked = false; s._envBuild(); h.remove(); h.remove();
        check('resize and removal release each owned target once', value === null && freed === 4);
      } finally { dispose(); }
    },
  },
  {
    name: '[guard] sky: ray sky cache responds to azimuth, layers and weather, while cloud motion remains throttled',
    url: '/tests/threads/',
    notRealWebGPU: 'Node sky signature, no ray tracing',
    async run({ check }) {
      const { e, s, dispose } = await fixture();
      try {
        s.update();
        const U = s.uniforms, key = e.scene.userData.raySky.key, initial = key();
        U.uTime.value = 1; U.uSkyCloudPhase.value.set(1, 1);
        check('a static dome needs no recapture', key() === initial);
        U.uSunDir.value.x *= -1;
        check('same elevation and colors, different azimuth', key() !== initial);
        const rotate = deg => { const a = deg * Math.PI / 180; U.uSunDir.value.set(Math.sin(a), 0, Math.cos(a)); return key(); };
        const north = rotate(0);
        check('azimuth remains quantized to quarter degrees', rotate(0.1) === north && rotate(0.25) !== north);
        s.layer('extra', { uniforms: { uGlowLevel: 0.25 }, tsl: c => c.tsl.vec4(c.color, c.uniforms.uGlowLevel) });
        const layer = key(); U.uGlowLevel.value = 0.9;
        check('a live layer uniform changes the key', key() !== layer);
        const clear = key(); U.uWeatherCloud.value = 1;
        check('weather can dim stars even without a cloud layer', key() !== clear);
        U.uCloudCover.value = 1;
        const moving = key(); U.uTime.value = 1.24; U.uSkyCloudPhase.value.x += 0.1;
        const still = key(); U.uTime.value = 1.25;
        check('drifting clouds advance at quarter seconds', moving === still && key() !== still);
        U.uSkyCloudSpeed.value.set(0, 0);
        const stopped = key(); U.uTime.value = 20;
        check('static clouds stay cached', key() === stopped);
      } finally { dispose(); }
    },
  },
  {
    name: '[guard] engine.gfx.sky.rayCapture: the sky hands a ray tracer the dome in a scene of its own on scene.userData.raySky, capture(on) takes the sun disc out of it, a hidden dome or a disposed sky gives nothing',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all, E = mk(T.createEngine, 'ray-sky');
        E.use(T.sky()); await E.start();
        for (let i = 0; i < 3; i++) E.dev.step(1 / 30);
        const hook = E.scene.userData.raySky, disc = E.gfx.sky.uniforms.uSunDisc, out = {};
        out.scene = !!hook?.scene?.isScene && hook.scene.children.length === 1 && hook.scene.children[0].geometry === E.gfx.sky.dome.geometry;
        out.same = hook.scene === hook.scene;   // asked twice: the same scene, not a new dome copy each time
        out.before = disc.value; hook.capture(true); out.on = disc.value; hook.capture(false); out.off = disc.value;
        E.gfx.sky.dome.visible = false; out.hidden = hook.scene; E.gfx.sky.dome.visible = true;
        E.dispose();
        out.gone = E.scene.userData.raySky === undefined;
        return out;
      });
      check('the hook carries the dome (one mesh sharing its geometry) in a scene', r.scene, JSON.stringify(r));
      check('capture(true) switches the sun disc off, capture(false) back on', r.before === 1 && r.on === 0 && r.off === 1, JSON.stringify([r.before, r.on, r.off]));
      check('a hidden dome (a skybox, a backdrop) gives no scene: the reader takes scene.background', r.hidden === null, String(r.hidden));
      check('dispose takes the hook off the scene', r.gone, JSON.stringify(r));
    },
  },
  {
    name: '[guard] engine.gfx.sky.environment: a sky with no call builds scene.environment itself (no sun disc in it); a map the game set before it stays and is never rebuilt',
    url: '/tests/threads/',
    async run({ check, ev }) {
      // an engine of its own that has a sky and never calls environment() (plain values out: a texture cannot cross evaluate)
      const r = await ev(async () => {
        const { mk, THREE } = threedogThreads, T = threedogThreads.all, E = mk(T.createEngine, 'env-auto');
        E.use(T.sky()); await E.start();
        for (let i = 0; i < 10; i++) E.dev.step(1 / 30, { render: true });
        const auto = [!!E.scene.environment, E.scene.environment === E.gfx.sky._env?.target?.texture, E.gfx.sky.uniforms.uSunDisc.value];
        E.dispose();
        // the game's own map is on the scene before the sky is installed: the sky leaves it alone
        const F = mk(T.createEngine, 'env-own'), mine = new THREE.Texture();
        F.scene.environment = mine; F.use(T.sky()); await F.start();
        for (let i = 0; i < 10; i++) F.dev.step(1 / 30, { render: true });
        const own = [F.scene.environment === mine, F.gfx.sky._env === null];
        F.dispose();
        return { auto, own };
      });
      check('no call: scene.environment is the sky map, and the sun disc is back on in the dome afterwards', r.auto[0] && r.auto[1] && r.auto[2] === 1, JSON.stringify(r.auto));
      check('a map the game set before the sky stays, the sky builds none', r.own.every(Boolean), JSON.stringify(r.own));
    },
  },
  {
    name: '[guard] engine.gfx.sky.environment: with into it is the handle texture; remove frees it; a second call replaces the first; bad options throw',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(() => {
        const s = engine.gfx.sky, sc = engine.scene, out = {};
        const bg = sc.background, h = s.addEnvironment({ into: sc });
        out.on = [!!h.texture, sc.environment === h.texture, sc.background === bg];
        const t1 = h.texture, target = s._env.target; let freed = false; target.addEventListener('dispose', () => { freed = true; });
        engine.dev.step(1 / 30, { render: true });
        out.sameTexture = h.texture === t1;
        h.remove();
        out.off = [sc.environment, freed, h.texture === t1 || h.texture === null, s._pmrem];
        h.remove();   // a second remove does nothing
        const a = s.addEnvironment({ into: sc }), b = s.addEnvironment({ into: sc, interval: 2 }); a.remove(); out.twice = !!s._env; b.remove();
        out.bad = ['intensity', 'interval'].map(k => { try { s.addEnvironment({ [k]: k === 'interval' ? -1 : 1 }); return ''; } catch (e) { return e.message; } });
        return out;
      });
      check('with into: scene.environment is handle.texture, the background is not touched', r.on.every(Boolean), JSON.stringify(r.on));
      check('a second call replaces the first, and the old handle changes nothing', r.twice === true, String(r.twice));
      check('remove: scene.environment back to null, the target is freed, the generator gone', r.off[0] === null && r.off[1] && r.off[3] === null, JSON.stringify(r.off));
      check('unknown option names plain three.js; a bad interval throws', /environmentIntensity/.test(r.bad[0]) && /seconds/.test(r.bad[1]), JSON.stringify(r.bad));
    },
  },
  {
    name: '[guard] engine.gfx.sky.environment: without into nothing is written; a map the game writes stays; rebuilt only after interval and only when the sky changed; dispose frees it',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(() => {
        const s = engine.gfx.sky, cal = engine.calendar, sc = engine.scene, THREE = __threedogThree, out = {};
        cal.dayLength = Infinity;                     // the time is the calendar's: hold it, only the test moves it
        engine.weather.auto = false; engine.weather.set('clear', { seconds: 0.01 });   // cloud cover follows the weather, hold it too
        engine.dev.step(1, { render: false });
        const h = s.addEnvironment({ interval: 1 });
        out.bare = [!!h.texture, sc.environment];
        const b0 = s._env.builds, first = h.texture;
        engine.dev.step(0.2, { render: true }); engine.dev.step(1 / 30, { render: true }); engine.dev.step(0.2, { render: true }); engine.dev.step(1 / 30, { render: true });   // the check runs right before a drawn frame   // the rebuild is queued by the check before the draw, granted by the next frame's engine.jobs budget and captured right before that frame is drawn (after onRender)
        out.idle = s._env.builds - b0;                // sky unchanged: no build
        cal.timeOfDay = (cal.timeOfDay + 0.2) % 1;
        engine.dev.step(0.2, { render: true }); engine.dev.step(1 / 30, { render: true });
        out.early = s._env.builds - b0;               // changed, but the interval has not passed
        engine.dev.step(1.2, { render: true }); engine.dev.step(1 / 30, { render: true });
        out.late = s._env.builds - b0;                // interval passed: one build
        out.live = !!h.texture;   // on WebGPU three's PMREMGenerator refills the same target in place
        engine.dev.step(1.2, { render: true }); engine.dev.step(1 / 30, { render: true }); engine.dev.step(1.2, { render: true }); engine.dev.step(1 / 30, { render: true });
        out.after = s._env.builds - b0;               // unchanged again: no build
        h.remove();
        // into: a map the game writes later stays through the rebuilds, and is not freed
        const h2 = s.addEnvironment({ into: sc, interval: 0 }), mine = new THREE.Texture(); let mineFreed = false; mine.addEventListener('dispose', () => { mineFreed = true; });
        sc.environment = mine;
        for (let i = 0; i < 5; i++) { cal.timeOfDay = (cal.timeOfDay + 0.05) % 1; engine.dev.step(0.2, { render: false }); }
        out.mine = [sc.environment === mine, !!h2.texture && h2.texture !== mine];
        h2.remove(); out.mineAfter = [sc.environment === mine, mineFreed];
        sc.environment = null;
        const h3 = s.addEnvironment({ into: sc }), target = s._env.target; let freed = false; target.addEventListener('dispose', () => { freed = true; });
        engine.dispose();
        out.disposed = freed && sc.environment === null; out.h3 = h3.texture === target.texture;
        return out;
      });
      check('without into: handle.texture is there and scene.environment is not written', r.bare[0] && r.bare[1] === null, JSON.stringify(r.bare));
      check('sky unchanged: no rebuild', r.idle === 0, JSON.stringify(r));
      check('sky changed, interval not passed: no rebuild', r.early === 0, JSON.stringify(r));
      check('interval passed: one rebuild, then none while the sky stays; texture follows', r.late === 1 && r.after === 1 && r.live, JSON.stringify(r));
      check('a map the game wrote stays through rebuilds and after remove, never freed', r.mine.every(Boolean) && r.mineAfter[0] && !r.mineAfter[1], JSON.stringify([r.mine, r.mineAfter]));
      check('engine.dispose frees the map and clears what it wrote', r.disposed, JSON.stringify(r));
    },
  },
  {
    // a shot at ?time=23:00 drew night lights in a day environment: the map was built before the scene state moved the clock, and a jump is no accumulated dt
    name: '[guard] engine.gfx.sky.environment: a jump of the scene state (applyState time) queues the map rebuild at once and engine.jobs builds it the frame after, not an interval later',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const s = engine.gfx.sky, cal = engine.calendar, sc = engine.scene;
        cal.dayLength = Infinity;
        engine.weather.auto = false; engine.weather.set('clear', { seconds: 0.01 });
        cal.timeOfDay = 0.5;
        engine.dev.step(1, { render: false });
        const h = s.addEnvironment({ into: sc, interval: 10 });   // a long interval: only the jump can explain a rebuild below
        engine.dev.step(1 / 30, { render: false });
        // a game's picture writes the fog colour in its onRender, after the sky's frame (the template does): the dome blends it in below the horizon
        const fogBy = engine.onRender(() => sc.fog?.color.setHex(cal.timeOfDay > 0.8 ? 0x101828 : 0xc8d8e8));
        const fogAt = [], own = s._envBuild;
        s._envBuild = function (key) { fogAt.push(s.uniforms.uFogColor.value.getHex()); return own.call(this, key); };
        const b0 = s._env.builds, k0 = s._env.key;
        await engine.dev.state.apply({ time: '23:00' });
        engine.dev.step(1 / 30, { render: true }); engine.dev.step(1 / 30, { render: true });
        const out = { builds: s._env.builds - b0, keyMoved: s._env.key !== k0, written: sc.environment === h.texture };
        engine.dev.step(3 / 30, { render: true });
        Object.assign(out, { fog: !!sc.fog, lastFog: fogAt.at(-1)?.toString(16) });
        delete s._envBuild; fogBy.remove(); h.remove();
        return out;
      });
      check('after applyState({ time }) the map is rebuilt for the new sky one frame later', r.builds >= 1 && r.keyMoved && r.written, JSON.stringify(r));
      check('[guard] a value the game writes later in that frame (fog colour) gets a rebuild within frames, not an interval later', r.fog && r.lastFog === '101828', JSON.stringify(r));
    },
  },
  {
    name: '[guard] engine.gfx.sky.environment: the default interval is 4 times longer at the gfx.environment low level (2 times at medium), a given one stands',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        const E = mk(T.createEngine, 'sky-env-level');
        E.use(T.sky({ time: '12:00' }));
        const out = {};
        await E.start();
        const lvl = v => v == null ? E.mod.get('gfx.environment').release('test') : E.mod('gfx.environment', { owner: 'test', layer: 'settings', set: v });
        lvl('low');
        const h = E.gfx.sky.addEnvironment({ interval: 2 }); out.low = E.gfx.sky._env.interval; h.remove();
        const hd = E.gfx.sky.addEnvironment(); out.lowDefault = E.gfx.sky._env.interval; hd.remove();
        lvl('medium');
        const hm = E.gfx.sky.addEnvironment(); out.mediumDefault = E.gfx.sky._env.interval; hm.remove();
        lvl('high');
        const h2 = E.gfx.sky.addEnvironment({ interval: 2 }); out.high = E.gfx.sky._env.interval; h2.remove();
        const hh = E.gfx.sky.addEnvironment(); out.highDefault = E.gfx.sky._env.interval; hh.remove();
        lvl(null);
        return out;
      });
      check('a given interval stands at every level, the default is x 4 at low, x 2 at medium, x 1 at high', r.low === 2 && r.high === 2 && r.lowDefault === 4 * r.highDefault && r.mediumDefault === 2 * r.highDefault && r.highDefault > 0, JSON.stringify(r));
    },
  },
];
