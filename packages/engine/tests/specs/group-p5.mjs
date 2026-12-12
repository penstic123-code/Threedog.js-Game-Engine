// Group P5 (docs/plans/done/research/2026-11-10-health-check-b-picture.md 7, 9): backend parity of the picture readers. One test item per fix so one throw stops no other;
// each goes red with only its own fix reverted.
//   9: the dome's fog band, the water's grazing colour and the horizon check follow scene.fog AND the WebGPU form scene.fogNode = fog(color, factor) (render/fogLook.js)
//   7: the `lighting` patch (WebGL) takes the shadow of the cascade the fragment falls in, not cascade 0's (render/lighting.js SUN)

export const specs = [
  {
    name: '[guard] group P5 9a: the sky dome\'s fog band follows scene.fog and scene.fogNode alike; a node colour it cannot read is said once',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(() => {
        const { THREE, createEngine, sky, tsl } = threedogTest;
        const e = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'p5-dome' });
        e.use(sky()); e.gfx.sky.fixedTime = 0.5;
        const S = e.scene, u = e.gfx.sky.uniforms, frame = () => { e.gfx.sky.update(e.view.focus); return { band: u.uFogBand.value, col: u.uFogColor.value.getHex() }; };
        const out = { none: frame() };
        S.fog = new THREE.Fog(0x804020, 5, 90); out.fog = frame();
        S.fog = null;
        const R = e.renderer; R.isWebGPURenderer = true;   // the renderer decides which fog is drawn (a flag on this renderer stands in for WebGPURenderer)
        S.fogNode = tsl.fog(tsl.color(0x804020), tsl.rangeFogFactor(5, 90)); out.node = frame();   // WebGPU's documented form
        S.fogNode = tsl.fog(new THREE.Color(0x804020), tsl.rangeFogFactor(5, 90)); out.raw = frame();   // a plain Color is as good
        S.fog = new THREE.Fog(0x112233, 5, 90); out.both = frame();   // WebGPU draws the node when both are set
        S.fog = null;
        S.fogNode = tsl.fog(tsl.uniform(u.uHorizon.value.clone()), tsl.rangeFogFactor(5, 90)); out.horizon = frame();   // a fog the dome already draws: no band
        const warns = []; const w0 = console.warn; console.warn = (...a) => { warns.push(a.join(' ')); };
        S.fog = new THREE.Fog(0x804020, 5, 90);
        S.fogNode = tsl.fog(tsl.color(0x804020).mul(2), tsl.rangeFogFactor(5, 90)); out.computedWithFog = frame();   // computed node + scene.fog fallback: horizon color kept, no warning
        S.fog = null;
        S.fogNode = tsl.fog(tsl.color(0x804020).mul(2), tsl.rangeFogFactor(5, 90)); frame(); frame();   // computed node alone: not readable
        console.warn = w0;
        out.unread = { band: frame().band, warns: warns.filter(x => /fogNode/.test(x)).length };
        out.want = new THREE.Color(0x804020).getHex();
        e.dispose();
        return out;
      });
      check('no fog: band off', r.none.band === 0, JSON.stringify(r.none));
      check('scene.fog: band on in its colour (WebGL form)', r.fog.band === 1 && r.fog.col === r.want, JSON.stringify(r.fog));
      check('scene.fogNode = fog(color(..), factor): the same band and colour (WebGPU form)', r.node.band === 1 && r.node.col === r.want, JSON.stringify(r.node));
      check('a raw THREE.Color in fog(): read, and not called unreadable', r.raw.band === 1 && r.raw.col === r.want, JSON.stringify(r.raw));
      check('fogNode and scene.fog both set: WebGPU follows the node, as three draws it', r.both.col === r.want, JSON.stringify(r.both));
      check('a fogNode in the horizon colour: band off, like scene.fog', r.horizon.band === 0, JSON.stringify(r.horizon));
      check('a computed fogNode with scene.fog set: falls back to scene.fog.color with no warning', r.computedWithFog.band === 1 && r.computedWithFog.col === r.want, JSON.stringify(r.computedWithFog));
      check('a fogNode with a computed colour alone: no band, and one warning (not one per frame)', r.unread.band === 0 && r.unread.warns === 1, JSON.stringify(r.unread));
    },
  },
  {
    name: '[guard] group P5 9b: the water\'s grazing colour follows scene.fog and scene.fogNode alike',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(() => {
        const { THREE, createEngine, sky, water, tsl } = threedogTest;
        const e = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'p5-water' });
        e.use(sky(), water({ sea: false }));
        const S = e.scene, hex = () => e.gfx.water._reflects().getHex(), out = { want: new THREE.Color(0x123456).getHex() };
        out.horizon = e.gfx.water._reflects() === e.gfx.uniforms.uSkyHorizon.value;
        S.fog = new THREE.Fog(0x123456, 1, 2); out.fog = hex();
        S.fog = null;
        S.fogNode = tsl.fog(tsl.color(0x123456), tsl.rangeFogFactor(1, 2)); out.node = hex();
        e.dispose();
        return out;
      });
      check('no fog: the sky horizon', r.horizon, JSON.stringify(r));
      check('scene.fog colour (WebGL form)', r.fog === r.want, JSON.stringify(r));
      check('scene.fogNode colour (WebGPU form)', r.node === r.want, JSON.stringify(r));
    },
  },
  {
    name: '[guard] group P5 9c: the horizon check (fog-horizon) reads scene.fogNode too, and stays quiet when the fog is the background colour',
    url: '/tests/probes/index.html',
    async run({ check, ev }) {
      const r = await ev(() => {
        const { THREE, tsl } = threedogTest, e = engine, s = e.scene, out = {};
        e.dev.step(0.05);
        const ids = () => e.describe().render.checks.map(c => c.id);
        const fog0 = s.fog, bg0 = s.background;
        s.background = new THREE.Color(0x000000);
        s.fog = new THREE.Fog(0xffffff, 1, 50); out.fog = ids();
        s.fog = null;
        s.fogNode = tsl.fog(tsl.color(0xffffff), tsl.rangeFogFactor(1, 50)); out.node = ids();
        s.fogNode = tsl.fog(tsl.color(0x000000), tsl.rangeFogFactor(1, 50)); out.same = ids();
        s.fogNode = null; s.fog = fog0; s.background = bg0;
        return out;
      });
      check('scene.fog differing from the background: fog-horizon (WebGL form)', r.fog.includes('fog-horizon'), JSON.stringify(r));
      check('scene.fogNode differing from the background: fog-horizon (WebGPU form)', r.node.includes('fog-horizon'), JSON.stringify(r));
      check('a fogNode in the background colour: quiet', !r.same.includes('fog-horizon'), JSON.stringify(r));
    },
  },
  {
    name: '[guard] group P5 7: with cascades, the lighting patch (shadowTint) sees the shadow of the cascade the fragment is in, near and far alike',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { THREE, createEngine, applyEffects } = threedogTest;
        const e = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'p5-csm', lights: false, pixelRatio: 1 });
        const ground = new THREE.Mesh(new THREE.PlaneGeometry(800, 800).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0xbbbbbb, roughness: 1 }));
        ground.receiveShadow = true;
        applyEffects(ground.material, { lighting: { shadowTint: { color: 0xff0000, strength: 1 } } });   // the shaded side turns red
        const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x808080 }));
        box.castShadow = true;
        const light = new THREE.DirectionalLight(0xffffff, 2.5);
        light.position.set(60, 60, 0); light.castShadow = true; light.shadow.mapSize.setScalar(1024);
        e.scene.add(ground, box, light, new THREE.AmbientLight(0xffffff, 2));
        e.camera.position.set(0, 6, 30); e.camera.lookAt(0, 2, -30);
        await e.start(); e.dev.halt?.();
        e.gfx.quality.rebase({ preset: 'high' });
        const N = 96, rt = new THREE.WebGLRenderTarget(N, N), R = e.renderer;
        const red = async () => {
          e.dev.step(1 / 30, { describe: false }); R.setRenderTarget(rt); R.render(e.scene, e.camera); const bytes = new Uint8Array(await R.readRenderTargetPixelsAsync(rt, 0, 0, N, N)); R.setRenderTarget(null);
          let n = 0; for (let i = 0; i < bytes.length; i += 4) if (bytes[i] - bytes[i + 1] > 40) n++;
          return n;
        };
        const h = e.gfx.shadows.add({ kind: 'cascades', light, count: 3, maxFar: 120 });
        const out = {};
        box.scale.set(8, 8, 8); box.position.set(0, 4, 15); out.near = await red();      // 15 m ahead of the camera: inside cascade 0
        box.scale.set(40, 20, 40); box.position.set(0, 10, -45); out.far = await red();     // 75 m ahead: past the first split (the box is bigger so it shows the same size)
        out.cascade0Far = (h.node?.breaks?.[0] ?? 0.25) * (Math.min(e.camera.far, 120) - e.camera.near);
        rt.dispose(); e.dispose();
        return out;
      });
      check('the first cascade ends before the far shadow (so it is not cascade 0\'s shadow)', r.cascade0Far < 60, JSON.stringify(r));
      check('shadowTint reddens the shaded ground in cascade 0 (the setup works)', r.near > 30, JSON.stringify(r));
      check('shadowTint reddens the shaded ground past the first split too', r.far > 30, JSON.stringify(r));
    },
  },
];
