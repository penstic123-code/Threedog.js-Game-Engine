// shadow.autoUpdate has one writer, core/scene/gameLights.js. A shadow budget on a light the idle-shadow rule has stopped must neither be undone
// by the rule nor leave the light frozen once the budget is removed.
export const specs = [
  {
    name: '[guard] shadow ownership: stale handles, refusal, policy remounts and bias across camera changes',
    url: '/tests/lights/index.html',
    notRealWebGPU: 'Shadow state with a controlled light registry',
    async run({ check }) {
      const { getEventListeners } = await import('node:events'), T = await import('three/webgpu');
      const { defineShadows, defineShadowLevel } = await import('../../render/shadows.js');
      const { watchGameLights } = await import('../../core/scene/gameLights.js');
      const { createDefaultLights } = await import('../../render/lights.js');
      const controller = new AbortController(), points = new Map();
      const mod = { get: k => points.get(k), has: k => points.has(k), define(k, spec) {
        const point = { value: () => spec.base ?? 'high', watch: () => ({ remove() {} }) };
        points.set(k, point); return { point };
      } };
      const e = { mod, _runtime: {}, scene: new T.Scene(), camera: new T.PerspectiveCamera(55, 1, 0.1, 500), view: { focus: new T.Vector3() },
        host: {}, signal: controller.signal, renderer: { shadowMap: { enabled: true, autoUpdate: true } },
        gfx: { quality: { running: () => 'high', watchRunning: () => ({ remove() {} }) } } };
      defineShadowLevel(e); e.gfx.lights = createDefaultLights(e, { add: true }); defineShadows(e, { owned: true }); watchGameLights(e);
      const api = e.gfx.shadows, light = e.gfx.lights.sun, s = light.shadow;
      const draw = () => { e._gameLights.frame(); api._frame(); };
      const layer = count => api.add({ kind: 'cascades', light, count });
      const listeners = () => getEventListeners(e.signal, 'abort').length;
      const refused = fn => { try { fn(); return false; } catch { return true; } };
      try {
        api._beforeCompile(); draw();
        const before = listeners();
        for (let i = 0; i < 4; i++) { light.castShadow = false; draw(); light.castShadow = true; draw(); }
        check('policy remounts keep one lifetime listener', listeners() === before);
        const a = layer(2); a.remove();
        const b = layer(3); a.set({ count: 2 }); a.remove();
        check('retired handles cannot change a later overlay', api.csm.cascades === 3);
        b.remove();
        const one = layer(1), cache = api.add({ kind: 'cache', light, static: () => false });
        check('a cache blocks restoring multiple maps', refused(one.remove) && !api.csm);
        cache.remove(); one.remove();
        check('restore can be retried', api.csm.cascades === 4);
        const box = layer(1);
        e.camera.far = 55; e.camera.updateProjectionMatrix(); draw();
        check('the resized box uses its own texel width', Math.abs(s.normalBias - 55 / s.mapSize.x) < 1e-8);
        s.normalBias = 0.37; s.radius = 7;
        e.camera.far = 42; e.camera.updateProjectionMatrix(); draw();
        check('a direct write immediately before a rebuild survives it', s.normalBias === 0.37 && s.radius === 7);
        box.remove();
        const lamp = new T.PointLight(0xffffff, 0); lamp.castShadow = true; e.scene.add(lamp); draw();
        check('invalid budget leaves an idle lamp unclaimed', refused(() => api.add({ kind: 'budget', light: lamp, every: 0 }))
          && !e._gameLights.budgeted(lamp) && e._gameLights.idled(lamp));
      } finally { controller.abort(); e._gameLights.dispose(); }
    },
  },
  {
    name: '[guard] shadow budget and the idle-shadow rule: one owner of autoUpdate, either order, a light that lights up never freezes',
    url: '/tests/lights/index.html',
    async run({ check, ev }) {
      const r = await ev(async () => {
        await engine.loading.wait();
        engine.dev.halt();
        const T = __threedogThree, step = () => engine.dev.step(1 / 60);
        const lamp = () => { const l = new T.PointLight(0xffffff, 0); l.castShadow = true; engine.scene.add(l); return l; };
        const out = {};
        // order 1: idled in the dark, budget added, the lamp lights up, budget removed
        const a = lamp(); step();
        out.idled = engine.describe().render.lights.some(x => x.shadowIdled);
        const h = engine.gfx.shadows.add({ kind: 'budget', light: a, every: 3 });
        a.intensity = 1; step();
        out.budgetKept = a.shadow.autoUpdate;   // still the budget's: false for every 3
        h.remove(); step();
        out.liveAfter = a.shadow.autoUpdate;   // lit and no budget: redraws every frame
        // order 2: budget every 1 added while idled must not make the game own the light for good
        const b = lamp(); step();
        const h2 = engine.gfx.shadows.add({ kind: 'budget', light: b, every: 1 });
        step(); h2.remove();
        b.intensity = 0; step();
        out.idledAgain = b.shadow.autoUpdate === false;
        engine.scene.remove(a, b);
        return out;
      });
      check('[guard] idle rule: a dark shadow-casting light is idled', r.idled, JSON.stringify(r));
      check('[guard] budget every 3 survives the light lighting up (autoUpdate stays the budget\'s)', r.budgetKept === false, JSON.stringify(r));
      check('[guard] removing the budget on a lit light gives back a live shadow, not a frozen one', r.liveAfter === true, JSON.stringify(r));
      check('[guard] a budget added while idled does not take the light out of the idle rule', r.idledAgain, JSON.stringify(r));
    },
  },
];
