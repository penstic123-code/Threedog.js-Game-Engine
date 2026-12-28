// Shadow blur is meters, written as three's radius in texels every frame by the handle that holds the light (render/shadowBias.js holdShadow): a box with extent E on a
// map of M texels has a texel 2E/M wide and the edge runs across the whole disk, so radius = blur / 2 / that texel (never under 2); each cascade has its own texel,
// so its own radius; the engine sun follows the same rule; and a direct write to light.shadow.radius after the handle's first frame is the game's and stays.
// The handle also puts the engine's filter on the light (render/shadowBlur.tsl.js: three's Vogel-disk PCF with one tap per texel of the disk, capped per level),
// unless the light has a filterNode of the game's; the last spec draws an edge and measures its width and noise.
export const specs = [
  {
    name: 'shadow blur: a box turns its blur in meters into radius texels from the box width and map size, and keeps a game\'s own radius write',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { THREE, createEngine } = threedogTest;
        const e = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'shadow-blur', pixelRatio: 1, lights: false });
        await e.start(); e.dev.halt?.();
        const step = () => e.dev.step(1 / 30, { describe: false });
        const sun = new THREE.DirectionalLight(0xffffff, 2); sun.position.set(40, 60, 30); sun.castShadow = true; e.scene.add(sun);
        sun.shadow.mapSize.set(2048, 2048);
        const s = sun.shadow, out = {}, originalFilter = s.filterNode;
        const box = e.gfx.shadows.add({ kind: 'box', light: sun, extent: 24, blur: 0.3 });
        step();
        out.filter = s.filterNode === e.gfx.shadows._blur.filterNode;
        out.meters = s.radius;                       // half of 0.3 m over a 48 m / 2048 texel (2.34 cm) = 6.4
        box.set({ extent: 12 }); step();
        out.narrower = s.radius;                     // half the box: a texel half as wide, twice the texels
        box.set({ blur: 0.0001 }); step();
        out.floor = s.radius;                        // never under 2 texels
        box.set({ blur: undefined }); step();
        out.default = s.radius;                      // half of 0.09 m over 1.17 cm = 3.84
        s.radius = 5; step(); step();
        out.game = s.radius;
        box.remove(); step();
        out.afterRemove = s.radius;
        out.filterAfterRemove = s.filterNode === originalFilter;
        // a light with a filter of the game's (here three's own PCF, assigned by hand) keeps it under a box
        const own = threedogTest.tsl.PCFShadowFilter;
        s.filterNode = own;
        const box2 = e.gfx.shadows.add({ kind: 'box', light: sun, extent: 24 }); step();
        out.gameFilter = s.filterNode === own;
        box2.remove(); step();
        out.gameFilterAfter = s.filterNode === own;
        e.dispose?.();
        return out;
      });
      const texel = 48 / 2048;
      const near = (a, b) => Math.abs(a - b) < 1e-3 * Math.max(1, b);
      check('a box of extent 24 on a 2048 map with 0.3 m of blur has radius 0.15 / (48 / 2048) texels', near(r.meters, 0.15 / texel), JSON.stringify(r));
      check('half the box doubles the texels of the same blur', near(r.narrower, 0.15 / (texel / 2)), JSON.stringify(r));
      check('a blur under 2 texels is 2 texels', r.floor === 2, JSON.stringify(r));
      check('blur left out is 9 cm', near(r.default, 0.045 / (texel / 2)), JSON.stringify(r));
      check('the box puts the engine\'s filter on the light and takes it off with remove()', r.filter && r.filterAfterRemove, JSON.stringify(r));
      check('a filterNode of the game\'s stays, under the box and after it', r.gameFilter && r.gameFilterAfter, JSON.stringify(r));
      check('a radius the game wrote after the handle stays, also after remove()', r.game === 5 && r.afterRemove === 5, JSON.stringify(r));
    },
  },
  {
    name: 'shadow blur: the engine sun\'s cascades each get blur over their own texel, and a set of cascades takes the blur option',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { THREE, createEngine } = threedogTest;
        const d = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'shadow-blur', pixelRatio: 1 });
        await d.start(); d.dev.halt?.();
        d.gfx.quality.rebase({ preset: 'high' });
        d.dev.step(1 / 30, { describe: false });
        const floor = new THREE.Mesh(new THREE.PlaneGeometry(50, 50).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial()); floor.receiveShadow = true; d.scene.add(floor);
        const rt = new THREE.WebGLRenderTarget(8, 8);
        d.renderer.setRenderTarget(rt); d.renderer.render(d.scene, d.camera); await d.renderer.readRenderTargetPixelsAsync(rt, 0, 0, 8, 8); d.renderer.setRenderTarget(null);
        d.dev.step(1 / 30, { describe: false });
        const per = blur => d.gfx.shadows.csm.lights.map(l => { const c = l.shadow.camera; return { radius: l.shadow.radius, want: Math.max(2, blur / 2 / ((c.right - c.left) / l.shadow.mapSize.x)), filter: l.shadow.filterNode === d.gfx.shadows._blur.filterNode }; });
        const out = { engine: per(0.09) };
        d.gfx.shadows.add({ kind: 'cascades', light: d.gfx.lights.sun, blur: 0.4 });
        d.dev.step(1 / 30, { describe: false }); d.dev.step(1 / 30, { describe: false });
        out.game = per(0.4);
        d.dispose?.();
        return out;
      });
      const ok = list => list.length === 4 && list.every(c => Math.abs(c.radius - c.want) < 1e-3 * c.want);
      check('the engine sun: every cascade has radius 4.5 cm (half the 9 cm edge) over its own texel (at least 2), and the engine\'s filter', ok(r.engine) && r.engine.every(c => c.filter), JSON.stringify(r.engine));
      check('cascades differ in radius (a wider cascade has a wider texel, so fewer texels of the same blur)', r.engine[0].radius > r.engine[3].radius, JSON.stringify(r.engine));
      check('the cascades handle\'s blur option changes every cascade', ok(r.game) && r.game[0].radius > r.engine[0].radius, JSON.stringify(r.game));
    },
  },
  {
    name: 'shadow blur: the engine\'s filter draws the edge a box asks for, as wide as the blur and smooth, with fewer taps on a lower level',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      // a sun straight down, a slab 5 m up covering x < 0, a box with 0.2 m of blur on a 1024 map (24 m box: 2.3 cm texels, radius 4.3 texels, 58 texels in the disk);
      // an orthographic camera looks down on 1 m around the edge. Each column is a strip along the edge: its rows should read the same, so their spread is the noise
      const r = await ev(async () => {
        const { THREE, createEngine } = threedogTest;
        const e = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'shadow-blur-edge', pixelRatio: 1, lights: false });
        await e.start(); e.dev.halt?.();
        const step = () => e.dev.step(1 / 30, { describe: false });
        const sun = new THREE.DirectionalLight(0xffffff, 2); sun.position.set(0, 40, 0); sun.castShadow = true; e.scene.add(sun, sun.target);
        sun.shadow.mapSize.set(1024, 1024);
        const ground = new THREE.Mesh(new THREE.PlaneGeometry(30, 30).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ roughness: 1 }));
        ground.receiveShadow = true; e.scene.add(ground);
        const slab = new THREE.Mesh(new THREE.BoxGeometry(10, 0.2, 20), new THREE.MeshStandardMaterial()); slab.position.set(-5, 5, 0); slab.castShadow = true; e.scene.add(slab);
        const box = e.gfx.shadows.add({ kind: 'box', light: sun, follow: false, extent: 12, blur: 0.2 });
        const W = 256, cam = new THREE.OrthographicCamera(-0.5, 0.5, 0.5, -0.5, 0.1, 5); cam.position.set(0, 2, 0); cam.up.set(0, 0, -1); cam.lookAt(0, 0, 0);   // under the slab, so only the ground is seen; image x is world x
        const rt = new THREE.RenderTarget(W, W);
        const measure = async () => {
          step(); step();
          e.renderer.setRenderTarget(rt); e.renderer.render(e.scene, cam); e.renderer.setRenderTarget(null);
          const px = await e.renderer.readRenderTargetPixelsAsync(rt, 0, 0, W, W);
          const col = [], spread = [];
          for (let x = 0; x < W; x++) {
            let sum = 0, sq = 0;
            for (let y = 0; y < W; y++) { const v = px[(y * W + x) * 4 + 1]; sum += v; sq += v * v; }
            const m = sum / W; col.push(m); spread.push(Math.sqrt(Math.max(0, sq / W - m * m)));
          }
          const dark = Math.min(...col), lit = Math.max(...col), ramp = col.filter(v => v > dark + 0.1 * (lit - dark) && v < dark + 0.9 * (lit - dark)).length;
          return { width: ramp / W, noise: Math.max(...spread) / (lit - dark), contrast: lit - dark };
        };
        const out = { high: await measure() };
        e.gfx.quality.rebase({ preset: 'low' }); out.low = await measure();
        e.gfx.quality.rebase({ preset: 'high' });
        // three's own filter (five taps) on the same edge, for comparison
        delete sun.shadow.filterNode; sun.dispatchEvent({ type: 'dispose' }); out.three = await measure();
        box.remove(); e.dispose?.();
        return out;
      });
      const all = JSON.stringify(r);
      // a disk of radius R across a straight edge goes from 10 % to 90 % over 1.38 R = 0.69 x the blur (0.14 m); the hardware 2x2 compare adds under a texel
      check('there is an edge to measure (lit against shadow)', r.high.contrast > 40, all);
      check('the edge is as wide as the blur asks: 10-90 % over 0.1-0.2 m for 0.2 m of blur (a radius of the whole blur would be 0.28 m)', r.high.width > 0.1 && r.high.width < 0.2, all);
      check('the edge is smooth: along it no strip spreads more than 8 % of the contrast at the high level', r.high.noise < 0.08, all);
      check('three\'s five taps on the same edge are at least twice as noisy (what the engine\'s filter replaces)', r.three.noise > 2 * r.high.noise, all);
      check('the low level has fewer taps: noisier than high, still under three\'s five', r.low.noise > r.high.noise && r.low.noise < r.three.noise, all);
    },
  },
];
