// Group P4 (docs/plans/done/research/2026-11-10-health-check-b-picture.md 5, 6, 11; health-check-a HC4): level defaults follow 'gfx.shadows', the engine sun keeps maxFar
// on a low-level single map, and a photo never lowers a larger shadow map. One test item per fix so one throw stops no other; each fails with only its own fix reverted.
const PAGE = '/tests/threads/';

export const specs = [
  {
    name: '[guard] group P4 5a: the engine sun\'s shadow map follows the gfx.shadows level; a size the game wrote stays',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(() => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        const lv = (E, name, v) => v == null ? E.mod.get('gfx.' + name).release('test') : E.mod('gfx.' + name, { owner: 'test', layer: 'settings', set: v });   // the player's level on the settings layer, the way a preset writes it
        const E = mk(T.createEngine, 'p4-sun');
        lv(E, 'shadows', 'high'); const high = E.gfx.lights.sun.shadow.mapSize.x;
        lv(E, 'shadows', 'low'); const low = E.gfx.lights.sun.shadow.mapSize.x;
        lv(E, 'shadows', 'high'); const back = E.gfx.lights.sun.shadow.mapSize.x;
        E.gfx.lights.sun.shadow.mapSize.set(4096, 4096);   // the game's own size
        lv(E, 'shadows', 'low'); const kept = E.gfx.lights.sun.shadow.mapSize.x;
        E.dispose();
        return { high, low, back, kept };
      });
      check('2048 on high, 1024 on low, 2048 again; a written 4096 stays', r.high === 2048 && r.low === 1024 && r.back === 2048 && r.kept === 4096, JSON.stringify(r));
    },
  },
  {
    name: '[guard] group P4 5b: the weather\'s default particle count follows the gfx.weather level; a given count stays',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        // the buffer keeps its size at every level (a rebuild would compile new materials); the level sets the share of it that is drawn (weatherDraw.js _share)
        const sys = E => E.gfx.weather.systems.get('rain'), count = E => Math.round(sys(E).count * E.gfx.weather._share(sys(E)));
        const types = { clear: {}, rain: { rain: 1 } };
        const lv = (E, name, v) => v == null ? E.mod.get('gfx.' + name).release('test') : E.mod('gfx.' + name, { owner: 'test', layer: 'settings', set: v });   // the player's level on the settings layer, the way a preset writes it
        const E = mk(T.createEngine, 'p4-weather');
        E.use(T.weather({ types, start: 'rain' }));
        await E.start(); E.dev.halt();
        lv(E, 'weather', 'high'); const high = count(E); lv(E, 'weather', 'low'); const low = count(E); lv(E, 'weather', 'high'); const back = count(E);
        E.dispose();
        const G = mk(T.createEngine, 'p4-weather-given');
        G.use(T.weather({ types, start: 'rain', particles: 777 }));
        await G.start(); G.dev.halt();
        lv(G, 'weather', 'low'); const given = count(G);
        G.dispose();
        return { high, low, back, given };
      });
      check('6000 drawn on high, 1500 on low, 6000 again; weather({ particles: 777 }) stays 777', r.high === 6000 && r.low === 1500 && r.back === 6000 && r.given === 777, JSON.stringify(r));
    },
  },
  {
    name: '[guard] group P4 5c: the sky environment\'s default rebuild interval follows the gfx.environment level, built before or after the change; a given one stays',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        const lv = (E, name, v) => v == null ? E.mod.get('gfx.' + name).release('test') : E.mod('gfx.' + name, { owner: 'test', layer: 'settings', set: v });   // the player's level on the settings layer, the way a preset writes it
        const E = mk(T.createEngine, 'p4-env');
        E.use(T.sky({ time: '12:00' }));
        await E.start(); E.dev.halt();
        lv(E, 'environment', 'high');
        E.gfx.sky.addEnvironment({ interval: 2 });
        const given = E.gfx.sky._env.interval; lv(E, 'environment', 'low'); const givenLow = E.gfx.sky._env.interval;
        E.gfx.sky.addEnvironment(); const lowStart = E.gfx.sky._env.interval;   // asked while low, then the level goes up
        lv(E, 'environment', 'high'); const high = E.gfx.sky._env.interval;
        E.dispose();
        return { given, givenLow, lowStart, high };
      });
      check('a given 2 stays 2; default: 4 while low, 1 once the level goes high', r.given === 2 && r.givenLow === 2 && r.lowStart === 4 && r.high === 1, JSON.stringify(r));
    },
  },
  {
    name: '[guard] group P4 5d: terrain\'s low-level color map follows gfx.terrain (all chunks rebuilt); a resolution the game gave stays',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        const res = E => E.terrain.drawPart._config.get().colorResolution;
        const lv = (E, name, v) => v == null ? E.mod.get('gfx.' + name).release('test') : E.mod('gfx.' + name, { owner: 'test', layer: 'settings', set: v });   // the player's level on the settings layer, the way a preset writes it
        const E = mk(T.createEngine, 'p4-terrain');
        E.use(T.terrain({ height: () => 0, viewDistance: 100, shading: 'texture' }));
        await E.start(); E.dev.halt();   // the point gfx.terrain is the drawing half's: it exists from its install
        lv(E, 'terrain', 'high');
        const high = res(E); lv(E, 'terrain', 'low'); const low = res(E); lv(E, 'terrain', 'high'); const back = res(E);
        E.dispose();
        const G = mk(T.createEngine, 'p4-terrain-given');
        G.use(T.terrain({ height: () => 0, viewDistance: 100, shading: 'texture', colorResolution: 100 }));
        await G.start(); G.dev.halt();
        lv(G, 'terrain', 'low'); const given = res(G);
        G.dispose();
        return { high, low, back, given };
      });
      check('unset on high, 64 on low, unset again; a given 100 stays', r.high == null && r.low === 64 && r.back == null && r.given === 100, JSON.stringify(r));
    },
  },
  {
    name: '[guard] group P4 5e: a gfx.terrain level change while the height map loads leaves the heights intact and the workers at the new resolution',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        const E = mk(T.createEngine, 'p4-terrain-load');
        const c = document.createElement('canvas'); c.width = c.height = 4; c.getContext('2d').fillRect(0, 0, 4, 4);
        E.use(T.terrain({ viewDistance: 100, shading: 'texture', heightmap: { url: c.toDataURL(), size: [100, 100], scale: 10 } }));
        // the level changes while the image is loading: height maps are decoded by the engine's host (loadGray), so the change rides on its decodeImage
        const host = E.host, decode = host.decodeImage;
        host.decodeImage = function (...a) { E.mod('gfx.terrain', { owner: 'test', layer: 'settings', set: 'low' }); return decode.apply(this, a); };
        try { await E.start(); } finally { host.decodeImage = decode; }
        E.dev.halt();
        const g = E.terrain.generator.config, d = E.terrain.drawPart._config.get();
        const out = { workerRes: g.colorResolution, workerData: !!g.heightmap?.data, cfgRes: d.colorResolution, cfgData: !!d.heightmap?.data };
        E.dispose();
        return out;
      });
      check('64 and the height data in both the workers copy and the live config', r.workerRes === 64 && r.workerData && r.cfgRes === 64 && r.cfgData, JSON.stringify(r));
    },
  },
  {
    name: '[guard] group P4 6b: a box on the engine sun is refused by name with the cascades way to put, before or after the cascades; the sun\'s shadow box is not touched',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(() => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        const E = mk(T.createEngine, 'p4-sunbox2');
        const sun = E.gfx.lights.sun, sc = sun.shadow.camera, right0 = sc.right;
        const err = f => { try { f(); return ''; } catch (x) { return x.message; } };
        const first = err(() => E.gfx.shadows.add({ kind: 'box', light: sun, extent: 40 }));
        const h = E.gfx.shadows.add({ kind: 'cascades', light: sun, count: 1, maxFar: 90 });
        const second = err(() => E.gfx.shadows.add({ kind: 'box', light: sun, extent: 50 }));
        h.remove();
        const sunBox = sc.right;
        E.dispose();
        return { first, second, right0, sunBox };
      });
      const named = m => /engine's cascades/.test(m) && /kind: 'cascades', light: engine\.gfx\.lights\.sun/.test(m) && /count: 1/.test(m);
      check('both refusals name the cascades way (maxFar, count: 1); the sun\'s own shadow box is as it was', named(r.first) && named(r.second) && r.sunBox === r.right0, JSON.stringify(r));
    },
  },
  {
    name: '[guard] group P4 6: a single-map cascade request sizes the engine sun\'s box to maxFar, and remove puts the box back',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(() => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        const E = mk(T.createEngine, 'p4-sunbox');
        const sc = E.gfx.lights.sun.shadow.camera, base = sc.right;
        // one map (count 1) reaches all of maxFar: the engine sun's box goes from three's default to it. The gfx.shadows level lowers the count to 2 at the lowest, never to one map
        const h = E.gfx.shadows.add({ kind: 'cascades', light: E.gfx.lights.sun, count: 1, maxFar: 90 });
        const during = sc.right;
        h.set({ maxFar: 60 }); const set = sc.right;
        h.remove(); const after = sc.right;
        E.dispose();
        return { base, during, set, after };
      });
      check('the sun box as it was, 90 then 60 with the single map, as it was again after remove', r.during === 90 && r.set === 60 && r.after === r.base, JSON.stringify(r));
    },
  },
  {
    name: '[guard] group P4 11: a photo raises a small shadow map to the photo size and never lowers a larger one; both come back',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(() => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        const E = mk(T.createEngine, 'p4-photo');
        E.gfx.quality.rebase({ preset: 'high' });
        E.use(T.photo({ shadowMapSize: 4096 }));
        const sun = E.gfx.lights.sun, seen = [];
        E.gfx.shadows.setMapSize(sun, 2048);   // set here, so this item does not depend on the level following (5a)
        const shoot = () => { seen.length = 0; E.photo._shoot(E.photo._opts({}), () => seen.push(sun.shadow.mapSize.x)); return seen[0]; };
        const small = shoot(), smallAfter = sun.shadow.mapSize.x;
        E.gfx.shadows.setMapSize(sun, 8192);
        const large = shoot(), largeAfter = sun.shadow.mapSize.x;
        E.dispose();
        return { small, smallAfter, large, largeAfter };
      });
      check('2048 -> 4096 during the shot, back to 2048; 8192 stays 8192 during and after', r.small === 4096 && r.smallAfter === 2048 && r.large === 8192 && r.largeAfter === 8192, JSON.stringify(r));
    },
  },
];
