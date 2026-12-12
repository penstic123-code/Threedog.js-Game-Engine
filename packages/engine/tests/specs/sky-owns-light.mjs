// [guard] The sky is the one writer of the sun light, the background and scene.environment (design 2026-12-08 light environment); everything else stays the game's.
// Why a guard: a value with two writers is the bug (plan 2026-11-04, rule 1; a sky that repainted a hemisphere light made a warm wall black at night). So the check is on three.js
// itself: run a whole day and read the objects. What the sky owns moves with the sun; the game's own light, scene.fog and the tone curve stay as they were.
const PAGE = '/tests/threads/';

export const specs = [
  {
    name: '[guard] the sky owns the sun light and the environment: 10 s across day and night, the engine sun follows the model, the own light of the game, scene.fog and tone mapping stay as they were',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, THREE } = threedogThreads, T = threedogThreads.all, { createEngine } = T;
        const E = mk(createEngine, 'sky-light-owner');
        // dayLength 10: the 10 seconds below are one whole day, noon through midnight and back
        E.use(T.calendar({ time: '12:00', dayLength: 10 }), T.sky(), T.weather({ types: { clear: {}, rain: { rain: 1, cloud: 0.8, sun: 0.4, fog: 0.5 } } }));
        const own = new THREE.DirectionalLight(0xffaa66, 1.5); own.position.set(3, 8, 2); E.scene.add(own, own.target);
        await E.start();
        const L = E.gfx.lights, ownKey = () => JSON.stringify([own.intensity, own.color.getHex(), own.position.toArray()]);
        const keep = () => JSON.stringify({ own: ownKey(), fog: E.scene.fog, tone: E.renderer.toneMapping, exposure: E.renderer.toneMappingExposure });
        const first = keep(), U = E.gfx.uniforms, sun0 = U.uSunDir.value.clone();
        let changed = null, dayMin = 1, dayMax = 0, sunMoved = 0, iMin = 1e9, iMax = 0, defaultMap = false;
        for (let i = 0; i < 40; i++) {
          if (i === 20) E.weather.set('rain', { seconds: 0 });
          E.dev.step(0.25);
          const now = keep();
          if (now !== first && !changed) changed = { at: i, first, now };
          dayMin = Math.min(dayMin, U.uDaylight.value); dayMax = Math.max(dayMax, U.uDaylight.value);
          sunMoved = Math.max(sunMoved, U.uSunDir.value.distanceTo(sun0));
          iMin = Math.min(iMin, L.sun.intensity); iMax = Math.max(iMax, L.sun.intensity); defaultMap ||= !!E._defaultEnv;
        }
        const env = !!E.scene.environment && E.scene.environment === E.gfx.sky._env?.target?.texture;
        // a game that writes the sun light itself takes it: the sky stops writing it, and describe().owned says who has it
        L.sun.intensity = 7; E.dev.step(0.25); E.dev.step(0.25);
        const taken = [L.sun.intensity, E.describe('owned')?.owned?.['sky.sunLight']?.writer ?? E.describe().owned?.['sky.sunLight']?.writer];
        const out = { changed, first, dayMin, dayMax, sunMoved, iMin, iMax, defaultMap, env, taken };
        E.dispose();
        return out;
      });
      check('no value outside the sky own changed in the whole day (the game light, fog, tone curve, exposure)', r.changed === null, JSON.stringify(r.changed));
      check('with no ask there is no fog and the default Neutral tone curve (look-audit A)', /"fog":null/.test(r.first) && /"toneMapping"|"tone":7/.test(r.first), r.first);
      check('the engine sun is lit by the model: about 1e5 lux at noon (scene units 1000 lux), 0 at night; the default ambient map is not there', r.iMax > 80 && r.iMax < 130 && r.iMin === 0 && !r.defaultMap, JSON.stringify([r.iMin, r.iMax, r.defaultMap]));
      check('scene.environment is the sky map', r.env === true, String(r.env));
      check('uDaylight went from day to night and uSunDir moved', r.dayMax > 0.9 && r.dayMin === 0 && r.sunMoved > 1, JSON.stringify([r.dayMin, r.dayMax, r.sunMoved]));
      check('a game write to the sun light takes it: the value stays, describe().owned names the writer', r.taken[0] === 7 && /yielded|manual/.test(String(r.taken[1])), JSON.stringify(r.taken));
    },
  },
  {
    name: '[guard] weather signals come from the state half: a game that replaced the weather drawing still gets uWeatherLight / uWeatherFog',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all, { createEngine } = T;
        const E = mk(createEngine, 'weather-signals-own-picture');
        E.use(T.calendar({ time: '12:00' }), T.sky(), T.weather({ types: { clear: {}, rain: { rain: 1, sun: 0.4, fog: 0.5 } } }));
        E.use({ name: 'myRain', type: 'picture', provides: ['weatherDraw'], install() { return {}; } }, { replaces: 'weatherDraw' });
        await E.start();
        E.weather.set('rain', { seconds: 0 });
        E.dev.step(0.25);
        const out = [E.gfx.uniforms.uWeatherLight.value, E.gfx.uniforms.uWeatherFog.value];
        // the sky stands still, so only the restored context can ask for a new environment map
        E.gfx.sky.addEnvironment();
        E.dev.step(0.25); E.dev.step(0.01);   // the rebuild is queued before the draw and built by engine.jobs in the frame after
        const built = E.gfx.sky._env.builds;
        E.dev.step(0.25); E.dev.step(0.01);   // the rebuild is queued before the draw and built by engine.jobs in the frame after
        const idle = E.gfx.sky._env.builds;
        for (let i = 0; i < 12; i++) E.dev.step(0.5);   // seconds of cloud drift (uSkyCloudPhase moves every frame): not a reason to rebuild the map
        const drifted = E.gfx.sky._env.builds;
        E.events.emit('page:contextrestored');
        E.dev.step(0.25); E.dev.step(0.01);   // the rebuild is queued before the draw and built by engine.jobs in the frame after
        out.push(built, idle, E.gfx.sky._env.builds, drifted);
        E.dispose();
        return out;
      });
      check('rain reaches the signals with the picture replaced', r[0] === 0.4 && r[1] === 0.5, JSON.stringify(r));
      check('a restored WebGL context rebuilds the environment map of a sky standing still', r[2] === 1 && r[3] === 1 && r[5] === 1 && r[4] === 2, JSON.stringify(r));
    },
  },
  {
    name: '[guard] sky and lights: lights: false leaves the scene without the placeholders',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(() => {
        const { mk } = threedogThreads, T = threedogThreads.all, { createEngine } = T;
        const E = mk(createEngine, 'sky-no-placeholders', { lights: false });
        E.use(T.sky());
        let lights = 0; E.scene.traverse(o => { if (o.isLight) lights++; });
        E.dispose();
        return { lights };
      });
      check('lights: false: no light in the scene, with a sky installed too', r.lights === 0, String(r.lights));
    },
  },
  {
    name: '[guard] sky and lights: a scene with no picture code is neutral gray, not black, and describe().render.defaults names what the engine put there',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, THREE } = threedogThreads, T = threedogThreads.all, { createEngine } = T;
        // autoExposure and ao off (both put an effect in the post chain): this case is the engine's direct draw (no post chain), where the Neutral curve reaches the background by a swapped texture; with the default chain the OutputPass does it
        // pixelRatio 1 too: a preset renderScale below 1 draws the scene below the buffer and the chain's upscale stage turns on (render/PostFX.js _upscaleState)
        const E = mk(createEngine, 'no-code-gray', { autoExposure: false, ao: false, pixelRatio: 1 });
        E.scene.add(new THREE.Mesh(new THREE.PlaneGeometry(50, 50).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x808080 })));
        await E.start();
        const R = E.renderer, rt = new THREE.WebGLRenderTarget(8, 8);
        const cam = new THREE.PerspectiveCamera(30, 1, 0.5, 100); cam.position.set(0, 10, 0); cam.lookAt(0, 0, 0);
        E.dev.step(1 / 30);
        R.setRenderTarget(rt); R.render(E.scene, cam); const px = new Uint8Array(await R.readRenderTargetPixelsAsync(rt, 0, 0, 8, 8)); R.setRenderTarget(null); rt.dispose();
        const i = (4 * 8 + 4) * 4, rgb = [px[i], px[i + 1], px[i + 2]], d = E.describe().render;
        E.dispose();
        return { rgb, defaults: d.defaults.map(x => x.what), text: d.text };
      });
      const [a, b, c] = r.rgb;
      check('the ground is lit, neither black nor blown out', a > 30 && a < 250, JSON.stringify(r.rgb));
      check('and neutral (no channel leads)', Math.abs(a - b) <= 2 && Math.abs(b - c) <= 2, JSON.stringify(r.rgb));
      check('render.defaults lists background, the sun, the ambient map and the shadow map', ['scene.background', 'lights.sun', 'scene.environment', 'renderer.shadowMap'].every(k => r.defaults.includes(k)), JSON.stringify(r.defaults));
      check('the default Neutral curve is listed: the background is swapped for a texture so it is tone-mapped like the scene (look-audit A)', r.defaults.includes('background tone'), JSON.stringify(r.defaults));
      check('the text block says it too', /engine defaults on the picture: scene\.background/.test(r.text), r.text);
    },
  },
];
