// [guard] The base fov, the pixel ratio's base and the view range each have one owner and no "last writer wins":
//   view.fov.base   camera modules (engine layer), the game (game layer) and the player's slider (settings layer) are entries on one shared value
//   render.pixelRatio  its base follows the device preset's renderScale share; the renderScale a player picks is a share of the whole; adaptive resolution only goes under it
//   view.far.base   the camera's far at creation is the base; terrain's view range is the engine layer, a game's own entry sits above it, release brings the base back
const THREADS = '/tests/threads/';
const show = o => JSON.stringify(o);

export const specs = [
  {
    name: '[guard] fov: slider, game entry and camera switches give one value whatever the order; the slider ends at the default and the game shows again',
    url: THREADS,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const T = threedogThreads.all, out = {};
        const E = threedogThreads.mk(T.createEngine, 'view-fov', {});
        E.use(T.world(), T.settings({ sections: ['camera'] }));
        const fp = E.cameras.add(T.firstPersonRig({ fov: 80 }), { blend: 0 });
        await E.start();
        const go = () => { for (let i = 0; i < 3; i++) E.dev.step(1 / 60); return E.camera.fov; };
        out.point = E.mod.has('view.fov.base');
        out.start = go();
        // a game entry shows over the camera's own fov, and stays over a switch of rigs
        E.mod('view.fov.base', { owner: 'zoom', set: 60 });
        out.game = go();
        const td = E.cameras.add(T.topDownRig(), { priority: 5, blend: 0 }); out.gameAfterSwitch = go();
        // the player's slider is above the game's, set before or after a switch, and a listener of the game that runs after the settings' one cannot take it back
        E.mod('view.fov.base', { owner: 'zoom', set: 55 });   // the game changes its mind; the slider still wins
        E.settings.set('camera.fov', 70); out.slider = go();
        td.remove(); out.sliderAfterSwitch = go();
        // back at the default: the slider's entry is gone and the game's shows
        E.settings.reset('camera.fov'); out.reset = go();
        // a value the player chose that equals the slider's start (the first-person rig's 80) holds over the game's 55; reset hands the game's back
        E.settings.set('camera.fov', 80); out.explicitDefault = go();
        E.settings.reset('camera.fov'); out.resetAgain = go();
        E.dispose();
        return out;
      });
      check('view.fov.base is a shared value', r.point === true, show(r));
      check('a game entry shows over the camera\'s fov and over a camera switch', r.game === 60 && r.gameAfterSwitch === 60, show(r));
      check('the player\'s slider wins over the game, also after a switch', r.slider === 70 && r.sliderAfterSwitch === 70, show(r));
      check('the slider back at the default lets the game\'s entry show', r.reset === 55, show(r));
      check('a choice equal to the default holds over the game fov fov until reset', r.explicitDefault === 80 && r.resetAgain === 55, show(r));
    },
  },
  {
    name: '[guard] pixel ratio: the device preset sets the base (the whole ratio times its renderScale share), the renderScale a player picks is a share of the whole; a ratio the game chose at creation does not follow',
    url: THREADS,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const T = threedogThreads.all, out = {};
        const dpr0 = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio');
        Object.defineProperty(window, 'devicePixelRatio', { value: 1.25, configurable: true });   // 1.25: the whole ratio; the low preset's renderScale 0.75 of it is 0.94
        try {
          const E = threedogThreads.mk(T.createEngine, 'view-preset', {});
          E.use(T.world(), T.settings({ sections: ['graphics'] }));
          await E.start();
          // the ratio drawn is the buffer's times the scene scale s: a preset under the whole ratio keeps the buffer and moves s (the post chain upscales), so the share is read from describe
          const Q = E.gfx.quality, pr = () => E.describe().render.scale.current, step = () => E.dev.step(1 / 60);
          Q.rebase({ preset: 'high' }); step(); out.high = pr();
          Q.rebase({ preset: 'low' }); step(); out.low = pr(); out.base = E.mod.get('render.pixelRatio').base; out.whole = E.view.adaptive.base;
          Q.rebase({ preset: 'high' }); step(); out.back = pr();
          E.settings.applyPreset('low'); step(); out.player = pr(); out.playerWhole = E.view.adaptive.base;
          E.settings.applyPreset('high'); step(); out.playerHigh = pr();
          E.dispose();
          const G = threedogThreads.mk(T.createEngine, 'view-preset2', { pixelRatio: 1.1 });
          G.use(T.world()); await G.start();
          G.gfx.quality.rebase({ preset: 'low' }); G.dev.step(1 / 60);
          out.game = G.renderer.getPixelRatio();
          G.dispose();
        } finally { Object.defineProperty(window, 'devicePixelRatio', dpr0 ?? { value: 1, configurable: true }); }
        return out;
      });
      check('device preset high: the whole ratio', r.high === 1.25, show(r));
      check('device preset low: the whole ratio times its renderScale share (0.75), adaptive.base stays the whole', r.low === 0.94 && r.base === 0.94 && r.whole === 1.25, show(r));
      check('the device preset back to high brings the ratio back', r.back === 1.25, show(r));
      check("the player's low preset is the same share of the whole, and high gives it back", r.player === 0.94 && r.playerWhole === 1.25 && r.playerHigh === 1.25, show(r));
      check('a ratio the game chose at creation stays', r.game === 1.1, show(r));
    },
  },
  {
    name: '[guard] viewFar: the view range going down brings camera.far down; a game that owns far keeps its value',
    url: THREADS,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const T = threedogThreads.all, out = {};
        const E = threedogThreads.mk(T.createEngine, 'view-far', {});
        E.use(T.world()); await E.start();
        out.point = E.mod.has('view.far.base'); out.base = E.mod.get('view.far.base').base; out.start = E.camera.far;
        E.viewFar(900); out.up = E.camera.far;
        E.viewFar(400); out.down = E.camera.far;
        // a game entry above terrain's stays through the view range changing, and terrain's value shows again when it goes
        E.mod('view.far.base', { owner: 'my-far', set: 5000 }); out.game = E.camera.far;
        E.viewFar(300); out.gameAfter = E.camera.far;
        E.mod.get('view.far.base').release('my-far'); out.gameGone = E.camera.far;
        E.mod.get('view.far.base').release('terrain'); out.released = E.camera.far;
        E.viewFar(300);
        const mine = E.view.manual('far'); E.camera.far = 5000; E.viewFar(250); out.manual = E.camera.far; mine.remove();
        E.dispose();
        return out;
      });
      check('far follows the range up and down', r.up === 900 && r.down === 400, show(r));
      check('far is a shared value whose base is the camera far at creation', r.point === true && r.base === r.start, show(r));
      check('a game entry above the terrain value keeps its far while the view range changes, and the terrain value shows again after it', r.game === 5000 && r.gameAfter === 5000 && r.gameGone === 300, show(r));
      check('releasing the terrain value entry brings the base back', r.released === r.base, show(r));
      check('a game that owns far keeps it', r.manual === 5000, show(r));
    },
  },
  {
    name: '[guard] terrain far: the terrain module sets the view range on camera.far, and unuse gives the base back',
    url: THREADS,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const T = threedogThreads.all, out = {};
        const E = threedogThreads.mk(T.createEngine, 'view-far-terrain', {});
        E.use(T.world()); await E.start();
        out.base = E.mod.get('view.far.base').base;
        E.use(T.terrain({ seed: 1 })); E.dev.step(1 / 60);
        out.with = E.camera.far; out.entry = E.mod.get('view.far.base').names?.() ?? null;
        E.unuse('terrainDraw'); E.unuse('terrain'); E.dev.step(1 / 60);
        out.after = E.camera.far;
        E.dispose();
        return out;
      });
      check('terrain sets the far of its view range', r.with !== r.base, show(r));
      check('unuse(terrain) releases its far entry: the base is back', r.after === r.base, show(r));
    },
  },
];
