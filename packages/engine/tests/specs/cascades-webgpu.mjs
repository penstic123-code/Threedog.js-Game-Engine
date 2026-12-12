// Cascaded shadows on WebGPURenderer (docs/plans/done/2026-11-03-webgpu-phase2.md section 7 step 6, user decision 4). A guard: on the WebGPU
// route engine.gfx.shadows.add({ kind: 'cascades', light: sun }) is three's CSMShadowNode on the sun (render/cascades.tsl.js), so a game's MeshStandardMaterial
// and its NodeMaterial are each lit once (ground as bright as with one shadow map), no material is patched or listed in describe().owned,
// the cascades really cast (E2 drew none: the cascade shadow cameras kept the sky's far), include() is a no-op with a hint, budget
// reaches the cascades' own switches, and switching off restores the engine's own set. The WebGL side stays tests/specs/cascades.mjs.
export const specs = [
  {
    name: '[guard] cascaded shadows on WebGPU: CSMShadowNode on the sun, every material lit once, nothing patched or owned, shadows drawn, off restores',
    url: '/tests/cascades-webgpu/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const r = await ev(() => window.cascadesWebGPU());
      console.log('  cascades webgpu numbers:', JSON.stringify(r));
      check('cascades 3 is one CSMShadowNode on engine.gfx.lights.sun with 3 cascades; the scene has one DirectionalLight (no extra lights to light anything twice)',
        r.csm.node && r.csm.onSun && r.csm.cascades === 3 && r.csm.dirLights === 1, JSON.stringify(r.csm));
      check(`the budget counts the caster once per cascade map: shadow draws ${r.budget.one - 1} -> ${r.budget.three - 1} (cascades 1 -> 3, x3)`,
        r.budget.one > 1 && r.budget.three - 1 === 3 * (r.budget.one - 1), JSON.stringify(r.budget));
      check('engine.gfx.shadows.setMapSize (photo mode) resizes every cascade map, drawn at the new size, and back',
        r.mapSize.cascades.every(s => s === 1024) && r.mapSize.sun === 1024 && r.mapSize.drawn.every(w => w === 1024) && r.mapSize.back.every(s => s === r.mapSize.size0), JSON.stringify(r.mapSize));
      check('light.shadow.intensity reaches every cascade', r.shadowIntensity.length === 3 && r.shadowIntensity.every(s => s === 0.3), JSON.stringify(r.shadowIntensity));
      check('the cascade shadow cameras reach lightMargin (the casters height over the sun elevation, plus MARGIN_PAD 50 m) + 2 x maxFar (240 m), so the far cascades reach the ground',
        r.csm.margin >= 50 && r.csm.far === r.csm.margin + 240 && r.csm.cascadeFar?.every(f => f === r.csm.far), JSON.stringify(r.csm));
      check(`the brightness measure can tell "lit twice": a second sun-like light takes the same spots ${r.one.std} / ${r.one.node} -> ${r.twice.std} / ${r.twice.node}`,
        r.twice.std > r.one.std * 1.2 && r.twice.node > r.one.node * 1.2, JSON.stringify(r.twice));
      check(`a game MeshStandardMaterial is lit once: lit ground ${r.one.std} -> ${r.three.std} (cascades 1 -> 3, < 2%)`,
        Math.abs(r.ratio.std) < 0.02 && r.one.std > 20, JSON.stringify(r.ratio));
      check(`a game MeshStandardNodeMaterial is lit once: lit ground ${r.one.node} -> ${r.three.node} (cascades 1 -> 3, < 2%)`,
        Math.abs(r.ratio.node) < 0.02 && r.one.node > 20, JSON.stringify(r.ratio));
      check(`the cascades cast: the box casting or not changes ${r.shadow.changed}% of the picture (> 0.5%)`, r.shadow.changed > 0.5, JSON.stringify(r.shadow));
      check('no material is patched (no csm patch) and describe().owned has no csm row', r.patches.std === '' && r.patches.node === '' && r.patches.box === '' && r.owned.length === 0,
        JSON.stringify({ patches: r.patches, owned: r.owned }));
      check('budget every 3 turns off autoUpdate on every cascade shadow (per-light switch on WebGPU, render/backend.js)',
        r.every.auto.length === 3 && r.every.auto.every(a => a === false) && r.every.sunAuto === false, JSON.stringify(r.every));
      check('three frames with cascades and budget every 3 walk the scene 0 times (shadow lights are tracked on add / remove, not found by traverse)',
        r.every.walks === 0, JSON.stringify(r.every));
      check('the game\'s options removed: the engine\'s own set is back (4 maps on high, reach 120 m, about the picture of one map: under 1.5% of the pixels differ); the sun that stops casting gives it up: no node, stand-in lights gone, the sun\'s own shadow box back',
        r.policy.cascades === 4 && r.policy.maxFar === 120 && r.policy.onSun && r.policy.same < 1.5 && r.off.csm === null && r.off.node && r.off.gone && r.off.far === 500, JSON.stringify([r.policy, r.off]));
    },
  },
  {
    name: '[guard] engine sun: cascades by default on every level, count 2/3/4/4, mounted before the first compile, box / cache on it refused by name',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { THREE, createEngine } = threedogTest;
        const out = {}, N = 96;
        const err = f => { try { f(); return ''; } catch (x) { return x.message; } };
        const e = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'engine-sun-cascades', pixelRatio: 1 });
        const ground = new THREE.Mesh(new THREE.PlaneGeometry(600, 600).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0xbbbbbb, roughness: 1 }));
        ground.receiveShadow = true;
        const tower = new THREE.Mesh(new THREE.BoxGeometry(30, 60, 30), new THREE.MeshStandardMaterial({ color: 0x808080 }));
        tower.position.set(0, 30, -80); tower.castShadow = true;   // 80 m in front of the camera: a far cascade's, not the old 60 m box's
        e.scene.add(ground, tower);
        e.camera.position.set(0, 25, 0); e.camera.lookAt(0, 0, -80);
        out.beforeStart = e.gfx.shadows.csm;   // not mounted at construction: the saved settings come first
        // the saved preset arrives from a module's init, as the settings module's does, after the engine exists and before the startup compile
        e.use({ name: 'saved-preset', type: 'rules', init(x) { x.mod('gfx.shadows', { owner: 'saved', layer: 'settings', set: 'low' }); } });
        // how many cascade nodes the sun gets while start() runs: one, made after the saved level arrived (a set made before it would be rebuilt at the new count)
        let nodes = 0, held;
        Object.defineProperty(e.gfx.lights.sun.shadow, 'shadowNode', { configurable: true, get: () => held, set: v => { if (v?.isCascadeNode) nodes++; held = v; } });
        await e.start(); e.dev.halt?.();
        out.start = { nodes };
        const sun = e.gfx.lights.sun, R = e.renderer, rt = new THREE.WebGLRenderTarget(N, N);
        out.atStart = { cascades: e.gfx.shadows.csm?.cascades, programs: e.dev.startup.programs.ready };
        const shot = async () => {
          e.dev.step(1 / 30, { describe: false });
          R.setRenderTarget(rt); R.render(e.scene, e.camera);
          const bytes = await R.readRenderTargetPixelsAsync(rt, 0, 0, N, N);
          R.setRenderTarget(null);
          return Array.from(bytes);
        };
        const changed = (a, b) => { let n = 0; for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) > 8) n++; return n / (a.length / 4) * 100; };
        // what three builds in the frames a player sees first: the post chain's own first draw (the AO pass) is built there, a lit mesh or a shadow depth material is a recompile
        const built = [], prevHook = e.renderer.debug.onNodeBuilderCreated;
        e.renderer.debug.onNodeBuilderCreated = (b, ro) => { built.push(ro.object?.isMesh ? 'mesh:' + (ro.material?.name || ro.material?.type) : (ro.material?.name || ro.object?.type)); prevHook?.(b, ro); };
        for (let i = 0; i < 3; i++) e.dev.step(1 / 30, { render: true, describe: false });   // the frames a player sees: the canvas, not a target of our own
        e.renderer.debug.onNodeBuilderCreated = prevHook;
        out.firstFrames = { built };
        // every level: its count, the same reach
        const lvl = v => e.mod('gfx.shadows', { owner: 'saved', layer: 'settings', set: v });
        out.levels = {};
        for (const v of ['low', 'medium', 'high', 'ultra']) { lvl(v); await shot(); out.levels[v] = { cascades: e.gfx.shadows.csm?.cascades, maxFar: e.gfx.shadows.csm?.maxFar }; }
        e.camera.far = 80; await shot(); out.shortFar = e.gfx.shadows.csm?.maxFar; e.camera.far = 2000;
        // a tower 80 m out casts: the old 60 m box left everything past it unshadowed
        lvl('low'); await shot();
        tower.castShadow = false; const without = await shot(); tower.castShadow = true;
        out.far = { changed: changed(without, await shot()), cascades: e.gfx.shadows.csm?.cascades };
        // box and cache on the engine sun
        out.refused = { box: err(() => e.gfx.shadows.add({ kind: 'box', light: sun })), cache: err(() => e.gfx.shadows.add({ kind: 'cache', light: sun, static: ground })) };
        const one = e.gfx.shadows.add({ kind: 'cascades', light: sun, count: 1, maxFar: 90 });
        const kept = e.gfx.shadows.add({ kind: 'cache', light: sun, static: ground });
        await shot(); await shot();
        out.cache = { csm: e.gfx.shadows.csm, redraw: err(() => kept.redraw()) };
        out.cacheTwice = err(() => one.set({ count: 3 }));
        kept.remove(); one.remove(); await shot();
        out.back = e.gfx.shadows.csm?.cascades;
        // the sun stops casting: the set goes, and it comes back
        sun.castShadow = false; await shot(); out.off = e.gfx.shadows.csm;
        sun.castShadow = true; await shot(); out.on = e.gfx.shadows.csm?.cascades;
        rt.dispose(); e.dispose();
        return out;
      });
      check('[guard] not mounted at construction: the saved settings arrive first, so one cascade node is made, at the saved level\'s count (2 on the saved low) and the first frames build no lit material or shadow program',
        r.beforeStart === null && r.start.nodes === 1 && r.atStart.cascades === 2 && r.firstFrames.built.every(n => /^mesh:(RTT|GTAO)$/.test(n)), JSON.stringify([r.beforeStart, r.atStart, r.firstFrames, r.start]));
      check('[guard] the engine sun draws 2 / 3 / 4 / 4 cascades on low / medium / high / ultra, all over min(120 m, camera.far)',
        r.levels.low.cascades === 2 && r.levels.medium.cascades === 3 && r.levels.high.cascades === 4 && r.levels.ultra.cascades === 4 && Object.values(r.levels).every(l => l.maxFar === 120) && r.shortFar === 80, JSON.stringify([r.levels, r.shortFar]));
      check('[guard] a caster 80 m in front of the camera casts on low (the far cascade): the picture changes where its shadow falls', r.far.changed > 0.3 && r.far.cascades === 2, JSON.stringify(r.far));
      check('[guard] box on the engine sun and cache on its several maps are refused by name; count: 1 keeps a cache there (one map, no csm), and several maps are refused while the cache lives',
        /engine's cascades/.test(r.refused.box) && /count: 1/.test(r.refused.box) && /count: 1/.test(r.refused.cache) && r.cache.csm === null && r.cache.redraw === '' && /cached shadow/.test(r.cacheTwice), JSON.stringify([r.refused, r.cache, r.cacheTwice]));
      check('[guard] removing the game\'s options gives the engine\'s set back; a sun that stops casting gives it up and takes it back when it casts again', r.back === 2 && r.off === null && r.on === 2, JSON.stringify([r.back, r.off, r.on]));
    },
  },
];
