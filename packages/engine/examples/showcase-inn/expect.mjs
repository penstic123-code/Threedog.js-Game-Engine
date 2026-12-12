// What the light should read at each of the inn's readouts M1-M9 (design docs/plans/2026-12-08-showcase-inn-design.md 4.3), computed in Node from physics and the scene's own declarations,
// never from a rendered picture: the sun and sky from the engine's CPU atmosphere (modules/sky/atmosphere.js, the same functions the GPU table is built from), the lamps from lamp-table.js,
// the fog from the numbers main.js gives fog(). Nothing here is tuned to make a renderer pass: a formula either describes the light or it is wrong, and the table says which.
// Only ratios and orders are compared downstream (exposure cancels); absolute radiance is reported, not gated.
import { createAtmosphere } from '../../modules/sky/atmosphere.js';
import { kelvin } from '../../render/units.js';
import { LAMPS } from './lamp-table.js';
import { FAR, TIMES } from './views.js';

/** fog() as main.js declares it: extinction per metre at the ground and its fall-off with height (1/m). Koschmieder visibility 3.912 / density = about 2 km. */
export const FOG = { density: 0.00196, falloff: 0.004 };

// ---- the formulas (each with a hand example in tests/inn-expect.mjs)

/** M3: illuminance on a surface from a point source: E = I cos(theta) / d^2 (I in any unit of intensity; ratios between two points cancel it) */
export const inverseSquare = (I, d, cosTheta = 1) => I * Math.max(0, cosTheta) / (d * d);

/** Transmittance through a medium of extinction sigma over a path of length l: T = exp(-sigma l) (Beer-Lambert) */
export const beer = (sigma, l) => Math.exp(-sigma * l);

/**
 * M7: transmittance of the height-fogged air along a straight path from height h0 to h1 over distance d: sigma(h) = density * exp(-falloff * h), integrated along the path (closed form:
 * sigma is exponential in the path parameter, so the optical depth is density * d * (e^{-k h0} - e^{-k h1}) / (k (h1 - h0)); level path: density * e^{-k h} * d).
 */
export function fogTransmittance(d, h0, h1, { density, falloff } = FOG) {
  const dh = h1 - h0, tau = Math.abs(dh) < 1e-9 ? density * Math.exp(-falloff * h0) * d : density * d * (Math.exp(-falloff * h0) - Math.exp(-falloff * h1)) / (falloff * dh);
  return Math.exp(-tau);
}

/** M7: aerial perspective, L(d) = L0 T + Linf (1 - T) (Koschmieder): a surface of radiance L0 seen through air of transmittance T against a horizon of radiance Linf */
export const aerial = (L0, Linf, T) => L0 * T + Linf * (1 - T);

/** M9: unpolarised Fresnel reflectance of a dielectric of index n at incidence angle theta (radians), exact (not Schlick) */
export function fresnel(theta, n = 1.5) {
  const ci = Math.cos(theta), st = Math.sin(theta) / n, ct = Math.sqrt(Math.max(0, 1 - st * st));
  const rs = ((ci - n * ct) / (ci + n * ct)) ** 2, rp = ((n * ci - ct) / (n * ci + ct)) ** 2;
  return (rs + rp) / 2;
}

/** Henyey-Greenstein phase function (per steradian) for scattering angle theta and anisotropy g */
export const henyeyGreenstein = (cosTheta, g) => (1 - g * g) / (4 * Math.PI * (1 + g * g - 2 * g * cosTheta) ** 1.5);

/** M8: single scattering in a light shaft, the radiance added along a path of length l through lit air: dL = sigma_s p(theta) E_sun l (path short against 1/sigma: no attenuation inside) */
export const shaftRadiance = (sigmaS, cosTheta, g, Esun, l) => sigmaS * henyeyGreenstein(cosTheta, g) * Esun * l;

/** M1: lit over shaded plaster of one material: (E_sun cos(theta) + E_sky,lit) / E_sky,shade, each E_sky the sky irradiance that place receives (skyOnSurface) */
export const sunShadeRatio = (Esun, cosTheta, EskyLit, EskyShade) => (Esun * Math.max(0, cosTheta) + EskyLit) / EskyShade;

/**
 * Sky irradiance (RGB, scene units) on a surface of normal `normal`: E = integral of L_sky(w) V(w) max(0, n.w) dw over the directions w the surface sees, L_sky from the CPU atmosphere
 * (`skyRadiance(elevation, azimuth from the sun)`, lightAt), V from `visible(w)` (the scene's rays). Why not V x the horizontal sky irradiance: at a low sun the sky near the horizon and
 * around the sun is several times brighter than overhead, so a wall gets 1.6 to 2.5 times what an even sky of the same horizontal irradiance would give it (golden hour, 8 degrees),
 * and how much depends on which way the wall faces. Cosine-weighted stratified samples (n x n), so E = pi x mean(L V). A direction below the horizon is no sky: it ends on the ground,
 * and the light the ground reflects is left out (the expected shade is a lower bound, so M1 from this formula is an upper bound).
 * @param {{ skyRadiance: (e: number, az: number) => number[] }} L @param {number[]} normal unit @param {number[]} sunDir unit, toward the sun @param {(d: number[]) => boolean} visible @param {number} [n]
 */
export function skyOnSurface(L, normal, sunDir, visible, n = 12) {
  const t1 = Math.abs(normal[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0], u = unit(cross(t1, normal)), w = cross(normal, u), sunAz = Math.atan2(sunDir[2], sunDir[0]), sum = [0, 0, 0];
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    const r = Math.sqrt((i + 0.5) / n), a = 2 * Math.PI * (j + 0.5) / n, x = r * Math.cos(a), y = r * Math.sin(a), z = Math.sqrt(1 - r * r);
    const d = [u[0] * x + w[0] * y + normal[0] * z, u[1] * x + w[1] * y + normal[1] * z, u[2] * x + w[2] * y + normal[2] * z];
    if (d[1] <= 0 || !visible(d)) continue;
    const c = L.skyRadiance(Math.asin(Math.min(1, d[1])), Math.atan2(d[2], d[0]) - sunAz);
    for (let k = 0; k < 3; k++) sum[k] += c[k];
  }
  return sum.map(v => Math.PI * v / (n * n));
}
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], unit = a => { const l = Math.hypot(...a); return a.map(v => v / l); };

// ---- the scene's own light

/** One atmosphere for the whole table: the transmittance and multiple-scattering tables depend on the planet only (about 0.3 s) */
let atm = null;
const atmosphere = () => atm ??= createAtmosphere();

/** The sun (direction toward it from a clock time's elevation, RGB irradiance on a plane facing it) and the sky's irradiance on an up-facing plane, from the CPU atmosphere. Scene units (render/units.js). */
export function lightAt(elevationDeg) {
  const el = elevationDeg * Math.PI / 180, a = atmosphere(), sun = a.sunAt(el), view = a.buildSkyView(el);
  return { elevation: el, sunRgb: sun.irradiance, sunY: sun.illuminance, sunHorizontal: sun.horizontal, skyRgb: a.skyIrradiance(view), skyRadiance: (e, az) => a.skyRadiance(view, e, az) };
}
const redOverBlue = c => c[0] / c[2], lum = c => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

/**
 * The expected value of each readout M1-M9 for the named time (views.js TIMES), as { value, basis }: the number the picture's ratio should show and what it comes from.
 * `geom` are the numbers only the scene's geometry knows, measured by the BVH rays of the inn gate (inputs, not outcomes): cosTheta of the sunlit wall to the sun, the sky irradiance
 * of the lit and of the shaded wall (skyOnSurface with the scene's visibility, RGB), the lamp's distances and angles, the path of each far layer, the angle of the glass.
 * @param {keyof typeof TIMES} time
 * @param {{ cosTheta?: number, skyLit?: number[], skyShade?: number[], lamp?: { name: string, p1: number[], n1: number[], p2: number[], n2: number[] }, layers?: Record<string, { d: number, h0: number, h1: number }>, glassIncidence?: number, shaft?: { cosTheta: number, g: number, sigmaS: number, l: number } }} geom
 */
export function expected(time, geom = {}) {
  const L = lightAt(TIMES[time].elevationDeg), out = {};
  if (geom.cosTheta !== undefined) out.M1 = { value: sunShadeRatio(L.sunY, geom.cosTheta, lum(geom.skyLit), lum(geom.skyShade)), basis: 'sun cos + sky over sky, CPU atmosphere radiance over the directions each wall sees (BVH rays); ground bounce left out' };
  // M2: colour of the lit wall (sun + sky) against the shaded wall (sky only), red over blue; a lamp's red over blue from its declared kelvin
  if (geom.cosTheta !== undefined) {
    const lit = L.sunRgb.map((s, i) => s * Math.max(0, geom.cosTheta) + geom.skyLit[i]), shade = geom.skyShade;
    out.M2 = { value: { litRB: redOverBlue(lit), shadeRB: redOverBlue(shade), lampRB: redOverBlue(kelvin(LAMPS.find(l => l.kind === 'oil').K)) }, basis: 'sun and sky irradiance colour from the CPU atmosphere; lamps from the declared kelvin (black body)' };
  }
  if (geom.lamp) {
    const l = LAMPS.find(x => x.name === geom.lamp.name), d = (p) => Math.hypot(p[0] - l.at[0], p[1] - l.at[1], p[2] - l.at[2]);
    const e = (p, n) => { const dd = d(p), v = [(l.at[0] - p[0]) / dd, (l.at[1] - p[1]) / dd, (l.at[2] - p[2]) / dd]; return inverseSquare(l.lm, dd, v[0] * n[0] + v[1] * n[1] + v[2] * n[2]); };
    out.M3 = { value: e(geom.lamp.p1, geom.lamp.n1) / e(geom.lamp.p2, geom.lamp.n2), basis: `E = I cos / d^2 of ${l.name}, point 1 over point 2` };
  }
  if (geom.layers) {
    const horizon = L.skyRadiance(0.02, Math.PI * 0.5), v = {};
    for (const [name, p] of Object.entries(geom.layers)) v[name] = fogTransmittance(p.d, p.h0, p.h1);
    out.M7 = { value: { transmittance: v, horizonRadiance: horizon }, basis: 'Koschmieder with the fog() density and height fall-off; layers at FAR.layers distances' };
  }
  if (geom.shaft) out.M8 = { value: shaftRadiance(geom.shaft.sigmaS, geom.shaft.cosTheta, geom.shaft.g, L.sunY, geom.shaft.l), basis: 'single scattering, Henyey-Greenstein' };
  if (geom.glassIncidence !== undefined) out.M9 = { value: fresnel(geom.glassIncidence, 1.5), basis: 'exact unpolarised Fresnel, IOR 1.5' };
  return out;
}

/** The distances the far_layers readout uses: the four facades' distance from the camera (views.js FAR) */
export const FAR_DISTANCES = Object.fromEntries(FAR.layers.map(l => [l.name, l.d]));

/** Which readouts have a physical formula (M1-M3, M7-M9) and which only an order or a ratio against the path tracer (M4, M5, M6): the gate prints "ref: path tracer" for the latter. */
export const BY_FORMULA = ['M1', 'M2', 'M3', 'M7', 'M8', 'M9'];
export const BY_REFERENCE = ['M4', 'M5', 'M6'];
