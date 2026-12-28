// The sky as the light environment (modules/sky/light.js, atmosphere.js; design docs/plans/native/2026-12-08-light-environment-design.md step S2):
// The physical mode uses the atmosphere, an override changes only what it names, and the sky-view table is sliced during continuous motion.
// The numbers are checked against atmosphere.js itself (the one implementation), read here in Node, so a second formula can never hide in the module.
import { createAtmosphere } from '../../modules/sky/atmosphere.js';

const PAGE = '/tests/threads/';
const close = (a, b, rel = 1e-4) => Math.abs(a - b) <= rel * Math.max(Math.abs(a), Math.abs(b), 1e-9);
const closeAll = (a, b, rel) => a.length === b.length && a.every((v, i) => close(v, b[i], rel));

export const specs = [
  {
    name: '[guard] light environment: the physical sky reads the atmosphere (sun illuminance and sky irradiance in describe().sky match atmosphere.js at 3 sun elevations), the sun light carries them',
    url: PAGE,
    async run({ check, ev }) {
      const atm = createAtmosphere();
      const rows = [];
      for (const time of ['12:00', '15:30', '17:20']) {
        rows.push(await ev(async t => {
          const { mk } = threedogThreads, T = threedogThreads.all, E = mk(T.createEngine, 'light-env-default');
          E.use(T.sky({ mode: 'physical', time: t })); await E.start();
          for (let i = 0; i < 3; i++) E.dev.step(1 / 30);
          const d = E.describe().sky, s = E.gfx.sky.sun, light = E.gfx.lights.sun;
          const out = { time: t, elevation: s.elevation, d, lightIntensity: light.intensity, lightColor: light.color.toArray(), ambient: { defaultMap: !!E._defaultEnv, hemis: E.scene.children.filter(o => o.isHemisphereLight).length } };
          E.dispose();
          return out;
        }, time));
      }
      for (const r of rows) {
        const sun = atm.sunAt(r.elevation), sky = atm.skyIrradiance(atm.buildSkyView(r.elevation));
        check(`${r.time}: sun illuminance in describe() is atmosphere.sunAt (${sun.illuminance.toFixed(2)} scene units), source model`, close(r.d.sun.illuminance.value, sun.illuminance) && r.d.sun.illuminance.source === 'model', JSON.stringify(r.d.sun));
        check(`${r.time}: sun colour in describe() is sunAt's, source model`, closeAll(r.d.sun.color.value, sun.color) && r.d.sun.color.source === 'model', JSON.stringify(r.d.sun.color));
        check(`${r.time}: sky irradiance in describe() is atmosphere.skyIrradiance of the table at that sun (${sky.map(v => v.toFixed(2)).join(', ')})`, closeAll(r.d.skyIrradiance.value, sky) && r.d.skyIrradiance.source === 'physical', JSON.stringify(r.d.skyIrradiance));
        check(`${r.time}: the engine sun light is colour x illuminance (intensity ${sun.illuminance.toFixed(2)}), no second ambient (no default ambient map, no hemisphere light)`, close(r.lightIntensity, sun.illuminance) && !r.ambient.defaultMap && r.ambient.hemis === 0, JSON.stringify([r.lightIntensity, r.ambient]));
      }
      const el = rows.map(r => r.elevation);
      check('the three times are three different sun elevations above the horizon, falling', el[0] > el[1] && el[1] > el[2] && el[2] > 0, JSON.stringify(el));
      check('describe().sky says the model and no override', rows.every(r => /Hillaire/.test(r.d.model) && r.d.overrides.length === 0 && r.d.radiance.source === 'model'), JSON.stringify(rows[0].d.overrides));
    },
  },
  {
    name: '[guard] light environment: an override changes only the values it names (and their source), remove() gives the model back',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all, E = mk(T.createEngine, 'light-env-override');
        E.use(T.sky({ time: '14:00' })); await E.start();
        const step = () => { for (let i = 0; i < 3; i++) E.dev.step(1 / 30); };
        step();
        const snap = () => { const d = E.describe().sky; return { d, intensity: E.gfx.lights.sun.intensity, color: E.gfx.lights.sun.color.toArray() }; };
        const base = snap();
        const h = E.gfx.sky.override({ name: 'toon', sun: { illuminance: 5 } }); step();
        const illum = snap();
        const g = E.gfx.sky.override({ name: 'dusk', sky: { gain: 0.5 } }); step();
        const gain = snap();
        g.remove(); step(); const afterGain = snap();
        h.remove(); step(); const after = snap();
        const bad = (() => { try { E.gfx.sky.override({ sun: { bright: 1 } }); return ''; } catch (e) { return e.message; } })();
        E.dispose();
        return { base, illum, gain, afterGain, after, bad };
      });
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      check('before: illuminance and colour come from the model', r.base.d.sun.illuminance.source === 'model' && r.base.d.sun.color.source === 'model');
      check('override sun.illuminance: that value and its source change, and the light carries it', r.illum.d.sun.illuminance.value === 5 && r.illum.d.sun.illuminance.source === 'override:toon' && r.illum.intensity === 5, JSON.stringify(r.illum.d.sun.illuminance));
      check('override sun.illuminance: colour, direction, sky irradiance and light colour are still the model\'s', same(r.illum.d.sun.color, r.base.d.sun.color) && same(r.illum.d.sun.dir, r.base.d.sun.dir)
        && same(r.illum.d.skyIrradiance, r.base.d.skyIrradiance) && same(r.illum.color, r.base.color), JSON.stringify([r.illum.d.sun.color, r.base.d.sun.color]));
      check('a second override (sky.gain 0.5) halves the sky irradiance, names itself, leaves the sun values of the first', r.gain.d.skyIrradiance.value.every((v, i) => Math.abs(v - r.base.d.skyIrradiance.value[i] * 0.5) < 1e-4 * v + 1e-6)
        && /dusk/.test(r.gain.d.skyIrradiance.source) && r.gain.d.sun.illuminance.value === 5 && r.gain.d.overrides.join() === 'toon,dusk', JSON.stringify(r.gain.d.skyIrradiance));
      check('removing the newer one restores the sky and keeps the older', same(r.afterGain.d.skyIrradiance, r.base.d.skyIrradiance) && r.afterGain.d.sun.illuminance.value === 5);
      check('remove() of the last one: every value, source and the light are the model\'s again', same(r.after.d.sun, r.base.d.sun) && same(r.after.d.skyIrradiance, r.base.d.skyIrradiance) && r.after.intensity === r.base.intensity && r.after.d.overrides.length === 0, JSON.stringify(r.after.d.sun));
      check('a misspelled override key throws with the names', /illuminance/.test(r.bad), r.bad);
    },
  },
  {
    name: '[guard] light environment: a stylized override (radiance + sun functions) drives noon, dusk and night with no value of the physical model, and says so in describe().sky',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all, E = mk(T.createEngine, 'light-env-toon');
        E.use(T.sky({ time: 0.5 })); await E.start();
        const step = () => { for (let i = 0; i < 3; i++) E.dev.step(1 / 30); };
        const tier = [[1, 0.95, 0.8], [1, 0.5, 0.2], [0.3, 0.4, 0.8]], lux = [3, 1.5, 0.2];
        const pick = el => (el > 0.1 ? 0 : el > -0.05 ? 1 : 2);
        const read = time => { E.gfx.sky.fixedTime = time; step(); const d = E.describe().sky, l = E.gfx.lights.sun; return { d, intensity: l.intensity, color: l.color.toArray(), elevation: E.gfx.sky.sun.elevation }; };
        const model = [0.5, 0.75, 0.0].map(read);
        const h = E.gfx.sky.override({ name: 'toon',
          sun: { color: ({ elevation }) => tier[pick(elevation)], illuminance: ({ elevation }) => lux[pick(elevation)] },
          radiance: ({ tsl: t, uniforms: U }) => t.mix(t.vec3(0.02, 0.03, 0.08), t.vec3(0.4, 0.7, 1.0), t.smoothstep(-0.1, 0.3, U.uSunDir.y)) });
        const toon = [0.5, 0.75, 0.0].map(read);
        const bad = (() => { try { E.gfx.sky.override({ sun: { illuminance: () => -1 } }); step(); return ''; } catch (e) { return e.message; } })();
        h.remove();
        const after = [0.5, 0.75, 0.0].map(read);
        E.dispose();
        return { model, toon, after, bad, picks: toon.map(x => pick(x.elevation)) };
      });
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      check('the three times of day land in the three tiers (noon, dusk, night)', same(r.picks, [0, 1, 2]), JSON.stringify(r.picks));
      check("sun illuminance and colour are the override's at each tier, from the function (not the model's), and name the override as the source",
        r.toon.every((x, i) => x.d.sun.illuminance.value === [3, 1.5, 0.2][i] && x.d.sun.illuminance.source === 'override:toon' && x.d.sun.color.source === 'override:toon'
          && x.d.sun.color.value.every((v, c) => Math.abs(v - [[1, 0.95, 0.8], [1, 0.5, 0.2], [0.3, 0.4, 0.8]][i][c]) < 1e-5)), JSON.stringify(r.toon.map(x => x.d.sun)));
      check('the sun light carries colour x illuminance of that tier', r.toon.every((x, i) => x.intensity === [3, 1.5, 0.2][i] && Math.abs(x.color[0] - [1, 1, 0.3][i]) < 1e-4), JSON.stringify(r.toon.map(x => [x.intensity, x.color])));
      check('the sky radiance reads as an override, and its irradiance is no model number (a shader function cannot be integrated: value null, source names the override)',
        r.toon.every(x => x.d.radiance.source === 'override:toon' && x.d.skyIrradiance.value === null && /override:toon/.test(x.d.skyIrradiance.source)), JSON.stringify(r.toon.map(x => x.d.skyIrradiance)));
      check("the model's illuminance differs from the override's at every tier (the test would not see a leak otherwise)", r.model.every((x, i) => x.d.sun.illuminance.value !== [3, 1.5, 0.2][i]), JSON.stringify(r.model.map(x => x.d.sun.illuminance)));
      check('a function that returns a bad value throws naming the part', /illuminance/.test(r.bad), r.bad);
      check("remove(): the model's readings are back at all three tiers", same(r.after.map(x => x.d.sun), r.model.map(x => x.d.sun)) && r.after.every(x => x.d.overrides.length === 0));
    },
  },
  {
    name: '[guard] light environment: override({ keyframes }) drives the sun colour, the sky colours and the sky irradiance at noon, dusk and night, sourced to the override',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all, E = mk(T.createEngine, 'light-env-keyframes');
        E.use(T.sky({ time: 0.5 })); await E.start();
        const step = () => { for (let i = 0; i < 3; i++) E.dev.step(1 / 30); };
        const rows = [[0, 0x101828, 0x202838, 0x8090b0, 0.3], [0.5, 0x4080c0, 0xc0d8e8, 0xffffff, 1.2], [1, 0x101828, 0x202838, 0x8090b0, 0.3]];
        const read = time => { E.gfx.sky.fixedTime = time; step(); const d = E.describe().sky, U = E.gfx.uniforms; return { d, top: U.uSkyTop.value.toArray(), horizon: U.uSkyHorizon.value.toArray() }; };
        const h = E.gfx.sky.override({ name: 'rows', keyframes: rows });
        const out = [0.5, 0.75, 0.0].map(read);
        const asLinear = hex => { const c = new T.THREE.Color(hex); return c.toArray(); };
        const exp = { top: asLinear(0x4080c0), hor: asLinear(0xc0d8e8) };
        h.remove();
        return { out, exp };
      });
      const near = (a, b, tol = 1e-4) => a.every((v, i) => Math.abs(v - b[i]) <= tol * Math.max(1, Math.abs(b[i])));
      check('noon: the dome signals are the noon row, the sun colour and the radiance are sourced to the override', near(r.out[0].top, r.exp.top) && near(r.out[0].horizon, r.exp.hor)
        && r.out[0].d.sun.color.source === 'override:rows' && r.out[0].d.radiance.source === 'override:rows', JSON.stringify(r.out[0].top));
      check('sky irradiance at noon is pi x (horizon / 3 + 2 zenith / 3) x the ambient column, from the rows (not the atmosphere)',
        near(r.out[0].d.skyIrradiance.value, r.exp.top.map((z, c) => Math.PI * (r.exp.hor[c] / 3 + 2 * z / 3) * 1.2), 1e-3) && r.out[0].d.skyIrradiance.source === 'override:rows', JSON.stringify(r.out[0].d.skyIrradiance));
      check('dusk is between the rows and night is the first row: three different sky irradiances, brightest at noon', r.out[1].d.skyIrradiance.value[2] < r.out[0].d.skyIrradiance.value[2] && r.out[2].d.skyIrradiance.value[2] < r.out[1].d.skyIrradiance.value[2],
        JSON.stringify(r.out.map(x => x.d.skyIrradiance.value)));
    },
  },
  {
    name: '[guard] light environment: updating across sun elevations builds the sky-view table in slices, never the full table in one frame',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all, E = mk(T.createEngine, 'light-env-slices');
        // dayLength 40: 40 s = one whole day at 1/30 s frames, the sun crosses every elevation
        E.use(T.calendar({ time: '06:00', dayLength: 40 }), T.sky({ mode: 'physical' })); await E.start();
        const L = E.gfx.sky.light, v0 = L.version, frames = 40 * 30;
        // dev.step drains engine.jobs whole (deterministic); the real loop spends a budgetShare of the frame (engine.jobs.frameMs) a frame, which is what this guard is about
        const run = E.jobs.run.bind(E.jobs); E.jobs.run = () => run({});
        let worstRows = 0, worstPub = 0, lastV = L.version, worstFrameMs = 0, worstAt = -1, building = 0, whole = 0;
        const settle = L.settle.bind(L); let counting = false; L.settle = (...a) => { if (counting) whole++; return settle(...a); };   // a whole build inside a frame (frame 0 moves the clock from the engine's default to 06:00: a real jump)
        for (let i = 0; i < frames; i++) {
          const t0 = performance.now(); E.dev.step(1 / 30); const ms = performance.now() - t0;
          if (i > 0 && ms > worstFrameMs) { worstFrameMs = ms; worstAt = i; worstRows = L.stats.frameRows; worstPub = L.version - lastV; }
          lastV = L.version;   // frame 0 is the one-time start of the engine (not the table)
          counting = true;
          if (L._pending) building++;
        }
        const out = { builds: L.version - v0, maxRows: L.stats.maxRowsInFrame, worstFrameMs, worstAt, worstRows, worstPub, building, whole, rows: L.view.height, stepDeg: E.describe().sky.table.stepDeg };
        E.dispose();
        return out;
      });
      // back-to-back stepped frames measure a frame interval of a few ms, so the budget is at its floor of one step a frame: one table is 108 rows x 3 steps
      // (modules/sky/light.js ROW_PARTS) = 324 frames, and the 1200 frames of this day hold 3 of them back to back (it was 11 with one step per row)
      check('a whole day rebuilds the table again and again (the sun moved past the threshold each time): at least 3 tables of 324 steps in 1200 frames', r.builds >= 3, JSON.stringify(r));
      check(`no frame built more than half of the ${r.rows} rows, so never the whole table (the 3 ms budget of engine.jobs, not a row count)`, r.maxRows > 0 && r.maxRows <= r.rows / 2, JSON.stringify(r));
      check('a plain day (0.3 degrees a frame) never builds the table whole: a table takes 35-55 frames, the sun drifts further than a jump meanwhile', r.whole === 0, JSON.stringify(r));
      check('the table is rebuilt over several frames each time (builds took frames, not one)', r.building > r.builds, JSON.stringify(r));
      console.log(`  light slices: ${r.builds} builds in ${r.building} building frames, most rows in a frame ${r.maxRows}, slowest whole frame ${r.worstFrameMs.toFixed(1)} ms at frame ${r.worstAt} (${r.worstRows} rows, ${r.worstPub} published; step, with render off)`);
    },
  },
  {
    name: '[guard] light environment: the sky-view table rows and the environment map turn share the engine.jobs budget, one step per run at a zero budget; the capture follows in the next drawn frame',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all, E = mk(T.createEngine, 'light-env-budget');
        E.use(T.calendar({ time: '09:00', dayLength: 4000 }), T.sky({ mode: 'physical' })); await E.start();
        const S = E.gfx.sky, L = S.light;
        E.dev.step(1 / 30); E.dev.step(1 / 30);
        // both due in one frame: a table started (sun moved past the step) and the map asked for again
        L.view.sunElevation -= 0.01;
        L._build(L.sun.elevation);
        S._env.deferred = true; S._env.key = null;
        S._envCheck();   // the map is queued by the check before a draw
        E.jobs.budgetShare = 0;   // each run advances exactly one step: a part of a row (one buildSkyView call), or the map
        let rows = 0; const build = L.atm.buildSkyView; L.atm.buildSkyView = (...a) => { rows++; return build.apply(L.atm, a); };
        // the map's job grants the turn (the job is the step); the capture itself runs in the next drawn frame, which S._envCheck() is
        const log = []; let granted = 0;
        for (let i = 0; i < 6; i++) { const r0 = rows, g0 = S._env.granted; E.jobs.run(); const g = S._env.granted && !g0 ? 1 : 0; granted += g; log.push([rows - r0, g]); }
        S._envFramed = true; const b0 = S._env.builds; S._envCheck();
        const capturedNext = S._env.builds - b0;
        const sameRun = log.some(([r, m]) => r + m > 1);
        const mapBuilt = granted, rowsBuilt = log.reduce((n, x) => n + x[0], 0);
        E.dispose();
        return { sameRun, mapBuilt, capturedNext, rowsBuilt, log: JSON.stringify(log) };
      });
      check('at a zero budget a run is one step: the rows and the map never share a run', r.sameRun === false && r.rowsBuilt === 5, JSON.stringify(r));
      check('the map is rebuilt through the same queue: one turn granted, captured by the next drawn frame', r.mapBuilt === 1 && r.capturedNext === 1, JSON.stringify(r));
    },
  },
  {
    name: '[guard] light environment: a time skip builds the sky-view table whole once, not as a continuous drift',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all, E = mk(T.createEngine, 'light-env-skip');
        E.use(T.calendar({ time: '06:00', dayLength: 4000 }), T.sky({ mode: 'physical' })); await E.start();
        const L = E.gfx.sky.light;
        E.dev.step(1 / 30); E.dev.step(1 / 30);
        let whole = 0; const settle = L.settle.bind(L); L.settle = (...a) => { whole++; return settle(...a); };
        const v0 = L.version;
        // a sun that moved less than a jump would otherwise be only a slice: the skip event alone must force the whole build
        L.view.sunElevation -= 0.02; E.events.emit('time:skip', { seconds: 1 });
        E.dev.step(1 / 30);
        const out = { whole, built: L.version - v0, pending: !!L._pending };
        E.dispose();
        return out;
      });
      check('after time:skip the next frame settles the table whole and nothing is left pending', r.whole === 1 && r.built === 1 && r.pending === false, JSON.stringify(r));
    },
  },
];
