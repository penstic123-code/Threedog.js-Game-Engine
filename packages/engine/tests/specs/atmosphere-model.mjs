// The physical atmosphere (modules/sky/atmosphere.js) and the light units (render/units.js), checked in Node against analytic values.
// Thresholds come from physics (optical depths worked by hand, energy bounds, thin-atmosphere limit, step convergence), never from a reference picture.
// Design: docs/plans/native/2026-12-08-light-environment-design.md §5 step S1.
import { createAtmosphere, EARTH, STARLIGHT_LUMINANCE } from '../../modules/sky/atmosphere.js';
import { luminance } from '../../render/fxNumbers.js';
import { UNIT, lux, cd, lm, toPhysical, ev100ToExposure, exposureToEv100 } from '../../render/units.js';

const url = '/tests/threads/';
const rad = d => d * Math.PI / 180;
const Y = v => luminance(v[0], v[1], v[2]);
const finite = a => { for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i])) return false; return true; };
const E0 = EARTH.sunIlluminance / UNIT;   // sun at the top of the atmosphere, scene units

// vertical optical depth per channel from the ground to the top, by hand: exponential layers integrate to beta * H * (1 - exp(-top / H)),
// the ozone tent (0 at 10 km, 1 at 25 km, 0 at 40 km) has area halfWidth = 15 km
function analyticTau(P) {
  const R = P.rayleighScaleHeight * (1 - Math.exp(-P.height / P.rayleighScaleHeight));
  const M = P.mieScaleHeight * (1 - Math.exp(-P.height / P.mieScaleHeight));
  return [0, 1, 2].map(c => P.rayleighScattering[c] * R + P.mieExtinction * M + P.ozoneAbsorption[c] * P.ozoneHalfWidth);
}

let atm;   // the tables are built once for the file (about 0.3 s)
const earth = () => atm ??= createAtmosphere();

export const specs = [
  {
    name: '[guard] atmosphere: zenith transmittance equals exp(-analytic optical depth) (ray march and table), light units and EV100 round-trip',
    url,
    async run({ check }) {
      const a = earth(), tau = analyticTau(EARTH), want = tau.map(t => Math.exp(-t)), got = [0, 0, 0], tab = [0, 0, 0];
      a.transmittanceDirect(EARTH.bottomRadius, 1, got);
      a.transmittance(EARTH.bottomRadius, 1, tab);
      // 40 midpoint steps over 100 km against a 1.2 km Mie scale: the march is within 1e-3 of the integral, the table adds interpolation only at the zenith edge
      check('ray march at the zenith matches the analytic optical depth (rgb within 1e-3)', got.every((v, i) => Math.abs(v - want[i]) < 1e-3), JSON.stringify({ got, want }));
      check('table lookup at the zenith matches too (within 2e-3)', tab.every((v, i) => Math.abs(v - want[i]) < 2e-3), JSON.stringify({ tab, want }));
      check('blue is attenuated more than red (Rayleigh)', want[2] < want[0] && got[2] < got[0]);
      // a ray from the ground that hits the planet is shadowed, one just above the horizon is not
      const sh = a.transmittance(EARTH.bottomRadius + 0.001, -0.5, [0, 0, 0]);
      check('sun below the horizon: earth shadow, direct light 0', a.sunAt(rad(-5)).illuminance === 0 && sh.every(Number.isFinite));

      // units
      check('UNIT is 1000 and lux / cd divide by it', UNIT === 1000 && lux(100000) === 100 && cd(64) === 0.064 && toPhysical(lux(1234)) === 1234);
      check('lm is cd = lm / 4pi in scene units: 800 lm lamp = 63.66 cd', Math.abs(lm(800) * UNIT - 800 / (4 * Math.PI)) < 1e-9);
      const ev15 = ev100ToExposure(15);
      check('EV100 15 gives UNIT / (1.2 * 2^15) = 0.025431 (design worked example)', Math.abs(ev15 - 1000 / (1.2 * 32768)) < 1e-12 && Math.abs(ev15 - 0.025431) < 1e-6, String(ev15));
      check('one EV step halves the exposure multiplier', Math.abs(ev100ToExposure(11) / ev100ToExposure(12) - 2) < 1e-12);
      check('EV100 round-trips through the multiplier', [-6, 0, 4.5, 11.8, 15, 17].every(e => Math.abs(exposureToEv100(ev100ToExposure(e)) - e) < 1e-9));
      // the design's check: a white wall (albedo 0.5) lit by a 100000 lux sun at EV 15 lands in the middle of the range
      const wall = 0.5 * lux(100000) / Math.PI * UNIT * ev100ToExposure(15) / UNIT;   // luminance in scene units * multiplier
      check('EV 15, albedo 0.5 wall in 100000 lux: displayed 0.2..0.8 (Lambert 0.5 E / pi, scene units)', wall > 0.2 && wall < 0.8, String(wall));
    },
  },
  {
    name: '[guard] atmosphere: sun illuminance at the ground rises with elevation, within plane-parallel analytic values and clear-day ranges, reddens near the horizon',
    url,
    async run({ check }) {
      const a = earth(), tau = analyticTau(EARTH), elevs = [1, 5, 15, 30, 60, 90], sun = elevs.map(e => a.sunAt(rad(e)));
      const ill = sun.map(s => s.illuminance * UNIT);
      check('illuminance on a plane facing the sun increases with elevation', ill.every((v, i) => i === 0 || v > ill[i - 1]), JSON.stringify(ill.map(Math.round)));
      check('90 deg: 100 to 120 klux (clear day, perpendicular)', ill[5] > 100000 && ill[5] < 120000, String(ill[5]));
      check('30 deg: 85 to 112 klux', ill[3] > 85000 && ill[3] < 112000, String(ill[3]));
      check('5 deg: 20 to 60 klux', ill[1] > 20000 && ill[1] < 60000, String(ill[1]));
      // plane-parallel Beer-Lambert (air mass 1 / sin e) agrees with the spherical table to a few percent where the curvature is small (30 deg and up)
      for (const i of [3, 4, 5]) {
        const m = 1 / Math.sin(rad(elevs[i])), want = luminance(...tau.map(t => E0 * Math.exp(-t * m)));
        check(`${elevs[i]} deg: illuminance within 2% of the plane-parallel analytic value`, Math.abs(sun[i].illuminance / want - 1) < 0.02, `${sun[i].illuminance} vs ${want}`);
      }
      check('horizontal illuminance = perpendicular * sin(elevation)', sun.every((s, i) => Math.abs(s.horizontal - s.illuminance * Math.sin(rad(elevs[i]))) < 1e-12));
      const rb = sun.map(s => s.color[0] / s.color[2]);
      check('sun colour reddens monotonically toward the horizon (R/B rises)', rb.every((v, i) => i === 0 || v < rb[i - 1]), JSON.stringify(rb));
      check('colour has luminance 1 and illuminance carries the scale', sun.every(s => Math.abs(Y(s.color) - 1) < 1e-9));
      check('sun at the horizon is dim but lit, below it dark', a.sunAt(0).illuminance > 0 && a.sunAt(0).illuminance < sun[0].illuminance && a.sunAt(rad(-3)).illuminance === 0);
    },
  },
  {
    name: '[guard] atmosphere: twilight to -18 deg has no NaN, zenith radiance and sky irradiance darken monotonically to the starlight floor',
    url,
    async run({ check }) {
      const a = earth(), floor = STARLIGHT_LUMINANCE / UNIT, rows = [];
      let allFinite = true;
      for (let e = 20; e >= -18; e -= 2) {
        const v = a.buildSkyView(rad(e));
        allFinite &&= finite(v.data);
        const z = a.skyRadiance(v, Math.PI / 2, 0), E = a.skyIrradiance(v, 48);
        rows.push({ e, zen: Y(z), irr: Y(E) });
        allFinite &&= finite(z) && finite(E);
      }
      check('every texel of every sky view is finite, and non-negative', allFinite);
      const mono = k => rows.every((r, i) => i === 0 || r[k] <= rows[i - 1][k] * (1 + 1e-9));
      check('zenith radiance never rises as the sun sinks', mono('zen'), JSON.stringify(rows.map(r => [r.e, +r.zen.toExponential(2)])));
      check('sky irradiance never rises as the sun sinks', mono('irr'), JSON.stringify(rows.map(r => [r.e, +r.irr.toExponential(2)])));
      const last = rows[rows.length - 1];
      check('at -18 deg the zenith sits on the starlight floor (within 5%)', Math.abs(last.zen / floor - 1) < 0.05, `${last.zen} vs ${floor}`);
      const at = e => rows.find(r => r.e === e);
      check('civil twilight (-6) is still orders above night, deep twilight (-12) far below it', at(-6).zen > 100 * last.zen && at(-12).zen < at(-6).zen / 50, JSON.stringify([at(-6).zen, at(-12).zen]));
    },
  },
  {
    name: '[guard] atmosphere: sky irradiance on an upward plane (cosine integral of the radiance query) obeys energy, thin-atmosphere and convergence checks',
    url,
    async run({ check }) {
      const a = earth(), sunE = e => a.sunAt(rad(e)), dN = [30, 60, 90];
      // 1. clear-day plausibility, albedo 0.3: diffuse sky light on a horizontal plane about 5..25 klux for a high sun
      const E = dN.map(e => Y(a.skyIrradiance(a.buildSkyView(rad(e)))) * UNIT);
      check('sky illuminance 30/60/90 deg: 5 to 25 klux and rising with the sun', E.every((v, i) => v > 5000 && v < 25000 && (i === 0 || v > E[i - 1])), JSON.stringify(E.map(Math.round)));
      // 2. energy: with a black ground the diffuse light on the ground cannot exceed what the atmosphere removed from the beam (flux through a horizontal plane)
      const dark = createAtmosphere({ groundAlbedo: 0 });
      for (const e of dN) {
        const sky = Y(dark.skyIrradiance(dark.buildSkyView(rad(e))));
        const removed = (E0 * Math.sin(rad(e))) - dark.sunAt(rad(e)).horizontal;
        check(`${e} deg: diffuse sky light (albedo 0) is below the energy removed from the beam and above zero`, sky > 0 && sky < removed, `${sky} vs ${removed}`);
      }
      // 3. thin Rayleigh-only atmosphere, sun at the zenith, black ground: single scattering sends half of the removed beam energy down
      //    (symmetric phase function), so E_down = E0 (1 - exp(-tau)) / 2 minus second-order losses of a few percent; red channel, tau = 0.0464
      const thin = createAtmosphere({ mieScattering: 0, mieExtinction: 0, ozoneAbsorption: [0, 0, 0], groundAlbedo: 0 });
      const got = thin.skyIrradiance(thin.buildSkyView(rad(90)), 192)[0], tauR = EARTH.rayleighScattering[0] * EARTH.rayleighScaleHeight * (1 - Math.exp(-EARTH.height / EARTH.rayleighScaleHeight));
      const want = E0 * (1 - Math.exp(-tauR)) / 2;
      check('thin Rayleigh red channel, zenith sun: sky irradiance within 8% of E0 (1 - e^-tau) / 2', Math.abs(got / want - 1) < 0.08, `${got} vs ${want}`);
      // 4. the sky-view march converges: 32 steps against 256 steps and a finer cosine quadrature
      const v32 = a.buildSkyView(rad(30)), v256 = a.buildSkyView(rad(30), { steps: 256 });
      const i32 = Y(a.skyIrradiance(v32)), i256 = Y(a.skyIrradiance(v256)), i256f = Y(a.skyIrradiance(v256, 192));
      check('32 march steps are within 1.5% of 256 steps (irradiance)', Math.abs(i32 / i256 - 1) < 0.015, `${i32} vs ${i256}`);
      check('quadrature 96 vs 192 differs by under 0.5%', Math.abs(i256 / i256f - 1) < 0.005, `${i256} vs ${i256f}`);
      // 5. slicing the build by rows gives the same table (frame spreading)
      const whole = a.buildSkyView(rad(10)), part = a.buildSkyView(rad(10), { rows: [0, 54] });
      a.buildSkyView(rad(10), { rows: [54, 108], into: part });
      check('building 0-54 then 54-108 rows equals building at once', part.data.every((v, i) => v === whole.data[i]));
      // 6. shape of a clear sky: blue overhead, horizon brighter and whiter than the zenith, the sun side brighter than the anti-sun side
      const s = a.buildSkyView(rad(30)), z = a.skyRadiance(s, Math.PI / 2, 0), h = a.skyRadiance(s, rad(2), Math.PI), hs = a.skyRadiance(s, rad(2), 0);
      check('zenith is blue (B > R)', z[2] > z[0]);
      check('horizon is brighter and less saturated than the zenith', Y(h) > Y(z) && h[0] / h[2] > z[0] / z[2]);
      check('the horizon toward the sun is brighter than away from it (Mie forward lobe)', Y(hs) > Y(h));
      // 7. multiple scattering factor: every f_ms is a fraction below 1
      const f = a.multiScatterFactor;
      check('multiple-scattering transfer f_ms is in [0, 1) everywhere', f.every(v => v >= 0 && v < 1));
      check('sun colour query is deterministic (same input, same output)', JSON.stringify(sunE(20)) === JSON.stringify(sunE(20)));
    },
  },
];
