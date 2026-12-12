// Ceiling blotchiness: the one algorithm shared by inspect gi and native gi-room-check (which measures the same number on a path-traced reference); plain arrays,
// no renderer.
// For each ceiling pixel (normal facing down): the residual of a least-squares quadric fit (a + bu + cv + du² + euv + fv²) over the pixels within H metres of it in
// the WORLD on the same plane (u, v = world x, z offsets / H), divided by the neighbourhood mean; the result is the mean over all such pixels.
// Why world units and not a fixed screen window: the same ceiling seen from below and at a grazing angle must give the same number. A 5x5 screen window covers 0.1 m
// of ceiling from below and metres of it at a grazing angle, where the light's own falloff curvature (not a blotch) grows past the fit and one ceiling read 0.226
// from the side against 0.026 from below. Where the pixels are too coarse to resolve H (the footprint of one pixel on the ceiling, in either screen direction, over
// H / 2) the pixel is rejected, not measured: the result carries how many (rejected, coverage) so a reader sees how much of the ceiling the number speaks for.
// Why a quadric fit and not the neighbourhood mean: correct indirect light on a flat ceiling is smooth but not flat (it darkens away from the window, a falloff
// with curvature), and the deviation from the mean is that curvature.
// The faults of a probe read (trilinear kinks, visibility cut-offs, Chebyshev leaks) are not smooth, so a quadric cannot fit them away and they stay in the residual.
// Same plane = also facing down (normal y not more than 0.05 above this pixel's) and at the same height (within 0.05 m); the sides of walls and beams are not
// neighbours (their difference from the ceiling is geometry, not a blotch).
// img, N and P are W x H RGBA float frames (img linear radiance, N world normal, P world position; N alpha < 0.5 = nothing drawn there).

/** Luminance (Rec. 709) of a linear RGBA frame from component i on; inspect gi uses it too @param {ArrayLike<number>} a @param {number} i */
export const lum = (a, i) => 0.2126 * a[i] + 0.7152 * a[i + 1] + 0.0722 * a[i + 2];
/** The fit's radius on the ceiling, metres: a fixed length (not the probe spacing or the quality tier: the same measure for every tier), under the 0.45 m a probe cell's kink repeats at */
const BLOTCH_H = 0.3;
const MIN_NEIGHBOURS = 12;   // 6 unknowns, so at least 12 neighbours before fitting

/** The 6x6 normal equations by Gaussian elimination (partial pivoting); returns the constant a (the fit's value at this pixel), NaN when degenerate (neighbours on a line) */
function fitAtCentre(A, b) {
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < 6; c++) {
    let p = c;
    for (let r = c + 1; r < 6; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    if (Math.abs(M[c][c]) < 1e-9) return NaN;
    for (let r = 0; r < 6; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k <= 6; k++) M[r][k] -= f * M[c][k]; }
  }
  return M[0][6] / M[0][0];
}

/**
 * @param {ArrayLike<number>} img @param {ArrayLike<number>} N @param {ArrayLike<number>} P @param {number} W @param {number} H @param {number} [step] measure every step-th pixel
 *   each way (default 1); a fine frame (4 cm pixels) does not need every pixel as a centre, and the neighbours are thinned to about 13 x 13 per fit the same way (cost)
 * @returns {{ value: number, pixels: number, rejected: number, coverage: number }} value = the mean residual over the `pixels` measured ceiling pixels (NaN when none);
 *   rejected = ceiling pixels not measured (a pixel footprint over BLOTCH_H / 2, or too few neighbours); coverage = pixels / (pixels + rejected)
 */
export function ceilingBlotch(img, N, P, W, H, step = 1) {
  let sum = 0, count = 0, rejected = 0;
  const h = BLOTCH_H;
  /** Pixel k is on pixel i's plane: drawn, facing down no more than 0.05 above i, at i's height within 0.05 m */
  const samePlane = (i, k) => N[k + 3] >= 0.5 && N[k + 1] <= 0.95 * N[i + 1] + 0.05 && Math.abs(P[k + 1] - P[i + 1]) <= 0.05;
  /** World distance from pixel i to the pixel at (x, y), -1 when that one is not on i's plane */
  const stepTo = (i, x, y) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return -1;
    const k = (y * W + x) * 4;
    if (!samePlane(i, k)) return -1;
    return Math.hypot(P[k] - P[i], P[k + 2] - P[i + 2]);
  };
  for (let y = 0; y < H; y += step) for (let x = 0; x < W; x += step) {
    const i = (y * W + x) * 4;
    if (N[i + 3] < 0.5 || N[i + 1] > -0.7) continue;
    // the pixel's footprint on the ceiling along each screen axis (the neighbour on the other side when one side is not this plane)
    let sx = stepTo(i, x + 1, y), sy = stepTo(i, x, y + 1);
    if (sx < 0) sx = stepTo(i, x - 1, y);
    if (sy < 0) sy = stepTo(i, x, y - 1);
    if (sx < 0 || sy < 0 || Math.max(sx, sy) > h / 2) { rejected++; continue; }
    // the screen window that holds the world disc of radius h: h / step pixels each way (steps differ per axis when the view is oblique)
    const rx = Math.ceil(h / Math.max(sx, 1e-4)), ry = Math.ceil(h / Math.max(sy, 1e-4));
    const qx = Math.ceil(rx / 6), qy = Math.ceil(ry / 6);   // neighbour step: about 6 each way of the centre
    const A = Array.from({ length: 6 }, () => [0, 0, 0, 0, 0, 0]), b = [0, 0, 0, 0, 0, 0];
    let s = 0, n = 0;
    for (let yy = Math.max(0, y - ry); yy <= Math.min(H - 1, y + ry); yy += qy) for (let xx = Math.max(0, x - rx); xx <= Math.min(W - 1, x + rx); xx += qx) {
      const k = (yy * W + xx) * 4;
      if (!samePlane(i, k)) continue;
      const u = (P[k] - P[i]) / h, v = (P[k + 2] - P[i + 2]) / h;
      if (u * u + v * v > 1) continue;
      const l = lum(img, k), q = [1, u, v, u * u, u * v, v * v];
      for (let a = 0; a < 6; a++) { b[a] += q[a] * l; for (let d = 0; d < 6; d++) A[a][d] += q[a] * q[d]; }
      s += l; n++;
    }
    if (n < MIN_NEIGHBOURS || s <= 0) { rejected++; continue; }
    const fit = fitAtCentre(A, b);
    if (!Number.isFinite(fit)) { rejected++; continue; }
    sum += Math.abs(lum(img, i) - fit) / (s / n); count++;
  }
  return { value: count ? sum / count : NaN, pixels: count, rejected, coverage: count + rejected ? count / (count + rejected) : 0 };
}
