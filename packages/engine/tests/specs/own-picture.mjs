// [guard] A game can take every picture value the engine writes, like plain three.js: after its write or engine.view.manual(key) the engine does not write it back,
// and describe().owned / describe().render say so. createEngine({ picture: false }) is the one "the engine draws nothing" switch.
const PAGE = '/tests/threads/';

export const specs = [
  {
    name: '[guard] sun light position: a game write or manual("sunLight") stays through frames, and the shadow follow does not read as a game write',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, THREE } = threedogThreads, T = threedogThreads.all, { createEngine } = T;
        const E = mk(createEngine, 'own-sun-pos');
        E.use(T.calendar({ time: '12:00' }), T.sky());
        await E.start();
        const sun = E.gfx.lights.sun, row = () => E.describe().owned['sky.sunLight.position'];
        // the focus moves: the follow shifts the light with its target, which is the engine's step, not a game write
        for (let i = 0; i < 4; i++) { E.view.focus.x += 3; E.dev.step(0.25); }
        const quiet = row()?.writer;
        // the shadow box keeps a game's direction and re-centres the light on its target: the direction is what the game's write leaves
        const dirOf = () => sun.position.clone().sub(sun.target.position).normalize().toArray().map(v => Math.round(v * 1e3) / 1e3);
        sun.position.copy(sun.target.position).add({ x: 10, y: 20, z: 30 });
        E.dev.step(0.25); E.dev.step(0.25);
        const written = [dirOf(), row()?.writer];
        E.view.manual('sunLight', false);
        E.dev.step(0.25);
        E.view.manual('sunLight');
        sun.position.copy(sun.target.position).add({ x: 5, y: 6, z: 7 });
        for (let i = 0; i < 3; i++) E.dev.step(0.25);
        const manual = [dirOf(), row()?.writer, E.describe().owned['sky.sunLight']?.writer];
        E.dispose();
        return { quiet, written, manual };
      });
      check('the follow step is not a game write: the row stays engine', r.quiet === 'engine', String(r.quiet));
      check('a direct write to the sun light position keeps its direction and is listed as three (engine yielded)', JSON.stringify(r.written[0]) === '[0.267,0.535,0.802]' && /yielded/.test(r.written[1]), JSON.stringify(r.written));
      check('manual("sunLight") takes position and colour together', JSON.stringify(r.manual[0]) === '[0.477,0.572,0.667]' && /manual/.test(r.manual[1]) && /manual/.test(r.manual[2]), JSON.stringify(r.manual));
    },
  },
  {
    name: '[guard] shadow.lights: manual("shadowLights") leaves the game point light as the game wrote it under shadows.lights=false, and hands it back',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, THREE } = threedogThreads, T = threedogThreads.all, { createEngine } = T;
        const E = mk(createEngine, 'own-shadow-lights', { picture: false });
        const pl = new THREE.PointLight(0xffffff, 5, 20); pl.castShadow = true; pl.position.set(0, 3, 0); E.scene.add(pl);
        await E.start();
        E.dev.step(0.1);
        const on0 = pl.castShadow;
        const hold = E.mod('shadows.lights', { owner: 'test', layer: 'system', set: false });
        E.dev.step(0.1); E.dev.step(0.1);
        const held = pl.castShadow;
        E.view.manual('shadowLights');   // gives back what the hold turned off, then leaves the light alone
        E.dev.step(0.1); E.dev.step(0.1);
        const manual = [pl.castShadow, E.describe().owned['shadow.lights']?.writer];
        pl.castShadow = false; pl.castShadow = true; E.dev.step(0.1);
        const stays = pl.castShadow;
        E.view.manual('shadowLights', false);
        E.dev.step(0.1); E.dev.step(0.1);
        const back = pl.castShadow;
        hold.remove?.();
        E.dispose();
        return { on0, held, manual, stays, back };
      });
      check('the hold turns the game light off (the engine writes it)', r.on0 === true && r.held === false, JSON.stringify(r));
      check('manual: castShadow is the game\'s again, the row says manual', r.manual[0] === true && /manual/.test(r.manual[1]) && r.stays === true, JSON.stringify(r));
      check('handed back: the hold applies again', r.back === false, JSON.stringify(r));
    },
  },
  {
    name: '[guard] describe().render says who draws the frame and the picture: frame goes to game once the game renders the canvas itself',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all, { createEngine } = T;
        const E = mk(createEngine, 'own-frame-desc');
        await E.start();
        E.dev.step(0.1);
        const before = [E.describe().render.frame, E.describe().render.picture];
        E.renderer.render(E.scene, E.camera);   // a full-canvas draw outside the engine frame
        E.dev.step(0.1);
        const after = E.describe().render.frame;
        E.dev.step(0.1);
        const handed = E.describe().render.frame;
        E.dispose();
        return { before, after, handed };
      });
      check('frame engine / picture engine at the start', JSON.stringify(r.before) === '["engine","engine"]', JSON.stringify(r));
      check('frame game after the game drew the canvas', r.after === 'game', JSON.stringify(r));
      check('frame engine again once the game stopped', r.handed === 'engine', JSON.stringify(r));
    },
  },
  {
    name: '[guard] picture: false: no engine light or environment in the scene, no background, the post chain is empty, describe says picture game',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all, { createEngine } = T;
        const E = mk(createEngine, 'own-picture-false', { picture: false });
        await E.start();
        for (let i = 0; i < 4; i++) E.dev.step(0.1);
        const lightsInScene = []; E.scene.traverse(o => { if (o.isLight) lightsInScene.push(o.type); });
        const d = E.describe().render;
        const out = { lightsInScene, env: !!E.scene.environment, bg: E.scene.background, chain: E.gfx.post._list.map(h => h.name), picture: d.picture, defaults: d.defaults.map(x => x.what), lights: d.lights.length };
        E.dispose();
        return out;
      });
      check('no light of the engine in the scene', r.lightsInScene.length === 0 && r.lights === 0, JSON.stringify(r));
      check('no environment, no background', r.env === false && r.bg === null, JSON.stringify([r.env, r.bg]));
      check('the post chain is empty', r.chain.length === 0, JSON.stringify(r.chain));
      check("describe().render.picture is 'game' and lists no engine default light, environment or background", r.picture === 'game' && !r.defaults.some(w => /lights|environment|background$/.test(w)), JSON.stringify(r.defaults));
    },
  },
];
