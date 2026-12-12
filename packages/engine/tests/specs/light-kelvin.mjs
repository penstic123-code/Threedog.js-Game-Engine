// units.kelvin (render/units.js): black-body colour temperature -> linear sRGB with luminance 1, checked in Node against the CIE 1931 Planckian locus.
// Two independent references: (1) the tabulated chromaticities of the locus (Wyszecki & Stiles, "Color Science" table of the Planckian locus, as printed in
// Wikipedia "Planckian locus"): 2000 K (0.5267, 0.4133), 2700 K (0.4599, 0.4106), 4000 K (0.3805, 0.3768), 6500 K (0.3135, 0.3237);
// (2) Planck's law integrated against Wyman, Sloan & Shirley 2013's multi-lobe fit of the CIE 1931 2-degree observer (JCGT 2(2)), which also covers 1850 K,
// a candle flame, where no table value is at hand. Tolerance 0.002 in x and y against the table, 0.005 against the fitted observer (design docs/plans/2026-12-08-showcase-inn-design.md, step S3).
import { kelvin } from '../../render/units.js';

const url = '/tests/threads/';
const TOL = 0.002;        // against the CIE table
const TOL_FIT = 0.005;    // against the integral: Wyman's lobes are themselves off by up to ~0.004 in y at the red end (2000 K: 0.5242 vs the table's 0.5267)

/** Planck spectral radiance at wavelength nm and temperature K (second radiation constant c2 = 1.4388e-2 m K; the constant factor cancels in xy) */
const planck = (nm, K) => { const l = nm * 1e-9; return 1 / (l ** 5 * (Math.exp(1.4388e-2 / (l * K)) - 1)); };
const lobe = (l, mu, s1, s2) => Math.exp(-0.5 * ((l - mu) / (l < mu ? s1 : s2)) ** 2);
const cmf = l => [
  1.056 * lobe(l, 599.8, 37.9, 31.0) + 0.362 * lobe(l, 442.0, 16.0, 26.7) - 0.065 * lobe(l, 501.1, 20.4, 26.2),
  0.821 * lobe(l, 568.8, 46.9, 40.5) + 0.286 * lobe(l, 530.9, 16.3, 31.1),
  1.217 * lobe(l, 437.0, 11.8, 36.0) + 0.681 * lobe(l, 459.0, 26.0, 13.8),
];
function integratedXY(K) {
  let X = 0, Y = 0, Z = 0;
  for (let l = 360; l <= 830; l++) { const p = planck(l, K), [a, b, c] = cmf(l); X += p * a; Y += p * b; Z += p * c; }
  return [X / (X + Y + Z), Y / (X + Y + Z)];
}
/** Chromaticity and luminance of a linear sRGB triple (the inverse of what kelvin() does) */
function xyY([r, g, b]) {
  const X = 0.4124564 * r + 0.3575761 * g + 0.1804375 * b, Y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b, Z = 0.0193339 * r + 0.1191920 * g + 0.9503041 * b;
  return [X / (X + Y + Z), Y / (X + Y + Z), Y];
}

export const specs = [{
  name: '[guard] units.kelvin: 黑体色温的色度对 CIE 轨迹表和 Planck 积分（表值 2000/2700/4000/6500 K 在 0.002 内，积分 1850 K 起在 0.005 内），亮度归一为 1',
  url,
  async run({ check }) {
    const table = { 2000: [0.5267, 0.4133], 2700: [0.4599, 0.4106], 4000: [0.3805, 0.3768], 6500: [0.3135, 0.3237] };
    for (const [K, [x, y]] of Object.entries(table)) {
      const [gx, gy] = xyY(kelvin(+K));
      check(`${K} K: xy (${gx.toFixed(4)}, ${gy.toFixed(4)}) within ${TOL} of the CIE table (${x}, ${y})`, Math.abs(gx - x) < TOL && Math.abs(gy - y) < TOL);
    }
    for (const K of [1850, 2000, 2700, 4000, 6500]) {
      const [gx, gy] = xyY(kelvin(K)), [wx, wy] = integratedXY(K);
      check(`${K} K: xy (${gx.toFixed(4)}, ${gy.toFixed(4)}) within ${TOL_FIT} of Planck integrated over the CIE observer (${wx.toFixed(4)}, ${wy.toFixed(4)})`, Math.abs(gx - wx) < TOL_FIT && Math.abs(gy - wy) < TOL_FIT);
    }
    for (const K of [1850, 2000, 2700, 6500, 20000]) check(`${K} K: luminance is 1`, Math.abs(xyY(kelvin(K))[2] - 1) < 1e-3, String(xyY(kelvin(K))[2]));
    const [r18, , b18] = kelvin(1850), [r65, , b65] = kelvin(6500);
    check('a flame (1850 K) is red-heavy, daylight (6500 K) is nearly neutral', r18 > 2.5 * b18 && Math.abs(r65 - b65) < 0.15, `${r18 / b18} ${r65 / b65}`);
    let thrown = 0; for (const K of [1000, 30000, NaN]) try { kelvin(K); } catch (e) { if (e instanceof RangeError) thrown++; }
    check('outside 1667-25000 K (or not a number) it throws RangeError instead of extrapolating the fit', thrown === 3);
  },
}];
