// The reach a shadow takes toward the light (the cascades' lightMargin, one map's distance behind its box) follows the casters' height over the sun's elevation.
// A sun that sinks a little each frame must not re-project and redraw the maps every frame: the reach grows with room to spare and shrinks only well below.
export const specs = [
  {
    name: 'shadow reach slack: a slowly sinking sun moves the cascades margin and one map\'s far plane a bounded number of times, always far enough',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { THREE, createEngine } = threedogTest;
        const e = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'shadow-reach-slack', pixelRatio: 1, lights: false });
        await e.start(); e.dev.halt?.();
        e.gfx.quality.rebase({ preset: 'high' });
        const tower = new THREE.Mesh(new THREE.BoxGeometry(10, 100, 10), new THREE.MeshStandardMaterial()); tower.position.y = 50; tower.castShadow = true;
        const light = new THREE.DirectionalLight(0xffffff, 2); light.castShadow = true;
        e.scene.add(tower, light, light.target);
        e.camera.position.set(0, 30, 45); e.camera.lookAt(0, 0, 0);
        const N = 300, aim = i => { const a = (40 - 20 * i / N) * Math.PI / 180; light.position.set(Math.cos(a) * 60, Math.sin(a) * 60, 0); };   // 40° down to 20° over N frames
        const run = (read, need) => {
          let moves = 0, last = NaN, short = 0;
          for (let i = 0; i <= N; i++) {
            aim(i); e.dev.step(1 / 60, { describe: false });
            const v = read();
            if (v !== last) moves++;
            last = v;
            if (v < need(i)) short++;
          }
          return { moves, short, last };
        };
        const tall = i => 100 / Math.sin((40 - 20 * i / N) * Math.PI / 180);   // the tower's top, up the ray toward the light
        aim(0);
        const h = e.gfx.shadows.add({ kind: 'cascades', light, count: 3, maxFar: 80 });
        const cas = run(() => h.csm.lightMargin, tall);
        h.remove();
        aim(0);
        const one = e.gfx.shadows.add({ kind: 'cascades', light, count: 1, maxFar: 80 });
        const box = run(() => light.shadow.camera.far, i => tall(i) + 80);
        one.remove();
        e.dispose?.();
        return { cas, box };
      });
      // 40° -> 20° doubles the reach (sin 40° / sin 20° = 1.88): with a tenth of room per move that is about 7 moves, not one per frame
      check('the cascades margin moves a bounded number of times while the sun sinks (not every frame)', r.cas.moves <= 15, JSON.stringify(r));
      check('the cascades margin always reaches the tower\'s top', r.cas.short === 0, JSON.stringify(r));
      check('one map\'s far plane moves a bounded number of times while the sun sinks', r.box.moves <= 15, JSON.stringify(r));
      check('one map\'s far plane always reaches the tower\'s top and the box', r.box.short === 0, JSON.stringify(r));
    },
  },
  {
    name: "shadow reach walk: the margin's look over the casters is spread over frames, never the whole scene in one, and still catches a tower added later",
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { THREE, createEngine } = threedogTest;
        const e = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'shadow-reach-walk', pixelRatio: 1, lights: false });
        await e.start(); e.dev.halt?.();
        const light = new THREE.DirectionalLight(0xffffff, 2); light.castShadow = true; light.position.set(0, 60, 60);
        e.scene.add(light, light.target);
        // many casters, each counting how often anything asks whether it casts: the margin's walk is what asks
        const N = 20000, geo = new THREE.BoxGeometry(1, 1, 1), mat = new THREE.MeshBasicMaterial(), G = new THREE.Group();
        let reads = 0;
        for (let i = 0; i < N; i++) {
          const m = new THREE.Mesh(geo, mat); m.position.set(5000 + i % 200, 0.5, Math.floor(i / 200));   // far off to the side: no camera or shadow map culls them in, so the renderer never asks
          let cast = true; Object.defineProperty(m, 'castShadow', { get() { reads++; return cast; }, set(v) { cast = v; } });
          G.add(m);
        }
        e.scene.add(G);
        const h = e.gfx.shadows.add({ kind: 'cascades', light, count: 2, maxFar: 80 });
        const step = () => { reads = 0; e.dev.step(1 / 60, { describe: false }); return reads; };
        let most = 0;
        for (let i = 0; i < 150; i++) most = Math.max(most, step());
        const tower = new THREE.Mesh(new THREE.BoxGeometry(4, 300, 4), mat); tower.position.y = 150; tower.castShadow = true; e.scene.add(tower);
        let caught = -1;   // the sun is 45° up: the tower's top is 300 / sin 45° up the ray
        for (let i = 0; i < 400 && caught < 0; i++) { most = Math.max(most, step()); if (h.csm.lightMargin >= 300 / Math.SQRT1_2) caught = i; }
        h.remove(); e.dispose?.();
        return { most, caught, N };
      });
      check('no frame asks every caster: the walk is spread over frames', r.most > 0 && r.most < r.N / 4, JSON.stringify(r));
      check('a tower added later is caught within a few seconds', r.caught >= 0, JSON.stringify(r));
    },
  },
];
