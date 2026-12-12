// A kept shadow map (engine.gfx.shadows.add({ kind: 'cache' })) fades at its box edge exactly when the engine sizes that light's box (the engine sun, a light with
// a box): decided from who owns the box, not from whether the edge-fade node happened to be mounted when the cache was asked for.
export const specs = [
  {
    name: 'shadow cache fade: the kept map fades on the engine sun and on a boxed light, not on a game light without a box, whatever node was there before',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { THREE, createEngine } = threedogTest;
        const e = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'shadow-cache-fade', pixelRatio: 1 });
        await e.start(); e.dev.halt?.();
        const fadeOf = l => l.shadow.shadowNode?._fade;
        const sun = e.gfx.lights.sun;
        delete sun.shadow.shadowNode;   // before the sun's edge fade is mounted again (each frame): a cache asked for at startup lands here
        const one = e.gfx.shadows.add({ kind: 'cascades', light: sun, count: 1 });   // the engine sun carries cascades; the cache needs its one-map form
        delete sun.shadow.shadowNode;
        const a = e.gfx.shadows.add({ kind: 'cache', light: sun, static: () => true });
        const out = { sun: fadeOf(sun) };
        a.remove(); one.remove();
        const lamp = new THREE.DirectionalLight(); lamp.castShadow = true; e.scene.add(lamp, lamp.target);
        const b = e.gfx.shadows.add({ kind: 'cache', light: lamp, static: () => true });
        out.plain = fadeOf(lamp);
        b.remove();
        const box = e.gfx.shadows.add({ kind: 'box', light: lamp, extent: 20 });
        delete lamp.shadow.shadowNode;
        const c = e.gfx.shadows.add({ kind: 'cache', light: lamp, static: () => true });
        out.boxed = fadeOf(lamp);
        c.remove(); box.remove();
        e.dispose?.();
        return out;
      });
      check('the engine sun\'s kept map fades at its edge', r.sun === true, JSON.stringify(r));
      check('a game light without a box keeps a plain map', r.plain === false, JSON.stringify(r));
      check('a light with an engine box fades at its edge', r.boxed === true, JSON.stringify(r));
    },
  },
];
