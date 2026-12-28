// [guard] qset verification: a game's two kinds of new effect (a post effect with levels, a settings.define row with levels) take part in presets, the stored choice
// and auto quality like the engine's own; a game's table changes (default preset changed, one added, one taken out) and a player's single change survive save and load.
// Why a second file next to qset-settings.mjs: that one pins the mechanism row by row; this one walks the paths a game and a player take, start to restart.
export const specs = [
  {
    name: "[guard] qset: a post effect with levels and a settings level row both follow the preset, the stored choice and auto quality",
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const T = threedogThreads, out = {};
        const presets = { low: { glowFx: 'low', rowFx: 'low' }, medium: { glowFx: 'medium', rowFx: 'medium' } };
        const K = T.mk(T.createEngine, 'qset-verify'), key = K.saves.storageKey('settings'); K.dispose();
        localStorage.removeItem(key);
        const make = async () => {
          const E = T.mk(T.createEngine, 'qset-verify');
          E.use(T.all.settings({ presets }));
          const rowSeen = [];
          E.settings.define('rowFx', 'high', { levels: ['low', 'medium', 'high'], switch: null, apply: l => rowSeen.push(l), menu: 'graphics' });
          await E.start(); E.dev.step(0.05);
          const glow = E.gfx.post.add({ name: 'glowFx', node: c => c, params: { samples: 16 }, levels: { low: { samples: 4 }, medium: { samples: 8 } } });
          E.dev.step(0.05);
          return { E, glow, rowSeen };
        };
        let { E, glow, rowSeen } = await make();
        E.gfx.quality.rebase({ preset: 'high' });   // a known device preset: a headless page may detect 'low'
        const lv = () => ({ glow: E.gfx.quality.get('glowFx'), row: E.gfx.quality.get('rowFx'), samples: glow.params.samples, rowRan: rowSeen.at(-1) });
        // presets: each fills both effects; ultra is not named, so the game's top level holds
        E.settings.applyPreset('low'); E.dev.step(0.05); out.low = lv();
        E.settings.applyPreset('medium'); E.dev.step(0.05); out.medium = lv();
        E.settings.applyPreset('high'); E.dev.step(0.05); out.high = lv();
        // stored: the preset name comes back with both levels
        E.settings.applyPreset('low'); E.dev.step(0.05);
        out.stored = JSON.parse(localStorage.getItem(key)).values;
        E.dispose();
        ({ E, glow, rowSeen } = await make());
        out.back = lv(); out.backQuality = E.settings.get('quality');
        // auto: both are auto steps; heavy frames take them down to the table's lowest level for them, cheap frames give it back (never below the table, never above the point)
        E.gfx.quality.rebase({ preset: 'high' });
        E.settings.applyPreset('auto'); E.dev.step(0.05);
        const a = E.view.adaptive, q = E.gfx.quality;
        const updates = [];
        const rowStep = q.autoStep('gfx.rowFx', { name: 'game.rowFx', at: 'effects', apply: v => updates.push(v) });   // a settings.define row is a step only where its game says so
        const win = cost => { for (let i = 0; i < 8; i++) E._adapt(0.125, cost, false, cost); };
        a.on = true;
        Object.assign(a, { on: true, target: 60, t: 0, good: 0, cooldown: 0, age: 10, costs: [], gpuCosts: [], gaps: [], refresh: Infinity, raisedAt: {}, wait: {}, notBefore: {}, steps: null });
        out.steps = [...a.registered.keys()].filter(n => /glowFx|rowFx/.test(n));
        for (let i = 0; i < 24; i++) win(60);
        out.down = { glow: q.running('gfx.glowFx'), row: q.running('gfx.rowFx'), point: q.get('glowFx'), samples: glow.params.samples };
        for (let i = 0; i < 160; i++) win(3);
        out.up = { glow: q.running('gfx.glowFx'), row: q.running('gfx.rowFx'), samples: glow.params.samples };
        for (let i = 0; i < 24; i++) win(60);
        out.beforeRemove = q.running('gfx.rowFx');
        const watcher = q.watchRunning('gfx.rowFx', () => updates.push('watch:' + q.running('gfx.rowFx')));
        updates.length = 0;
        rowStep.remove(); rowStep.remove();
        out.restore = updates;
        watcher.remove();
        E.dispose();
        localStorage.removeItem(key);
        return out;
      });
      const J = JSON.stringify;
      check('low and medium fill the post effect (its params) and the settings row; the preset that names neither leaves both at their top', J([r.low.glow, r.low.row, r.low.samples, r.low.rowRan]) === J(['low', 'low', 4, 'low']) && J([r.medium.glow, r.medium.row, r.medium.samples]) === J(['medium', 'medium', 8]) && J([r.high.glow, r.high.row, r.high.samples]) === J(['high', 'high', 16]), J(r));
      check('only the preset name is stored; read back, both levels and the params come back', r.stored.quality === 'low' && !Object.keys(r.stored).some(k => k.startsWith('gfx.')) && r.backQuality === 'low' && J([r.back.glow, r.back.row, r.back.samples]) === J(['low', 'low', 4]), J([r.stored, r.back]));
      check('removing a lowered step restores its base once before notifying watchers', r.beforeRemove !== 'high' && J(r.restore) === J(['high', 'watch:high']), J(r));
      check("auto: both effects are steps; heavy frames lower them (never the point), cheap frames give the level back", r.steps.length === 2 && r.down.glow !== 'high' && r.down.row !== 'high' && r.down.point === 'high' && r.up.glow === 'high' && r.up.row === 'high' && r.up.samples === 16, J([r.steps, r.down, r.up]));
    },
  },
  {
    name: "[guard] qset: the game's table (default preset changed, added, taken out) and a player's single change survive save and load; a stored name the table lost reads 'auto' with a warning",
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const T = threedogThreads, out = {};
        const K = T.mk(T.createEngine, 'qset-verify2'), key = K.saves.storageKey('settings'); K.dispose();
        localStorage.removeItem(key);
        const warns = []; const w0 = console.warn; console.warn = (...a) => { warns.push(String(a[0])); w0.apply(console, a); };
        const make = async presets => { const E = T.mk(T.createEngine, 'qset-verify2'); E.use(T.all.settings({ presets })); await E.start(); E.dev.step(0.05); return E; };
        const state = E => ({ quality: E.settings.get('quality'), shadows: E.gfx.quality.get('shadows'), ao: E.gfx.quality.get('ao'), scale: E.settings.get('renderScale'), table: Object.keys(E.settings.presets) });
        try {
          // the game moves 'medium' (shadows 'low', ao 'low') and adds 'handheld'; 'ultra' leaves
          const table = { medium: { shadows: 'low', ao: 'low' }, handheld: { shadows: 'low', ao: 'low', renderScale: 0.5 }, ultra: null };
          let E = await make(table);
          E.settings.applyPreset('medium'); out.medium = state(E);
          // the player moves one row: custom, with the rest of the preset kept
          E.settings.set('gfx.ao', 'high'); out.custom = state(E); out.customStored = JSON.parse(localStorage.getItem(key)).values;
          E.dispose();
          E = await make(table); out.customBack = state(E);
          E.settings.applyPreset('handheld'); out.handheld = state(E);
          E.dispose();
          E = await make(table); out.handheldBack = state(E);
          E.dispose();
          // the game takes 'handheld' out in a later version: the stored name is no preset any more
          warns.length = 0;
          E = await make({ ultra: null });
          out.lost = state(E); out.lostWarn = warns.some(s => /handheld/.test(s));
          E.dispose();
        } finally { console.warn = w0; localStorage.removeItem(key); }
        return out;
      });
      const J = JSON.stringify;
      check("a game's changed 'medium' fills its own levels", r.medium.quality === 'medium' && r.medium.shadows === 'low' && r.medium.ao === 'low', J(r.medium));
      check("one row moved reads 'custom', keeps the rest of the preset, and the file holds the preset name and that one row", r.custom.quality === 'custom' && r.custom.shadows === 'low' && r.custom.ao === 'high' && r.customStored['gfx.ao'] === 'high', J([r.custom, r.customStored]));
      check('after a restart the custom picture is the same one', r.customBack.quality === 'custom' && r.customBack.shadows === 'low' && r.customBack.ao === 'high', J(r.customBack));
      check("the added preset ('handheld') fills levels and a share, and survives a restart; ultra is out of the table", r.handheld.quality === 'handheld' && r.handheld.scale === 0.5 && r.handheldBack.quality === 'handheld' && r.handheldBack.scale === 0.5 && !r.handheld.table.includes('ultra'), J([r.handheld, r.handheldBack]));
      check("a stored preset the game's table no longer has reads 'auto', nothing pinned, and says so once", r.lost.quality === 'auto' && r.lostWarn, J([r.lost, r.lostWarn]));
    },
  },
  {
    name: "[guard] qset: completeness: every gfx point and every post effect has a row (its switch and its level) in the graphics tab, found by walking the engine, not a list here",
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const T = threedogThreads, K = T.mk(T.createEngine, 'qset-verify3'), key = K.saves.storageKey('settings'); K.dispose();
        localStorage.removeItem(key);
        const E = T.mk(T.createEngine, 'qset-verify3'); E.use(T.all.settings({})); await E.start();
        E.gfx.post.add({ name: 'plainFx', node: c => c });   // a post effect with no levels: its switch alone
        E.gfx.post.add({ name: 'glowFx', node: c => c, params: { samples: 16 }, levels: { low: { samples: 4 } } });
        const light = new T.THREE.DirectionalLight(0xffffff, 1); light.castShadow = true; E.scene.add(light);   // the shadows row is drawn only while a light casts
        E.dev.step(0.05);
        E.settings.current = 'graphics';
        const body = E.settings._data().body, has = k => body.includes(`data-set="${k}"`);
        // levelRows is gfxRows with a point: the walk is the one the menu and the stored choice use
        const rows = [...E.gfx.quality.points().map(p => p.name), ...E.gfx.post.list().map(h => h.name)];
        const missing = [];
        for (const r of T.gfxRows(E)) {
          if (r.switchKey && !has(r.switchKey)) missing.push(r.switchKey);
          if (r.point && !has(r.key)) missing.push(r.key);
        }
        const covered = new Set(T.gfxRows(E).flatMap(r => [r.name, r.key].filter(Boolean)).map(n => n.replace(/^gfx\./, '')));
        // an effect a method row stands for has no row of its own: the antialias effects (the antialias row) and the engine's upscale stage (the upscaler row, render.upscaler: a method point, not a switch)
        const antialias = new Set(['fxaa', ...E.gfx.post.byRole('antialias').map(h => h.name), ...E.gfx.post._list.filter(h => h._def === E.gfx.post._upscaleDef).map(h => h.name)]);
        const noRow = rows.map(n => n.replace(/^gfx\./, '')).filter(n => !covered.has(n) && !antialias.has(n));
        return { missing, noRow, n: rows.length, hasPlain: has('plainFx'), hasGlow: has('glowFx') && has('gfx.glowFx') };
      });
      check(`every point and post effect (${r.n}) is a row, and the graphics tab draws each row's controls (missing: ${r.missing.join(', ') || 'none'})`, r.missing.length === 0 && r.noRow.length === 0 && r.n > 8, JSON.stringify(r));
      check('a post effect added with no levels shows its switch; one with levels shows both', r.hasPlain && r.hasGlow, JSON.stringify(r));
    },
  },
];
