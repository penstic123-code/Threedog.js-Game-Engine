// engine.gfx.shadows.add({ kind: 'cascades', light }): one entry for a game's own DirectionalLight and for the engine sun, with or without a sky.
// Guards: one copy of the engineering (only render/cascades.tsl.js builds on the addon, both routes make the same class), the light stays the game's (nothing about
// the picture is written on it, its own position / target come back), it follows the camera and the light, it reads the gfx.shadows level, every misuse fails at the call.
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENGINE = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const sources = dir => readdirSync(dir, { withFileTypes: true }).flatMap(f => (f.isDirectory() ? sources(join(dir, f.name)) : f.name.endsWith('.js') ? [join(dir, f.name)] : []));

export const specs = [
  {
    name: '[guard] cascades own light: one entry, misuse fails by name, the level caps the count and count 1 is one map that follows the camera, box ahead continuous, sky sun / noSun',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      // native's Quality too (packages/native/src): it builds the engine's CascadeNode, a second wrapper of three's cascades must not grow back there
      const importers = ['core', 'render', 'modules', 'ui', '../native/src'].flatMap(d => sources(join(ENGINE, d)))
        .filter(f => /from 'three\/addons\/csm\/CSM(ShadowNode)?\.js'/.test(readFileSync(f, 'utf8'))).map(f => relative(ENGINE, f).replaceAll('\\', '/')).sort();
      check('[guard] one copy: only render/cascades.tsl.js builds on three\'s cascades (engine and native)', importers.join() === 'render/cascades.tsl.js', importers.join());
      const core = readFileSync(join(ENGINE, 'render/shadows.js'), 'utf8');
      check('[guard] the core entry imports no module', !/from '[^']*modules\//.test(core));

      const r = await ev(async () => {
        const { THREE, createEngine, sky } = threedogTest;
        const out = {}, N = 48, near = (a, b, d = 1e-6) => Math.abs(a - b) < d;
        const err = f => { try { f(); return ''; } catch (x) { return x.message; } };
        const make = (o = {}) => createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'cascades-own-light', pixelRatio: 1, ...o });
        const e = make({ lights: false });
        await e.start(); e.dev.halt?.();
        e.gfx.quality.rebase({ preset: 'high' });   // the headless software GPU reads as low: cascades would be capped at 2
        const ground = new THREE.Mesh(new THREE.PlaneGeometry(600, 600).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0xbbbbbb, roughness: 1 }));
        ground.receiveShadow = true;
        const box = new THREE.Mesh(new THREE.BoxGeometry(6, 10, 6), new THREE.MeshStandardMaterial({ color: 0x808080 }));
        box.position.set(0, 5, 0); box.castShadow = true;
        const light = new THREE.DirectionalLight(0xffeecc, 2.5);
        light.name = 'gameSun'; light.position.set(-60, 50, 10); light.castShadow = true; light.shadow.mapSize.setScalar(512);
        const player = new THREE.Object3D(); player.position.set(3, 0, -2);
        light.target = player;
        e.scene.add(ground, box, light, player);
        e.camera.position.set(0, 30, 45); e.camera.lookAt(0, 0, 0);
        const rt = new THREE.WebGLRenderTarget(N, N), R = e.renderer;
        const shot = async () => {
          e.dev.step(1 / 30, { describe: false });
          R.setRenderTarget(rt); R.render(e.scene, e.camera);
          const bytes = await R.readRenderTargetPixelsAsync(rt, 0, 0, N, N);
          R.setRenderTarget(null);
          return Array.from(bytes);
        };
        const changed = (a, b) => { let n = 0; for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) > 8) n++; return n / (a.length / 4) * 100; };
        const box0 = { ...light.shadow.camera };

        const h = e.gfx.shadows.add({ kind: 'cascades', light, count: 3, maxFar: 80 });
        await shot();
        out.errors = {
          twice: err(() => e.gfx.shadows.add({ kind: 'cascades', light })), notLight: err(() => e.gfx.shadows.add({ kind: 'cascades', light: new THREE.PointLight() })),
          off: err(() => e.gfx.shadows.add({ kind: 'cascades', light: new THREE.DirectionalLight() })), split: err(() => h.set({ split: 'nope' })), key: err(() => h.set({ cout: 2 })), count: err(() => h.set({ count: 9 })),
        };
        h.set({ count: 2 });
        await shot();
        out.set = { node: !!h.csm?.isCascadeNode, count: h.csm?.cascades };
        h.remove(); h.remove();
        out.off = { pos: light.position.toArray(), target: light.target === player, player: player.position.toArray(), csm: e.gfx.shadows.csm, handle: h.csm,
          box: ['left', 'right', 'top', 'bottom', 'near', 'far'].every(k => near(light.shadow.camera[k], box0[k])) };

        light.castShadow = false;
        out.noShadow = err(() => e.gfx.shadows.add({ kind: 'cascades', light }));
        light.castShadow = true;
        box.position.set(200, 5, 200); e.camera.position.set(200, 30, 225); e.camera.lookAt(200, 0, 200);
        const cast = async () => { box.castShadow = false; const a = await shot(); box.castShadow = true; return changed(a, await shot()); };
        const low = e.gfx.shadows.add({ kind: 'cascades', light, count: 1, maxFar: 90 }), sc = light.shadow.camera;   // count 1: one map that follows the camera
        out.low = { csm: low.csm, cast: await cast(), right: sc.right, far: sc.far, depth: light.position.distanceTo(light.target.position), refused: err(() => e.gfx.shadows.add({ kind: 'box', light })) };
        low.set({ maxFar: 60 });
        await shot();
        out.lowSet = sc.right;
        low.set({ count: 2 }); await shot();
        out.twoMaps = low.csm?.cascades;
        // the gfx.shadows level caps the count (low 2, medium 3), never to one map: a game asking for 4 gets 2 on low, 3 on medium, 4 on high
        const lvl = v => v == null ? e.mod.get('gfx.shadows').release('test') : e.mod('gfx.shadows', { owner: 'test', layer: 'settings', set: v });
        low.set({ count: 4 }); lvl('low'); await shot(); out.capLow = low.csm?.cascades;
        lvl('medium'); await shot(); out.capMedium = low.csm?.cascades;
        lvl('high'); await shot(); out.capHigh = low.csm?.cascades; lvl(null);
        const shift = () => Math.hypot(light.target.position.x - e.camera.position.x, light.target.position.z - e.camera.position.z);
        low.set({ count: 1, maxFar: 60 }); await shot(); out.count1 = { right: sc.right, shift: shift() };
        out.tiny = err(() => low.set({ count: 1, maxFar: 1 })); out.tinyRight = sc.right;
        low.set({ count: 3, maxFar: 60 });
        low.remove();
        out.lowOff = { pos: light.position.toArray(), target: light.target === player, box: ['left', 'right', 'top', 'bottom', 'near', 'far'].every(k => near(sc[k], box0[k])) };
        const free = e.gfx.shadows.add({ kind: 'box', light });
        sc.right = 33;
        free.remove();
        out.boxKept = sc.right;
        sc.right = box0.right;
        const fwd = e.gfx.shadows.add({ kind: 'box', light, follow: 'camera', ahead: 10, snap: 0 });
        const aheadAt = async (x, y) => { e.camera.position.set(0, 40, 0); e.camera.lookAt(x, y, 0); await shot(); return Math.hypot(light.target.position.x, light.target.position.z); };
        out.ahead = [await aheadAt(0, 0), await aheadAt(0.2, 0), await aheadAt(10, 40)];
        fwd.remove();
        rt.dispose();

        const s = make();
        s.use(sky({ time: '10:00' }));
        await s.start(); s.dev.halt();
        s.gfx.quality.rebase({ preset: 'high' });
        s.dev.step(1 / 30, { describe: false });
        out.sky = { node: !!s.gfx.shadows.csm?.isCascadeNode, policy: s.gfx.shadows.csm?.cascades, far: s.gfx.shadows.csm?.maxFar };   // the engine's own set, nobody asked for it
        const sunH = s.gfx.shadows.add({ kind: 'cascades', light: s.gfx.lights.sun, count: 3, maxFar: 90 });   // the game's options over it
        const own = new THREE.DirectionalLight(); own.castShadow = true; s.scene.add(own);
        s.dev.step(1 / 30, { describe: false });
        out.sky.over = { count: s.gfx.shadows.csm?.cascades, far: s.gfx.shadows.csm?.maxFar, again: err(() => s.gfx.shadows.add({ kind: 'cascades', light: s.gfx.lights.sun })), taken: err(() => s.gfx.shadows.add({ kind: 'cascades', light: own })), box: err(() => s.gfx.shadows.add({ kind: 'box', light: s.gfx.lights.sun })) };
        sunH.remove(); s.dev.step(1 / 30, { describe: false });
        out.sky.back = { count: s.gfx.shadows.csm?.cascades, far: s.gfx.shadows.csm?.maxFar, target: s.gfx.lights.sun.target.position.toArray().join() };
        s.gfx.lights.sun.castShadow = false; s.dev.step(1 / 30, { describe: false });
        out.sky.off = s.gfx.shadows.csm;
        const beside = s.gfx.shadows.add({ kind: 'cascades', light: own });
        out.sky.kept = { handle: !!beside.csm };
        s.gfx.lights.sun.castShadow = true;
        out.sky.sunBack = err(() => s.gfx.shadows.add({ kind: 'cascades', light: s.gfx.lights.sun }));
        beside.remove(); s.dev.step(1 / 30, { describe: false });
        out.sky.again = s.gfx.shadows.csm?.cascades;
        s.dispose();

        const n = make({ lights: false });
        n.use(sky({ time: '10:00' }));
        await n.start(); n.dev.halt();
        n.gfx.quality.rebase({ preset: 'high' });
        out.noSun = err(() => n.gfx.shadows.add({ kind: 'cascades', light: n.gfx.lights.sun, count: 3 }));
        const nl = new THREE.DirectionalLight(); nl.castShadow = true; n.scene.add(nl);
        const nh = n.gfx.shadows.add({ kind: 'cascades', light: nl, count: 2 });
        n.dev.step(1 / 30, { describe: false });
        out.noSunWorks = nh.csm?.cascades;
        n.dispose();
        e.dispose();
        out.disposed = !e.phase !== 'disposed';
        return out;
      });

      const e = r.errors;
      check('[guard] misuse fails at the call: second handle, not a DirectionalLight, not in the scene, bad split, unknown key, count out of range',
        /already has a cascades handle/.test(e.twice) && /needs a three\.js DirectionalLight/.test(e.notLight) && /engine\.scene\.add\(light\)/.test(e.off) && /split must be/.test(e.split) && /cout/.test(e.key) && /count/.test(e.count), JSON.stringify(e));
      check('[guard] castShadow off fails at the call: the engine does not write it', /castShadow = true/.test(r.noShadow), r.noShadow);
      check('handle.set rebuilds the cascade node with the new count', r.set.node && r.set.count === 2, JSON.stringify(r.set));
      check('[guard] remove gives everything back: position, target, shadow box; a second remove is harmless',
        r.off.pos.join() === '-60,50,10' && r.off.target && r.off.player.join() === '3,0,-2' && r.off.csm === null && r.off.handle === null && r.off.box, JSON.stringify(r.off));
      check('[guard] count 1: one map that follows the camera and covers all of maxFar each way (the light a casters margin behind the box), so a shadow 280 m from the origin is drawn; count 2 is cascades again',
        r.low.csm === null && r.low.cast > 0.5 && r.low.right === 90 && r.low.depth > 90 + 50 && Math.abs(r.low.far - (r.low.depth + 90)) < 1e-6 && r.lowSet === 60 && r.twoMaps === 2, JSON.stringify([r.low, r.lowSet, r.twoMaps]));
      check('[guard] that map is a placement like the cascades: engine.gfx.shadows.add({ kind: \'box\' }) on the light is refused by name, remove() gives position, target and shadow box back',
        /has cascades/.test(r.low.refused) && r.lowOff.target && r.lowOff.box && r.lowOff.pos.join() === '-60,50,10', JSON.stringify([r.low.refused, r.lowOff]));
      check('a box with no extent leaves a later write to the shadow camera alone at remove()', r.boxKept === 33, String(r.boxKept));
      check('[guard] the gfx.shadows level caps the cascade count (low 2, medium 3, high the asked 4, never one map); count 1 covers all 60 m on the camera; maxFar 1 at count 1 does not throw',
        r.capLow === 2 && r.capMedium === 3 && r.capHigh === 4 && r.count1.right === 60 && r.count1.shift < 1 && r.tiny === '' && r.tinyRight === 1, JSON.stringify([r.capLow, r.capMedium, r.capHigh, r.count1, r.tiny, r.tinyRight]));
      check('[guard] box ahead is continuous: 0 looking straight down, under 0.1 m a hair off it, about 10 m level', r.ahead[0] < 0.01 && r.ahead[1] < 0.1 && Math.abs(r.ahead[2] - 10) < 0.01, JSON.stringify(r.ahead));
      check('[guard] the engine sun carries cascades nobody asked for (the level\'s 4 on high, reach min(120, far)); the game\'s add on it puts options over that set, remove() gives it back, the sun target never moves',
        r.sky.node && r.sky.policy === 4 && r.sky.far === 120 && r.sky.over.count === 3 && r.sky.over.far === 90 && r.sky.back.count === 4 && r.sky.back.far === 120 && r.sky.back.target === '0,0,0', JSON.stringify(r.sky));
      check('[guard] one set per engine, named at the second call: the second add on the sun is again, another light is twice; a box on the sun is refused naming cascades',
        /already has a cascades handle/.test(r.sky.over.again) && /cascades handle/.test(r.sky.over.taken) && /engine\.gfx\.lights\.sun/.test(r.sky.over.taken) && /add\(\{ kind: 'cascades', light: engine\.gfx\.lights\.sun/.test(r.sky.over.box), JSON.stringify(r.sky.over));
      check('[guard] the sun that stops casting gives its set up, another light takes it; when it casts again the engine takes the set back once that light has left', r.sky.off === null && r.sky.kept.handle && /twice|already/.test(r.sky.sunBack) && r.sky.again === 4, JSON.stringify([r.sky.off, r.sky.kept, r.sky.sunBack, r.sky.again]));
      check('[guard] lights: false under a sky: the sun is refused by name (not in the scene), and a game light works beside the sky', /engine\.scene\.add/.test(r.noSun) && r.noSunWorks === 2, r.noSun);
      check('engine.dispose with a live handle does not throw', r.disposed);
    },
  },
  {
    name: '[guard] cascades own light on WebGPU: the node sits on the game light, the light is not moved, off restores, no threedog/tsl fails by name',
    url: '/tests/cascades-webgpu/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const r = await ev(() => window.ownLightWebGPU());
      check('[guard] the shadow node sits on the game\'s light, one light in the scene', r.node && r.onLight && r.dirLights === r.dirBefore, JSON.stringify(r));
      check('[guard] the light keeps its position and target (three\'s node moves stand-ins)', r.still, JSON.stringify(r));
      check('the cascades cast (more than 0.5% of the picture changes)', r.changed > 0.5, r.changed);
      check('[guard] a target under a parent: the cascades take its world direction, the same as the light', r.parented.same && r.parented.cascades.every((v, i) => Math.abs(v - r.parented.light[i]) < 1e-4), JSON.stringify(r.parented));
      check('remove takes the node off and restores the shadow box', r.off.node && r.off.far === r.far0, JSON.stringify(r.off));
    },
  },
];
