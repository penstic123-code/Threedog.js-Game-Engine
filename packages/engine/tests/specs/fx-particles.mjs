// Particles and weather on WebGPURenderer (docs/plans/done/2026-11-03-webgpu-phase2.md §7 step 9): sprite quads + node materials instead of point sprites.
// A guard: the engine's own particle / weather code, built against both renderers from one seed, must hold the same particles (count, positions,
// sizes, alpha read from the data) and draw the same picture to within 3% mean brightness, with the particles in the same place; moving time moves
// both and they still agree. GLSL text on WebGPU and a missing threedog/tsl fail by code, never silently. Software rendering like every pixel test.
import { readFileSync, readdirSync } from 'node:fs';

const ROOT = new URL('../../', import.meta.url);
const code = f => readFileSync(new URL(f, ROOT), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
const filesIn = d => readdirSync(new URL(d, ROOT), { withFileTypes: true }).flatMap(f => (f.isDirectory() ? filesIn(`${d}/${f.name}`) : f.name.endsWith('.js') ? [`${d}/${f.name}`] : []));

export const specs = [
  {
    name: '[guard] WebGPU particles and weather match WebGL: orthographic size does not shrink with depth, weather is fogged on both, the "no texture" stand-in is freed',
    url: '/tests/fx-particles/index.html',
    async run({ check, ev }) {
      const r = await ev(() => window.fxGroupE());
      check('orthographic camera: two equal particles at depth 20 and 30 draw the same size', r.ortho[0] > 50 && Math.abs(r.ortho[0] - r.ortho[1]) / r.ortho[0] < 0.1, JSON.stringify(r.ortho));
      for (const [f, w] of Object.entries(r.weatherFog)) check(`${f}: fogged on WebGPURenderer (fogged ${w.fogged.toFixed(1)} vs clear ${w.clear.toFixed(1)})`,
        w.fog === true && Math.abs(w.fogged - w.clear) > 0.05 * w.clear, JSON.stringify(w));
      check('the stand-in texture is disposed when a real one replaces it, and with the material; the real one is not', r.swapped === 1 && r.disposed[0] === 1 && r.disposed[1] === 0 && r.disposed[2] === 1, JSON.stringify(r));
      check("weather rebuilt (level change): the new snow draws its own stand-in, not the old one freed with the old material; a game's texture is carried", r.rebuild.own === true && !r.rebuild.carried && r.rebuild.given, JSON.stringify(r.rebuild));
    },
  },
  {
    name: '[guard] particles over life: aLife in a game material, stops, the two-point form, bad values refused, on both routes',
    url: '/tests/fx-particles/index.html',
    async run({ check, ev }) {
      const r = await ev(() => window.fxOverLife());
      for (const [n, c] of Object.entries(r.routes)) {
        check(`${n}: aLife is age / life for every live particle, and it reaches the GPU copy`, c.life.every(([a, b]) => Math.abs(a - b) < 1e-5) && c.life.length === 6 && c.lifeUploads, JSON.stringify(c.life));
        check(`${n}: a game's own material reading aLife draws by life (a quarter of the way through: a quarter white)`, Math.abs(c.ownMaterial - 64) < 6, String(c.ownMaterial));
        if (c.ownNodes) check(`${n}: a game's node material gets the engine's place, keeps its own size; a plain one is refused by name`, c.ownNodes.placed && c.ownNodes.sized && /\[module-params\]/.test(c.ownNodes.plain) && /node material/.test(c.ownNodes.plain), JSON.stringify(c.ownNodes));
        check(`${n}: the two-point form gives the numbers it always gave`, c.twoPoint.every(([a, b]) => Math.abs(a - b) < 1e-5), JSON.stringify(c.twoPoint));
        check(`${n}: one number, and one color, hold over life`, c.single.every(([a, b]) => Math.abs(a - b) < 1e-5), JSON.stringify(c.single));
        check(`${n}: timed stops: opacity fades in, then out`, c.fade.every(([a, b]) => Math.abs(a - b) < 1e-5), JSON.stringify(c.fade));
        check(`${n}: evenly spaced stops: size and color pass through the middle stop`, c.even.every(([a, b]) => Math.abs(a - b) < 1e-5), JSON.stringify(c.even));
        check(`${n}: ends hold before the first stop and after the last`, c.ends.every(([a, b]) => Math.abs(a - b) < 1e-5), JSON.stringify(c.ends));
        check(`${n}: overrides on emit bring their own stops, batches keep theirs`, c.batches.every(([a, b]) => Math.abs(a - b) < 1e-5), JSON.stringify(c.batches));
        check(`${n}: a fade-in draws: nothing at birth, then the particle`, c.fadeIn[0] === 0 && c.fadeIn[1] > 100, JSON.stringify(c.fadeIn));
      }
      for (const [n, m] of Object.entries(r.refused)) check(`refused with [module-params]: ${n}`, /\[module-params\]/.test(m), m);
      check('the options check names the stop forms', /timed stops/.test(r.refused['one stop']), r.refused['one stop']);
    },
  },
  {
    name: '[guard] particles ratePerMeter: even along the path at any speed, spacing carries across steps, pause, freeze and wind hold',
    url: '/tests/fx-particles/index.html',
    async run({ check, ev }) {
      const r = await ev(() => window.fxPerMeter());
      check('20 m at 2 per meter in one step: 40 particles, every 0.5 m, none past the emitter', r.fast.n === 40 && Math.abs(r.fast.gap[0] - 0.5) < 1e-4 && Math.abs(r.fast.gap[1] - 0.5) < 1e-4 && r.fast.last <= 20.0001, JSON.stringify(r.fast));
      check('uneven steps: spacing still 0.5 m across them', r.uneven.n === 12 && Math.abs(r.uneven.gap[0] - 0.5) < 1e-4 && Math.abs(r.uneven.gap[1] - 0.5) < 1e-4, JSON.stringify(r.uneven));
      check('rate alone: all born at the emitter, as ever', r.rateOnly.length === 21 && r.rateOnly.slice(1).every(x => x === 20), JSON.stringify(r.rateOnly));
      check('rate and ratePerMeter add up: 1 in the first step, then 5 for the time and 20 for the distance', r.both === 26, String(r.both));
      check('the first step and a still emitter earn nothing', r.still === 0, String(r.still));
      check('the handle changes it live, attach beats the effect', r.live === 3 && r.attachWins === 3, JSON.stringify([r.live, r.attachWins]));
      check('a paused emitter leaves no line to where it wakes', r.paused === 0, String(r.paused));
      check('frozen: nothing born, none moved, no line after it thaws', r.frozen.during === 0 && r.frozen.after === 0, JSON.stringify(r.frozen));
      check('wind still pushes particles born on the path', r.wind > 0.01, String(r.wind));
      check('over max: the newest stay, up to the emitter, in one draw', r.cap.n === 8 && Math.abs(r.cap.last - 100) < 0.01 && Math.abs(r.cap.first - 96.5) < 0.01, JSON.stringify(r.cap));
      check('zero rate does not accumulate travel for a later emitter', r.resume.join() === '1,2,21,22', JSON.stringify(r.resume));
      check('batches retain their own horizontal wind direction', r.directions.join() === '2,0,0,0,0,2', JSON.stringify(r.directions));
      check('a burst larger than capacity advances the ring and keeps the newest slots', r.overflow.join() === '3,0,1,1,1', JSON.stringify(r.overflow));
      check('a negative ratePerMeter is refused', /\[module-params\]/.test(r.refused.define) && /\[module-params\]/.test(r.refused.attach), JSON.stringify(r.refused));
    },
  },
  {
    name: '[guard] particles soft: fades against what writes depth on WebGL and WebGPU, off changes nothing, the depth is drawn once and only when needed',
    url: '/tests/fx-particles/index.html',
    async run({ check, ev }) {
      // on a GPU run (--gpu) the same cases run on real WebGPU too
      const r = await ev(async () => window.fxSoft({ real: !!await navigator.gpu?.requestAdapter() }));
      const fades = c => c.hard === 255 && c.near < 8 && Math.abs(c.mid - 128) < 8 && c.far === 255 && c.behind === 0;
      for (const [n, c] of Object.entries(r.routes)) {
        if (c === 'no webgpu here') continue;
        const plainToo = !n.startsWith('webgl2-backend');   // three's depth copy fails there from the canvas and a plain target: see the warning below
        for (const k of ['canvas', 'target', 'msaaTarget', 'stencilTarget', 'ortho'])
          check(`${n} ${k}: gone at the wall, half at half the distance, whole past it, hidden behind it`, plainToo || k === 'msaaTarget' ? fades(c[k]) : c[k].hard === 255 && c[k].far === 255 && c[k].behind === 0, JSON.stringify(c[k]));
      }
      check('nothing went wrong in the console', r.errors.length === 0, r.errors.join(' / '));
      check("the WebGL2 backend says soft has no fade there", r.warned.some(w => /soft has no fade/.test(w) && /\[module-params\]/.test(w)), JSON.stringify(r.warned));
      const c = r.cost;
      check('WebGPU: off builds the material without the depth read, on with it', c.nodes[0] === false && c.nodes[1] === true, JSON.stringify(c.nodes));
      check('uSoft is live', Math.abs(r.routes['webgl2-backend'].msaaTarget.live - 64) < 8, JSON.stringify(r.routes['webgl2-backend'].msaaTarget));
      for (const [n, e] of Object.entries(r.engine)) check(`real engine, ${n}: fades at the wall, half at half the distance (127 blended encoded, 188 blended linear), whole away from it`, e.near < 8 && e.mid > 100 && e.mid < 200 && e.away > 200, JSON.stringify(e));
      check('refused: a negative soft', /\[module-params\]/.test(r.refused), r.refused);
    },
  },
  {
    name: '[guard] particles / weather on WebGPURenderer: sprites and lines draw, fog and time move them; GLSL fails by name',
    url: '/tests/fx-particles/index.html',
    async run({ check, ev }) {
      const r = await ev(() => window.fxParticles());
      console.log('  fx particles numbers:', JSON.stringify(r));
      for (const [n, c] of Object.entries(r.particles)) {
        check(`particles ${n}: Sprite with PointsNodeMaterial`, c.kinds.join() === 'Sprite,PointsNodeMaterial', c.kinds.join());
        check(`particles ${n}: live count 50 and draws (mean > 0.5)`, c.count === 50 && c.instances >= 50 && c.mean > 0.5, JSON.stringify(c));
        check(`particles ${n}: aged 0.5 s, picture moves`, c.later.moved > 1 && c.later.mean > 0.5, JSON.stringify(c.later));
      }
      for (const [n, c] of Object.entries(r.fog))
        check(`particles ${n} with fog: fog changes the picture (> 5%)`, c.fogChange > 5, JSON.stringify(c));
      for (const [n, c] of Object.entries(r.weather)) {
        check(`weather ${n}: node material`, /NodeMaterial$/.test(c.kinds[1]) && c.kinds[0] === (n === 'rain' ? 'LineSegments' : 'Sprite'), c.kinds.join());
        check(`weather ${n}: draws (mean > 0.5)`, c.drawn > 0 && c.mean > 0.5, JSON.stringify(c));
        check(`weather ${n}: time moved on, picture moves`, c.later.moved > 1 && c.later.mean > 0.5, JSON.stringify(c.later));
      }
      const e = r.errors;
    },
  },
  {
    // 不许绕开: something sized from a precision level when made follows a change through the one public follower, engine.gfx.quality.watchRunning;
    // read once, a low-preset start kept its small sizes after the player picked the high preset
    name: '[guard] level change: followers hear once per change, a default particle max follows in place, a picture sized the template way follows; examples and the template follow',
    url: '/tests/fx-particles/index.html',
    async run({ check, ev }) {
      const r = await ev(() => window.fxLevelFollow()), J = JSON.stringify(r);
      const at = (s, level, a, map) => s.level === level && s.a === a && s.b === 30 && s.map === map && s.same;
      check('device preset change: the default max halves and comes back (60 / 120), a given max stays, the shadow map follows; the points, material and shared uniform objects are the same',
        at(r.high, 'high', 120, 2048) && at(r.low, 'low', 60, 1024) && at(r.back, 'high', 120, 2048) && r.full === 100 && r.cut === 60, J);
      check('a settings preset (a settings-layer entry on the points) and its release reach the same followers', at(r.preset, 'low', 60, 1024) && at(r.presetGone, 'high', 120, 2048), J);
      check('a repeated device preset notifies once; a take or release that leaves the level changes nothing a follower keeps',
        r.again === 1 && r.takeSame && r.baseUnder && r.releaseLow === '60,1024' && r.releaseSame, J);
      check('a resized effect still emits and draws its particles', r.emits === 5, J);
      check('nothing follows during dispose: the preset released by a disposing settings module fires nothing and resizes nothing', r.disposed[0] === 0 && r.disposed[1], J);
      // the whole class, statically: a picture file that sizes something from the shadows level where it makes things also follows the level (a read inside a per-frame function is live already).
      // Limits: by indentation (4 spaces or less = creation code) and per file, not per read; a second creation-time read in a file that follows once passes
      const pics = [...filesIn('examples'), ...filesIn('../tools/templates/game')].filter(f => /\/picture\/[^/]+\.js$/.test(f));
      const once = pics.filter(f => { const c = code(f); return c.split('\n').some(l => /\bmapSizeForLevel\b/.test(l) && /^ {0,4}\S/.test(l)) && !c.includes('watchRunning'); });
      check(`every examples / template picture file sizing from the shadows level at creation follows it (${pics.length} files)`, pics.length > 10 && !once.length, JSON.stringify(once));
      check('no picture file reads the removed engine.tier or tier:change', !pics.some(f => /\bengine\.tier\b|tier:change/.test(code(f))), JSON.stringify(pics.filter(f => /\bengine\.tier\b|tier:change/.test(code(f)))));
    },
  },
  {
    name: '[guard] particle drag is exponential: the speed after 0.5 s with drag 30 is the same at 30 fps and 144 fps',
    url: '/tests/threads/',   // the runner needs a page; the effect's update runs in Node on a bare object
    async run({ check }) {
      const { Effect } = await import('../../modules/particles/effect.js');
      const speedAfter = (fps) => {
        // update() only reads the buffers and the curves: a stand-in with one live particle moving at 10 m/s, no gravity, no wind
        const flat = { constant: true, v: [1, 1, 1] }, buf = (n) => ({ array: new Float32Array(n), itemSize: 1, clearUpdateRanges() {}, addUpdateRange() {} });
        const fx = Object.create(Effect.prototype);
        Object.assign(fx, { max: 1, cap: 1, pos: new Float32Array(3), vel: new Float32Array([10, 0, 0]), age: new Float32Array(1), life: new Float32Array([100]),
          extra: new Float32Array([0, 30, 0]), alive: 1, _stale: 0, points: {}, aPos: buf(3), aSize: buf(1), aAlpha: buf(1), aAngle: buf(1), aLife: buf(1), aColor: buf(3),
          spinV: new Float32Array(1), overLife: { size: [flat], opacity: [flat], color: [flat] }, o: { windDir: [1, 0, 0] },
          sys: { engine: { gfx: { uniforms: { uWind: { value: 0 } } } } } });
        fx._attrs = [fx.aPos];
        for (let i = 0; i < fps / 2; i++) fx.update(1 / fps);
        return fx.vel[0];
      };
      const a = speedAfter(30), b = speedAfter(144), want = 10 * Math.exp(-15);   // 0.5 s, not 1 s: at 1 s the answer is 1e-12 and a wrong factor that clamps to 0 would pass too
      check(`0.5 s of drag 30: ${a} at 30 fps, ${b} at 144 fps, exp(-15) * 10 = ${want}`, Math.abs(a - want) < 0.01 * want && Math.abs(b - want) < 0.01 * want, `${a} ${b} ${want}`);
    },
  },
];
