// Physical atmosphere on the CPU: one implementation, read by the browser engine, native and the Node checks (design: docs/plans/native/2026-12-08-light-environment-design.md §1, §4).
//
// Model: Hillaire 2020, "A Scalable and Production Ready Sky and Atmosphere Rendering Technique" (EGSR 2020), ported from the author's
// reference implementation https://github.com/sebh/UnrealEngineSkyAtmosphere (MIT licence, Copyright (c) 2020 Epic Games, Inc.; the licence
// text is in that repository's LICENSE file; the code below is a re-derivation in JS, the coefficients are the sample's defaults).
// Three tables: transmittance (256x64), multiple scattering (32x32), sky view (192x108, one sun elevation). Rayleigh, Mie and ozone absorption.
// Units: lengths in km. Internally every radiance is "per unit of sun irradiance"; the public values are scaled by sunIlluminance and expressed
// in scene units (units.js: 1.0 = 1000 cd/m2 or 1000 lux). Colours are linear RGB.
import { UNIT } from '../../render/units.js';
import { luminance } from '../../render/fxNumbers.js';

const PI = Math.PI;
const TWO_PI = 2 * PI;

/** Earth, the sample's defaults (Hillaire 2020 sample, `AtmosphereInfo`), per km. A small planet overrides `planet` fields. */
export const EARTH = Object.freeze({
  bottomRadius: 6360,
  height: 100,                                  // top of atmosphere above the surface (the sample uses 100 km)
  rayleighScattering: [0.005802, 0.013558, 0.0331],
  rayleighScaleHeight: 8,
  mieScattering: 0.003996,                      // grey
  mieExtinction: 0.00444,
  mieScaleHeight: 1.2,
  miePhaseG: 0.8,
  ozoneAbsorption: [0.00065, 0.001881, 0.000085],
  ozoneCenter: 25, ozoneHalfWidth: 15,          // tent density: 0 at 10 km, 1 at 25 km, 0 at 40 km (the sample's two linear layers)
  groundAlbedo: 0.3,                            // design: only for multiple scattering and the ground seen in the sky view
  sunIlluminance: 128000,                       // lux at the top of the atmosphere (1361 W/m2 x ~94 lm/W; Frostbite PBR 2014, Filament)
});

/** Sun angular diameter in degrees (design: used for the background disc only, never for lighting). */
export const SUN_ANGULAR_DIAMETER_DEG = 0.53;
/** Moonless clear night sky luminance, cd/m2 (design §6: a physical floor, not an aesthetic one). */
export const STARLIGHT_LUMINANCE = 1e-3;

const TRANSMITTANCE_SIZE = [256, 64];
const MULTISCATTER_SIZE = [32, 32];
export const SKYVIEW_SIZE = [192, 108];

const OBSERVER_EPS = 0.001;                     // km above the surface for an observer "on the ground" (the sample offsets 0.2 m the same way)
const MS_DIRS = 8, MS_STEPS = 20;               // multiple-scattering table: 8x8 directions, 20 steps (the sample's values)


/**
 * Build the atmosphere: runs the transmittance and multiple-scattering tables once (they depend only on the planet).
 * Returns { sunAt, buildSkyView, skyRadiance, skyIrradiance, transmittance, params, buildMs }.
 * @param {object} [planet] fields of EARTH to override
 */
export function createAtmosphere(planet = {}) {
  const t0 = performance.now();   // measure
  const P = { ...EARTH, ...planet };
  const bot = P.bottomRadius, top = bot + P.height, H = Math.sqrt(top * top - bot * bot);
  const [TW, TH] = TRANSMITTANCE_SIZE, [MW, MH] = MULTISCATTER_SIZE;
  const rayS = P.rayleighScattering, ozA = P.ozoneAbsorption;
  const sunScale = P.sunIlluminance / UNIT;     // per-unit-irradiance radiance -> scene units

  // medium at height h (km): scattering and extinction per channel into s[], e[]; ozone is a tent of density in height
  const dens = { r: 0, m: 0, o: 0 };
  function density(h) {
    dens.r = Math.exp(-h / P.rayleighScaleHeight);
    dens.m = Math.exp(-h / P.mieScaleHeight);
    dens.o = Math.max(0, 1 - Math.abs(h - P.ozoneCenter) / P.ozoneHalfWidth);
  }
  const ext = [0, 0, 0], sca = [0, 0, 0];
  function medium(h) {
    density(h);
    for (let c = 0; c < 3; c++) {
      sca[c] = rayS[c] * dens.r + P.mieScattering * dens.m;
      ext[c] = rayS[c] * dens.r + P.mieExtinction * dens.m + ozA[c] * dens.o;
    }
  }

  // ---- geometry: distance along (r, mu) to the top of the atmosphere / to the ground (-1 when it misses)
  const rayTop = (r, mu) => -r * mu + Math.sqrt(Math.max(0, r * r * (mu * mu - 1) + top * top));
  function rayGround(r, mu) {
    const d = r * r * (mu * mu - 1) + bot * bot;
    if (d < 0) return -1;
    const t = -r * mu - Math.sqrt(d);
    return t > 0 ? t : -1;
  }

  // ---- transmittance table (Bruneton 2017 parameterisation: rho = horizon distance, d = distance to the top; edge-inclusive texels)
  const trData = new Float32Array(TW * TH * 3);
  const TR_STEPS = 40;
  function transmittanceDirect(r, mu, out) {    // ray march (the table's own builder, also used by tests as the exact path)
    const d = rayTop(r, mu);
    let o0 = 0, o1 = 0, o2 = 0, tPrev = 0;
    for (let i = 0; i < TR_STEPS; i++) {      // quadratic spacing: fine where the 1.2 km Mie layer is, coarse in the thin air above
      const tNext = d * ((i + 1) / TR_STEPS) ** 2, t = (tPrev + tNext) / 2, dt = tNext - tPrev; tPrev = tNext;
      const rr = Math.sqrt(r * r + t * t + 2 * r * mu * t);
      medium(rr - bot);
      o0 += ext[0] * dt; o1 += ext[1] * dt; o2 += ext[2] * dt;
    }
    out[0] = Math.exp(-o0); out[1] = Math.exp(-o1); out[2] = Math.exp(-o2);
  }
  const tmp3 = [0, 0, 0];
  for (let j = 0; j < TH; j++) {
    const rho = H * (j / (TH - 1)), r = Math.sqrt(rho * rho + bot * bot);
    const dmin = top - r, dmax = rho + H;
    for (let i = 0; i < TW; i++) {
      const d = dmin + (i / (TW - 1)) * (dmax - dmin);
      const mu = d < 1e-9 ? 1 : Math.max(-1, Math.min(1, (H * H - rho * rho - d * d) / (2 * r * d)));
      transmittanceDirect(r, mu, tmp3);
      const o = (j * TW + i) * 3; trData[o] = tmp3[0]; trData[o + 1] = tmp3[1]; trData[o + 2] = tmp3[2];
    }
  }
  /** Table lookup of the transmittance from height r (km from the centre) along mu to the top of the atmosphere. Ignores the ground. */
  function transmittance(r, mu, out) {
    r = Math.min(Math.max(r, bot), top);
    const rho = Math.sqrt(Math.max(0, r * r - bot * bot));
    const dmin = top - r, dmax = rho + H;
    const xmu = dmax > dmin ? Math.min(1, Math.max(0, (rayTop(r, mu) - dmin) / (dmax - dmin))) : 0;
    const fx = xmu * (TW - 1), fy = Math.min(1, rho / H) * (TH - 1);
    const x0 = Math.min(TW - 2, fx | 0), y0 = Math.min(TH - 2, fy | 0), ax = fx - x0, ay = fy - y0;
    const a = (y0 * TW + x0) * 3, b = a + 3, c = a + TW * 3, d = c + 3;
    for (let k = 0; k < 3; k++) {
      out[k] = (trData[a + k] * (1 - ax) + trData[b + k] * ax) * (1 - ay) + (trData[c + k] * (1 - ax) + trData[d + k] * ax) * ay;
    }
    return out;
  }
  /** Transmittance from r along mu to the sun-lit side: 0 when the planet blocks the ray (earth shadow). */
  function sunTransmittance(r, mu, out) {
    if (rayGround(r, mu) > 0) { out[0] = out[1] = out[2] = 0; return out; }
    return transmittance(r, mu, out);
  }

  const at = { rr: 0, mu: 0 };
  /** The point t along the ray from (0, r0, 0) in direction (dx, dy, dz), the sun at (sx, sy) in the x-y plane: sets the medium there, fills tr with the sun transmittance, leaves the radius and sun cosine in `at` */
  function sampleAt(r0, dx, dy, dz, t, sx, sy, tr) {
    const px = dx * t, py = r0 + dy * t, pz = dz * t, rr = Math.sqrt(px * px + py * py + pz * pz);
    medium(rr - bot);
    const muSun = (px * sx + py * sy) / rr;
    sunTransmittance(rr, muSun, tr);
    at.rr = rr; at.mu = muSun;
  }

  // ---- multiple-scattering table (Hillaire 2020 §5.5: second-order luminance x 1/(1 - f_ms)); axes: sun zenith cosine, height
  const msData = new Float32Array(MW * MH * 3);
  const msF = new Float32Array(MW * MH * 3);    // f_ms per texel, kept for the white-furnace check
  {
    const dirs = MS_DIRS * MS_DIRS, tr = [0, 0, 0];
    for (let j = 0; j < MH; j++) {
      const r0 = bot + (j / (MH - 1)) * (top - bot) + (j === 0 ? 1e-4 : 0);
      for (let i = 0; i < MW; i++) {
        const muS = (i / (MW - 1)) * 2 - 1, sx = Math.sqrt(Math.max(0, 1 - muS * muS)), sy = muS;
        const L = [0, 0, 0], F = [0, 0, 0];
        for (let a = 0; a < MS_DIRS; a++) {
          const cz = 1 - 2 * (a + 0.5) / MS_DIRS, sz = Math.sqrt(1 - cz * cz);
          for (let b = 0; b < MS_DIRS; b++) {
            const phi = TWO_PI * (b + 0.5) / MS_DIRS;
            const dx = sz * Math.cos(phi), dy = cz, dz = sz * Math.sin(phi);   // direction from (0, r0, 0); the table's frame has the sun in the x-y plane
            const hitG = rayGround(r0, dy), tMax = hitG > 0 ? hitG : rayTop(r0, dy), dt = tMax / MS_STEPS;
            let th0 = 1, th1 = 1, th2 = 1;
            for (let s = 0; s < MS_STEPS; s++) {
              const t = (s + 0.5) * dt;
              sampleAt(r0, dx, dy, dz, t, sx, sy, tr);
              const rr = at.rr, muSun = at.mu;
              // in-scatter with an isotropic phase (1/4pi), integrated analytically over the step; f_ms counts the same without the sun
              // dup-ok: the per-channel step of the multiple-scattering table; the sky view below integrates differently (it also adds the sun term), and both are hot numeric loops kept flat
              const th = [th0, th1, th2];
              for (let c = 0; c < 3; c++) {
                const e = ext[c], st = Math.exp(-e * dt), k = e > 1e-12 ? (1 - st) / e : dt;
                L[c] += th[c] * sca[c] * tr[c] / (4 * PI) * k;
                F[c] += th[c] * sca[c] * k;
                th[c] *= st;
              }
              th0 = th[0]; th1 = th[1]; th2 = th[2];
            }
            if (hitG > 0) {   // ground lit by the sun, Lambert
              const px = dx * tMax, py = r0 + dy * tMax, pz = dz * tMax, rr = Math.sqrt(px * px + py * py + pz * pz);
              const nl = Math.max(0, (px * sx + py * sy) / rr);
              sunTransmittance(bot, (px * sx + py * sy) / rr, tr);
              const g = [th0, th1, th2];
              for (let c = 0; c < 3; c++) L[c] += g[c] * tr[c] * nl * P.groundAlbedo / PI;
            }
          }
        }
        const o = (j * MW + i) * 3;
        for (let c = 0; c < 3; c++) {
          const f = F[c] / dirs, l = L[c] / dirs;
          msF[o + c] = f; msData[o + c] = l / (1 - f);
        }
      }
    }
  }
  function multiScatter(r, muSun, out) {
    const fx = Math.min(1, Math.max(0, (muSun + 1) / 2)) * (MW - 1), fy = Math.min(1, Math.max(0, (r - bot) / (top - bot))) * (MH - 1);
    const x0 = Math.min(MW - 2, fx | 0), y0 = Math.min(MH - 2, fy | 0), ax = fx - x0, ay = fy - y0;
    const a = (y0 * MW + x0) * 3, b = a + 3, c = a + MW * 3, d = c + 3;
    for (let k = 0; k < 3; k++) {
      out[k] = (msData[a + k] * (1 - ax) + msData[b + k] * ax) * (1 - ay) + (msData[c + k] * (1 - ax) + msData[d + k] * ax) * ay;
    }
    return out;
  }

  // ---- the sun after the atmosphere
  /**
   * The sun seen from an observer on the ground (or `observerHeight` km above it) at `elevation` radians above the horizon.
   * `irradiance` = RGB illuminance on a plane facing the sun in scene units (what a DirectionalLight takes after splitting into colour and intensity),
   * `illuminance` = its luminance, `color` = irradiance / illuminance (luminance 1), `horizontal` = illuminance on a horizontal plane.
   */
  function sunAt(elevation, observerHeight = 0) {
    const r = bot + observerHeight + OBSERVER_EPS, mu = Math.sin(elevation), tr = [0, 0, 0];
    sunTransmittance(r, mu, tr);
    const irradiance = tr.map(v => v * sunScale), y = luminance(irradiance[0], irradiance[1], irradiance[2]);
    return {
      elevation, irradiance, illuminance: y,
      color: y > 0 ? irradiance.map(v => v / y) : [1, 1, 1],
      horizontal: y * Math.max(0, mu),
    };
  }

  // ---- sky view table: radiance toward (elevation, azimuth from the sun) for one sun elevation and observer height
  const SV_STEPS = 32;
  /**
   * Build the sky-view table for a sun at `sunElevation` radians. Row v: elevation relative to the horizon, square-root mapped so the horizon
   * gets the texels; column u: azimuth from the sun = pi * u^2 (texels cluster at the sun). `rows` = [from, to) builds a slice (frame spreading), `cols` = [from, to)
   * narrows it to part of those rows; pass the returned view back as `into` to fill the rest. `steps` overrides the march length (the tests compare 32 against 256).
   */
  function buildSkyView(sunElevation, { observerHeight = 0, steps = SV_STEPS, rows = null, cols = null, into = null } = {}) {
    const [W, Hh] = SKYVIEW_SIZE, r0 = bot + observerHeight + OBSERVER_EPS;
    const dip = Math.acos(Math.min(1, bot / r0));      // the horizon sits this far below the geometric one
    const view = into ?? {
      width: W, height: Hh, data: new Float32Array(W * Hh * 3), sunElevation, observerHeight, dip,
      rangeUp: PI / 2 + dip, rangeDown: PI / 2 - dip,
    };
    const sx = Math.cos(sunElevation), sy = Math.sin(sunElevation);
    const [j0, j1] = rows ?? [0, Hh], [i0, i1] = cols ?? [0, W];
    const tr = [0, 0, 0], ms = [0, 0, 0], L = [0, 0, 0], th = [0, 0, 0];
    for (let j = j0; j < j1; j++) {
      const v = (j + 0.5) / Hh;
      const l = v >= 0.5 ? view.rangeUp * (2 * v - 1) ** 2 : -view.rangeDown * (1 - 2 * v) ** 2;   // elevation above the horizon
      const elev = l - dip, ce = Math.cos(elev), se = Math.sin(elev);
      for (let i = i0; i < i1; i++) {
        const u = (i + 0.5) / W, phi = PI * u * u;
        const dx = ce * Math.cos(phi), dy = se, dz = ce * Math.sin(phi);
        const cosG = dx * sx + dy * sy;
        // phase functions: Rayleigh and Cornette-Shanks Mie (the sample's)
        const pR = 3 / (16 * PI) * (1 + cosG * cosG), g = P.miePhaseG;
        const pM = 3 / (8 * PI) * (1 - g * g) / (2 + g * g) * (1 + cosG * cosG) / Math.pow(1 + g * g - 2 * g * cosG, 1.5);
        const hitG = rayGround(r0, dy), tMax = hitG > 0 ? hitG : rayTop(r0, dy);
        L[0] = L[1] = L[2] = 0; th[0] = th[1] = th[2] = 1;
        let tPrev = 0;
        for (let s = 0; s < steps; s++) {              // quadratic spacing: dense near the observer where the air is
          const tNext = tMax * ((s + 1) / steps) ** 2, t = (tPrev + tNext) / 2, dt = tNext - tPrev; tPrev = tNext;
          sampleAt(r0, dx, dy, dz, t, sx, sy, tr);
          const rr = at.rr, muSun = at.mu;
          multiScatter(rr, muSun, ms);
          const rs = dens.r, ms_ = dens.m;
          for (let c = 0; c < 3; c++) {
            const e = ext[c], st = Math.exp(-e * dt), k = e > 1e-12 ? (1 - st) / e : dt;
            const src = tr[c] * (rayS[c] * rs * pR + P.mieScattering * ms_ * pM) + sca[c] * ms[c];
            L[c] += th[c] * src * k;
            th[c] *= st;
          }
        }
        if (hitG > 0) {
          const px = dx * tMax, py = r0 + dy * tMax, pz = dz * tMax, rr = Math.sqrt(px * px + py * py + pz * pz), mu = (px * sx + py * sy) / rr;
          sunTransmittance(rr, mu, tr);
          for (let c = 0; c < 3; c++) L[c] += th[c] * tr[c] * Math.max(0, mu) * P.groundAlbedo / PI;
        }
        const o = (j * W + i) * 3;
        view.data[o] = L[0] * sunScale; view.data[o + 1] = L[1] * sunScale; view.data[o + 2] = L[2] * sunScale;
      }
    }
    return view;
  }

  /**
   * Sky radiance (scene units, linear RGB, no sun disc) toward `elevation` radians above the horizontal at `azimuth` radians from the sun,
   * plus the starlight floor. Writes into `out` and returns it.
   */
  function skyRadiance(view, elevation, azimuth, out = [0, 0, 0]) {
    const { width: W, height: Hh, data } = view;
    const l = elevation + view.dip;
    const v = l >= 0 ? 0.5 + 0.5 * Math.sqrt(Math.min(1, l / view.rangeUp)) : 0.5 - 0.5 * Math.sqrt(Math.min(1, -l / view.rangeDown));
    const phi = Math.abs(((azimuth % TWO_PI) + 3 * PI) % TWO_PI - PI);    // fold to 0..pi
    const u = Math.sqrt(phi / PI);
    const fx = Math.min(W - 1, Math.max(0, u * W - 0.5)), fy = Math.min(Hh - 1, Math.max(0, v * Hh - 0.5));
    const x0 = Math.min(W - 2, fx | 0), y0 = Math.min(Hh - 2, fy | 0), ax = fx - x0, ay = fy - y0;
    const a = (y0 * W + x0) * 3, b = a + 3, c = a + W * 3, d = c + 3, floor = STARLIGHT_LUMINANCE / UNIT;
    for (let k = 0; k < 3; k++) {
      out[k] = (data[a + k] * (1 - ax) + data[b + k] * ax) * (1 - ay) + (data[c + k] * (1 - ax) + data[d + k] * ax) * ay + floor;
    }
    return out;
  }

  /**
   * Illuminance on an upward-facing plane from the sky only, scene units, RGB: the cosine integral of skyRadiance over the upper hemisphere
   * (midpoint rule, n x n). The sun disc is not in it.
   */
  function skyIrradiance(view, n = 96) {
    const sum = [0, 0, 0], out = [0, 0, 0];
    for (let i = 0; i < n; i++) {
      const e = (PI / 2) * (i + 0.5) / n, w = Math.sin(e) * Math.cos(e) * (PI / 2) / n;   // cos(zenith) dOmega = sinE cosE dE dphi
      for (let j = 0; j < n; j++) {
        skyRadiance(view, e, PI * (j + 0.5) / n, out);
        for (let k = 0; k < 3; k++) sum[k] += out[k] * w * (PI / n) * 2;                   // phi in [0, pi] twice (symmetry about the sun's meridian)
      }
    }
    return sum;
  }

  return {
    params: P, sunAt, buildSkyView, skyRadiance, skyIrradiance,
    transmittance: sunTransmittance, transmittanceDirect, multiScatterFactor: msF,
    buildMs: performance.now() - t0,   // measure
  };
}
