// shadow.autoUpdate has one writer, core/scene/gameLights.js. A shadow budget on a light the idle-shadow rule has stopped must neither be undone
// by the rule nor leave the light frozen once the budget is removed.
export const specs = [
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
