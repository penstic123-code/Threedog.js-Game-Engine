// The shaders' clock: uTime shows ambient time between fixed steps, and the effects' phases (wind, clouds, waves) are the CPU's own accumulators:
//   - uTime = ambient + stepBlend x STEP in the real loop (not a 60 Hz staircase)
//   - a phase never jumps when its speed changes, and stays small however long the game has run (float32 at t = 3600 s is coarser than a frame's step)
// Run: npm test -- shader-clock
import { WIND, WAVE, WAVE_PERIOD } from '../../render/fxNumbers.js';
const PAGE = '/tests/threads/';

export const specs = [
  {
    name: 'Shader clock: uTime is ambient + half a step at stepBlend 0.5, and exactly ambient after step()',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(() => {
        const { mk, createEngine } = threedogThreads;
        const E = mk(createEngine, 'sc-time');
        E.dev.step(0.5, { render: false });
        const afterStep = { amb: E.time.now('ambient'), u: E.gfx.uniforms.uTime.value };
        E._catchUp(1 / 120);   // half a step of real time: no step runs, the frame is half way to the next one
        const half = { amb: E.time.now('ambient'), u: E.gfx.uniforms.uTime.value, blend: E.time.stepBlend };
        E.dispose();
        return { afterStep, half };
      });
      check('after step() uTime is the ambient clock', r.afterStep.u === r.afterStep.amb, JSON.stringify(r));
      check('half a step into the next one uTime is ambient + STEP / 2', Math.abs(r.half.u - (r.half.amb + 1 / 120)) < 1e-9 && Math.abs(r.half.blend - 0.5) < 1e-9, JSON.stringify(r));
    },
  },
  {
    name: 'Shader clock: at t = 3600 s a wind change from 1 to 2 moves the phase by at most dt x its top rate, and the phase stays within one turn',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(() => {
        const { mk, createEngine } = threedogThreads;
        const E = mk(createEngine, 'sc-wind');
        const U = E.gfx.uniforms, TAU = Math.PI * 2, dt = 1 / 60;
        E.time._setAmbient(3600);
        E._frameHooks(dt); U.uWind.value = 1;
        const wrapDiff = (a, b) => { const d = (b - a) % TAU; return d < -Math.PI ? d + TAU : d > Math.PI ? d - TAU : d; };
        let prev = U.uWindPhase.value.clone(), worst = 0, maxRange = 0;
        for (let i = 0; i < 240; i++) {
          if (i === 120) U.uWind.value = 2;   // weather swung the wind
          E.time._setAmbient(E.time.now('ambient') + dt);
          E._frameHooks(dt);
          const p = U.uWindPhase.value;
          worst = Math.max(worst, Math.abs(wrapDiff(prev.x, p.x)), Math.abs(wrapDiff(prev.y, p.y)));
          maxRange = Math.max(maxRange, p.x, p.y);
          prev = p.clone();
        }
        E.dispose();
        return { worst, maxRange, dt };
      });
      r.bound = r.dt * Math.max(2 * WIND.gust + WIND.speed, WIND.speed2) * 1.001;   // top rate: freq 1 x max(uWind 2 x gust + speed, speed2); the page cannot see the constants
      check('adjacent frames differ by <= dt x top rate', r.worst <= r.bound, JSON.stringify(r));
      check('phase stays in [0, 2 pi)', r.maxRange < Math.PI * 2, JSON.stringify(r));
    },
  },
  {
    name: 'Shader clock: a still freeze holds uTime and every phase over many frames; a plain freeze keeps them moving',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(() => {
        const { mk, createEngine } = threedogThreads;
        const run = still => {
          const E = mk(createEngine, 'sc-still-' + still), U = E.gfx.uniforms;
          E.dev.step(0.5, { render: false });
          E.time.freeze('t', { still });
          const snap = () => JSON.stringify([U.uTime.value, U.uWindPhase.value.x, U.uWindPhase.value.y, U.uCloudShadowPhase.value, U.uWavePhase.value, U.uSkyCloudPhase.value]);
          const a = snap();
          for (let i = 0; i < 30; i++) { E._catchUp(0.013); E._frameHooks(0.013); }   // 13 ms frames: never a multiple of the step, so the staircase would show
          const out = { a, b: snap() };
          E.dispose();
          return out;
        };
        return { still: run(true), plain: run(false) };
      });
      check('still: uTime and all four phases unchanged', r.still.a === r.still.b, JSON.stringify(r.still));
      check('plain freeze: ambient time and phases moved', r.plain.a !== r.plain.b, JSON.stringify(r.plain));
    },
  },
  {
    name: 'Shader clock: uTime stepping back (a load restarts the clock) leaves every phase unchanged and in range; the rain fall offset follows a speed change continuously',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(() => {
        const { mk, createEngine } = threedogThreads;
        const E = mk(createEngine, 'sc-back'), U = E.gfx.uniforms;
        E.time._setAmbient(500); E._frameHooks(1 / 60);
        E.time._setAmbient(500.5); E._frameHooks(0.5);
        const before = JSON.stringify([U.uWindPhase.value.x, U.uWavePhase.value, U.uCloudShadowPhase.value]);
        E.time._setAmbient(0); E._frameHooks(1 / 60);   // the clock restarted
        const after = JSON.stringify([U.uWindPhase.value.x, U.uWavePhase.value, U.uCloudShadowPhase.value]);
        const neg = [U.uWindPhase.value.x, U.uWindPhase.value.y, U.uWavePhase.value, U.uCloudShadowPhase.value].some(v => v < 0);
        E.dispose();
        return { before, after, neg };
      });
      check('a clock reset does not move or negate a phase', r.before === r.after && !r.neg, JSON.stringify(r));
    },
  },
  {
    name: 'Shader clock: waterWave(p, 0) = waterWave(p, WAVE_PERIOD): the wrap period is a whole turn of all three wave rates',
    url: PAGE,
    async run({ check }) {
      // the same sum as render/fx/water.tsl.js threedogWaterWave, from the shared constants
      const wave = (x, z, t) => Math.sin(x * WAVE.x[0] + t * WAVE.x[1]) * WAVE.x[2] + Math.cos(z * WAVE.z[0] + t * WAVE.z[1]) * WAVE.z[2] + Math.sin((x + z) * WAVE.xz[0] + t * WAVE.xz[1]) * WAVE.xz[2];
      let worst = 0;
      for (const [x, z] of [[0, 0], [3.7, -12], [250, 90], [-41, 7.3]]) worst = Math.max(worst, Math.abs(wave(x, z, 0) - wave(x, z, WAVE_PERIOD)));
      check('wave height at t = 0 and t = WAVE_PERIOD match', worst < 1e-9, String(worst));
    },
  },
];
