// RGB9E5 (Khronos EXT_texture_shared_exponent): three 9-bit mantissas share one 5-bit exponent in one 32-bit word, 4 B per texel for HDR light.
// Why here: the lightmap pages are stored in it (render/lightmap.js, the KTX2 writer in packages/engine/bin/lightmapFiles.mjs) and the native texture check builds
// its data with it; one codec so the three cannot disagree on a bit.
const N = 9, B = 15, EMAX = 31, MAXV = (2 ** N - 1) / 2 ** N * 2 ** (EMAX - B);

/** r, g, b (linear, any size) -> one packed word; values clamp to [0, MAXV], a non-finite one (NaN or an infinity from a bad sample) is 0 @param {number} r @param {number} g @param {number} b */
export function encodeRgb9e5(r, g, b) {
  // NaN passes Math.min / max through and would pack a garbage word; one bad texel is better dark than a random colour
  const c = (/** @type {number} */ v) => Number.isFinite(v) ? Math.min(Math.max(v, 0), MAXV) : 0;
  const [cr, cg, cb] = [c(r), c(g), c(b)], mx = Math.max(cr, cg, cb);
  let e = Math.max(-B - 1, Math.floor(Math.log2(mx || 1e-30))) + 1 + B;
  let denom = 2 ** (e - B - N);
  if (Math.floor(mx / denom + 0.5) === 2 ** N) { e++; denom *= 2; }
  const m = (/** @type {number} */ v) => Math.floor(v / denom + 0.5);
  return ((e << 27) | (m(cb) << 18) | (m(cg) << 9) | m(cr)) >>> 0;
}

/** One packed word -> [r, g, b] written into out (a 3-array, reused by loops) @param {number} w @param {number[] | Float32Array} [out] */
export function decodeRgb9e5(w, out = [0, 0, 0]) {
  const scale = 2 ** ((w >>> 27) - B - N);
  out[0] = (w & 511) * scale; out[1] = ((w >>> 9) & 511) * scale; out[2] = ((w >>> 18) & 511) * scale;
  return out;
}
