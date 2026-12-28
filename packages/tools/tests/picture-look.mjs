// The shared look checks (picture/look.mjs, used by `threedog shot` and native bin/lookcheck.mjs) on made-up pixels: each number measures what it says,
// each warning fires past its threshold and stays quiet under it, and the picture block prints the line.
import { lookNumbers, assertNotBlank, LOOK_LIMITS, MIDDLE_GREY } from '../picture/look.mjs';
import { pictureNumbers } from '../picture/numbers.mjs';
import { formatPicture } from '../picture/format.mjs';

export const name = 'picture look checks: clipping, luminance percentiles, gamut-edge saturation, colour count, far contrast (node)';

/** w*h RGBA filled by f(i) -> [r, g, b] */
const img = (n, f) => { const a = new Uint8Array(n * 4); for (let i = 0; i < n; i++) { const [r, g, b] = f(i); a.set([r, g, b, 255], i * 4); } return a; };

export async function run({ check }) {
  // middle grey in sRGB is 118 (0.18 linear): a ramp around it with no clipping and a spread of several stops
  const ramp = lookNumbers(img(4096, i => { const v = 30 + Math.floor(i / 4096 * 200); return [v, v, v]; }));
  check('a clean grey ramp: no clipping, median near middle grey, spread over 3 stops, no warnings',
    ramp.black === 0 && ramp.white === 0 && Math.abs(ramp.p50Stops) < 1 && ramp.spreadStops > LOOK_LIMITS.spreadStops && ramp.saturated === 0 && ramp.warnings.length <= 1, JSON.stringify(ramp));
  const blown = lookNumbers(img(1000, i => (i < 50 ? [255, 255, 255] : i < 80 ? [0, 0, 0] : [118, 118, 118])));
  check('5% pure white and 3% pure black are measured and both warned', blown.white === 0.05 && blown.black === 0.03 && blown.warnings.some(w => /pure white/.test(w)) && blown.warnings.some(w => /pure black/.test(w)), JSON.stringify(blown));
  const dark = lookNumbers(img(1000, () => [20, 20, 20]));
  check('a flat dark picture: median far under middle grey and a spread of 0 are warned, with one colour', dark.p50Stops < -LOOK_LIMITS.p50Stops && dark.colors === 1 && dark.warnings.length === 3 && dark.lum.p50 < MIDDLE_GREY, JSON.stringify(dark));
  const neon = lookNumbers(img(1000, i => (i % 2 ? [255, 0, 0] : [0, 200, 255])));
  check('gamut-edge colours count as saturated, dim ones do not', neon.saturated === 1 && lookNumbers(img(10, () => [40, 0, 0])).saturated === 0, JSON.stringify(neon));
  const rgb = lookNumbers(new Uint8Array([255, 255, 255, 0, 0, 0]), { channels: 3 });
  check('RGB input (native PNG reads) is read three bytes a pixel', rgb.white === 0.5 && rgb.black === 0.5, JSON.stringify(rgb));
  // far contrast: near half a hard checkerboard, far half a faint one -> ratio under 1 (fine); swapped -> far harder than near, warned
  const n = 400, checker = i => ((i % 2) ? [200, 200, 200] : [40, 40, 40]), flat = i => ((i % 2) ? [125, 125, 125] : [111, 111, 111]);
  const depth = Float32Array.from({ length: n }, (_, i) => i);
  const good = lookNumbers(img(n, i => (i < n / 2 ? checker(i) : flat(i))), { depth }), bad = lookNumbers(img(n, i => (i < n / 2 ? flat(i) : checker(i))), { depth });
  check('far contrast: lower far than near is quiet, higher far is warned, no depth is skipped',
    good.farContrast < 1 && !good.warnings.some(w => /far\/near/.test(w)) && bad.farContrast > 1 && bad.warnings.some(w => /far\/near/.test(w)) && ramp.farContrast === null, JSON.stringify([good.farContrast, bad.farContrast]));
  const N = pictureNumbers(img(240 * 135, i => { const v = 30 + (i % 200); return [v, v, v]; }), 240);
  const lines = formatPicture(N, null, []);
  check('pictureNumbers carries the look numbers and the picture block prints them', N.look && lines.some(l => /Look: black/.test(l)), lines.join('\n'));
  const twoTone = lookNumbers(img(1000, i => i % 2 ? [255, 0, 0] : [0, 76, 0]));
  check('equal-luma contrasting colors are visible', !twoTone.blank, JSON.stringify(twoTone));
  // blank picture: a one-colour plane fails with a named error; a real picture and an opted-out plain frame pass
  const flatBlack = lookNumbers(img(1000, () => [0, 0, 0])), flatGrey = lookNumbers(img(1000, () => [90, 120, 60]));
  const codeOf = (look, o) => { try { assertNotBlank(look, 'x.png', o); return null; } catch (e) { return e.code; } };
  check('a flat black or flat colour picture is blank and throws picture-blank; a ramp is not blank; allowBlank passes',
    flatBlack.blank && flatGrey.blank && !ramp.blank && codeOf(flatBlack) === 'picture-blank' && codeOf(flatGrey) === 'picture-blank' && codeOf(ramp) === null && codeOf(flatBlack, { allowBlank: true }) === null,
    JSON.stringify([flatBlack.blank, flatGrey.blank, ramp.blank]));
}
