// frameFaults: isolated black pixels (an under-sampled reference) and non-finite values are found; a solid black block and a clean frame are not.
import { frameFaults } from '../lib/hdrFile.mjs';

export const name = 'hdrFile: frameFaults finds speckled and non-finite reference frames, leaves real black areas alone';

const frame = (w, h, f) => { const data = new Float32Array(w * h * 4); for (let i = 0; i < w * h; i++) { const v = f(i % w, (i / w) | 0); data.set([v, v, v, 1], i * 4); } return { width: w, height: h, data }; };

export async function run({ check }) {
  const clean = frameFaults(frame(32, 32, () => 0.5));
  check('clean frame: no faults', clean.nonFinite === 0 && clean.isolatedBlack === 0);
  const block = frameFaults(frame(32, 32, (x, y) => x < 16 && y < 16 ? 0 : 0.5));
  check('a black block (real unlit area) is not speckle', block.isolatedBlack === 0);
  const speckle = frameFaults(frame(32, 32, (x, y) => x % 5 === 2 && y % 5 === 2 ? 0 : 0.5));
  check('single black pixels in a lit frame: counted as isolated', speckle.isolatedBlack === 36);
  const nan = frameFaults(frame(8, 8, (x, y) => x === 3 && y === 3 ? NaN : 1));
  check('NaN is counted', nan.nonFinite === 1);
}
