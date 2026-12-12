// The texel-side work of a lightmap bake that needs no GPU and no three.js: the uv-space G-buffer (which surface point each texel stands for), invalid texels,
// dilation, seam stitching and the guided a-trous denoise. Typed arrays in, typed arrays out, so each step is tested against a plain number (lightmap-bake-check.mjs).
// Layout of a page: size x size texels, row 0 = v 0 (the same rows the page files hold, see render/lightmapFormat.js); rgb = 3 floats per texel.
// A G-buffer is two float4 per texel (what tsl_ptTexel reads): [surface position, valid 0|1], [geometric normal, chart id].

/** Halton sequence value i (1-based) in the given base: the per-pass jitter of the texel sample point (design 3.4) */
export function halton(i, base) {
  let f = 1, r = 0;
  for (; i > 0; i = Math.floor(i / base)) { f /= base; r += f * (i % base); }
  return r;
}

/** Barycentric weights of point q in triangle (a, b, c), 2D */
function bary(qx, qy, ax, ay, bx, by, cx, cy) {
  const d = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
  const w0 = ((by - cy) * (qx - cx) + (cx - bx) * (qy - cy)) / d, w1 = ((cy - ay) * (qx - cx) + (ax - cx) * (qy - cy)) / d;
  return [w0, w1, 1 - w0 - w1];
}
/** The point of the triangle nearest to q: its barycentric weights and the distance. A point inside is its own nearest (distance 0) */
function nearestInTriangle(qx, qy, ax, ay, bx, by, cx, cy) {
  const w = bary(qx, qy, ax, ay, bx, by, cx, cy);
  if (w[0] >= 0 && w[1] >= 0 && w[2] >= 0) return { w, d: 0 };
  let best = null;
  for (const [sx, sy, ex, ey] of [[ax, ay, bx, by], [bx, by, cx, cy], [cx, cy, ax, ay]]) {
    const dx = ex - sx, dy = ey - sy, t = Math.max(0, Math.min(1, ((qx - sx) * dx + (qy - sy) * dy) / (dx * dx + dy * dy || 1)));
    const px = sx + dx * t, py = sy + dy * t, d = Math.hypot(qx - px, qy - py);
    if (!best || d < best.d) best = { w: bary(px, py, ax, ay, bx, by, cx, cy), d };
  }
  return best;
}

/**
 * Draw triangles into texel space: for every texel the nearest triangle (by the texel centre) that covers any of its square, and the surface point under a sample
 * position inside that texel, jittered by (jx, jy) in [0,1) and pulled to the nearest point of the triangle when the jittered position falls outside it (a chart edge texel).
 * @param {{ uv: ArrayLike<number>, pos: ArrayLike<number>, normal: ArrayLike<number>, chart: number }[]} tris uv in texels of the page (3 x 2), pos = world corners (3 x 3)
 * @param {number} size @param {number} jx @param {number} jy @param {number} inset share of the way to the triangle's centroid every sample is moved
 * @returns {Float32Array} the G-buffer
 */
export function rasterTexels(tris, size, jx = 0.5, jy = 0.5, inset = 0.05) {
  const g = new Float32Array(size * size * 8), best = new Float32Array(size * size).fill(Infinity);
  for (const t of tris) {
    const [ax, ay, bx, by, cx, cy] = t.uv;
    if (Math.abs((bx - ax) * (cy - ay) - (cx - ax) * (by - ay)) < 1e-9) continue;   // a triangle with no area in uv covers nothing
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx)) - 1), x1 = Math.min(size - 1, Math.ceil(Math.max(ax, bx, cx)) + 1);
    const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy)) - 1), y1 = Math.min(size - 1, Math.ceil(Math.max(ay, by, cy)) + 1);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const i = y * size + x;
      const c = nearestInTriangle(x + 0.5, y + 0.5, ax, ay, bx, by, cx, cy);
      if (c.d > Math.SQRT1_2 || c.d >= best[i]) continue;   // the texel's square must touch the triangle (centre within half a diagonal)
      best[i] = c.d;
      // a sample on a chart edge is a point on the model's edge: a ray from there would start in the neighbouring wall. Moving every sample `inset` of the way to the centroid keeps it off the edge
      const w = nearestInTriangle(x + jx, y + jy, ax, ay, bx, by, cx, cy).w, s = w.map(v => v * (1 - inset) + inset / 3);
      for (let k = 0; k < 3; k++) g[i * 8 + k] = t.pos[k] * s[0] + t.pos[3 + k] * s[1] + t.pos[6 + k] * s[2];
      g[i * 8 + 3] = 1;
      g[i * 8 + 4] = t.normal[0]; g[i * 8 + 5] = t.normal[1]; g[i * 8 + 6] = t.normal[2]; g[i * 8 + 7] = t.chart;
    }
  }
  return g;
}

/**
 * The rectangle that holds every valid texel of a G-buffer, grown by `pad` texels and kept inside the page: { x0, y0, x1, y1 } (inclusive), or null when no texel is valid.
 * Why: a page is packed from one corner and often mostly empty, and the clean-up passes change nothing far from a valid texel (the a-trous filter only touches valid
 * texels, dilation reaches `rings` texels out), so they scan this rectangle instead of the whole page; the result is the same to the bit.
 * @param {Float32Array} g @param {number} size @param {number} [pad]
 */
export function validBounds(g, size, pad = 0) {
  let x0 = size, y0 = size, x1 = -1, y1 = -1;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (g[(y * size + x) * 8 + 3] > 0.5) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; y1 = y; }
  if (x1 < 0) return null;
  return { x0: Math.max(0, x0 - pad), y0: Math.max(0, y0 - pad), x1: Math.min(size - 1, x1 + pad), y1: Math.min(size - 1, y1 + pad) };
}
const WHOLE = (/** @type {number} */ size) => ({ x0: 0, y0: 0, x1: size - 1, y1: size - 1 });

/**
 * Texels whose rays mostly met back faces lie inside a solid: they carry no light of their own (dilation fills them). Marks them invalid in the G-buffer.
 * @param {Float32Array} g @param {Float32Array} back share of first segments that met a back face, per texel @param {number} tolerance
 * @returns {number} how many valid texels were turned invalid
 */
export function dropBackfacing(g, back, tolerance = 0.1) {
  let n = 0;
  for (let i = 0; i < back.length; i++) if (g[i * 8 + 3] > 0.5 && back[i] > tolerance) { g[i * 8 + 3] = 0; n++; }
  return n;
}

/**
 * Fill the texels that hold no light (padding, invalid) from the valid ones: `rings` rounds, each giving an empty texel next to a valid one the mean of its valid
 * neighbours (those of its own chart first). A bilinear read at a chart's edge then never mixes in black.
 * @param {Float32Array} rgb @param {Uint8Array} valid 1 = holds light; updated in place as texels are filled @param {Float32Array} chart chart id per texel (changed in place: a filled texel takes the chart it was filled from) @param {number} size @param {number} rings
 */
export function dilate(rgb, valid, chart, size, rings = 8, box = WHOLE(size)) {
  // ring r fills texels at most r + 1 from a texel valid at the start, so the caller's box (the valid texels grown by `rings`) holds every texel this can change
  for (let r = 0; r < rings; r++) {
    const fill = [];
    for (let y = box.y0; y <= box.y1; y++) for (let x = box.x0; x <= box.x1; x++) {
      const i = y * size + x;
      if (valid[i]) continue;
      // the chart most of the valid neighbours belong to wins, and only its texels are averaged: a gutter between two charts does not blend them
      const votes = new Map();
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if ((!dx && !dy) || nx < 0 || ny < 0 || nx >= size || ny >= size || !valid[ny * size + nx]) continue;
        const c = chart[ny * size + nx]; votes.set(c, (votes.get(c) ?? 0) + 1);
      }
      if (!votes.size) continue;
      const win = [...votes].sort((p, q) => q[1] - p[1] || p[0] - q[0])[0][0], s = [0, 0, 0];
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy, j = ny * size + nx;
        if ((!dx && !dy) || nx < 0 || ny < 0 || nx >= size || ny >= size || !valid[j] || chart[j] !== win) continue;
        for (let c = 0; c < 3; c++) s[c] += rgb[j * 3 + c];
      }
      const n = votes.get(win);
      fill.push(i, win, s[0] / n, s[1] / n, s[2] / n);
    }
    if (!fill.length) break;
    for (let k = 0; k < fill.length; k += 5) { const i = fill[k]; chart[i] = fill[k + 1]; for (let c = 0; c < 3; c++) rgb[i * 3 + c] = fill[k + 2 + c]; valid[i] = 1; }
  }
}

/**
 * Edge-aware a-trous wavelet filter guided by the geometry (Dammertz et al. 2010, with the guides of a texel's own surface instead of a G-buffer from a camera):
 * every round averages a 5x5 neighbourhood of stride 2^round with weights from the distance in space, the normal, and the chart (a texel never takes light from another chart).
 * @param {Float32Array} rgb filtered in place @param {Float32Array} g G-buffer @param {number} size @param {{ rounds?: number, texelWorld: number }} o texelWorld: metres per texel
 */
export function atrous(rgb, g, size, { rounds = 2, texelWorld, box = WHOLE(size) }) {
  // 2 rounds (reach 6 texels): the guides are geometry only, so the filter cannot tell noise from a real light gradient and every extra round flattens the gradient.
  // Measured on the box room at 512 spp against an 8192 spp bake (floor / ceiling / wall regions, mean bias, per-texel rms error): raw 0.98-1.03 / 0.5-0.7; 2 rounds 0.97-1.02 / 0.16-0.27;
  // 3 rounds up to +6 %; 5 rounds up to +30 % (the far floor) and -17 % (the wall by the window)
  const K = [1 / 16, 4 / 16, 6 / 16, 4 / 16, 1 / 16];
  // only valid texels change and `box` holds them all (validBounds); both buffers start as the page, so a texel outside the box keeps its value whichever buffer ends up holding the result
  let src = rgb, dst = rgb.slice();
  for (let r = 0; r < rounds; r++) {
    const step = 1 << r, sigma2 = (texelWorld * step * 1.5) ** 2;
    for (let y = box.y0; y <= box.y1; y++) for (let x = box.x0; x <= box.x1; x++) {
      const i = y * size + x;
      if (g[i * 8 + 3] < 0.5) { for (let c = 0; c < 3; c++) dst[i * 3 + c] = src[i * 3 + c]; continue; }
      const acc = [0, 0, 0]; let wsum = 0;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const nx = x + dx * step, ny = y + dy * step;
        if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
        const j = ny * size + nx;
        if (g[j * 8 + 3] < 0.5 || g[j * 8 + 7] !== g[i * 8 + 7]) continue;
        const nd = g[i * 8 + 4] * g[j * 8 + 4] + g[i * 8 + 5] * g[j * 8 + 5] + g[i * 8 + 6] * g[j * 8 + 6];
        const d2 = (g[i * 8] - g[j * 8]) ** 2 + (g[i * 8 + 1] - g[j * 8 + 1]) ** 2 + (g[i * 8 + 2] - g[j * 8 + 2]) ** 2;
        const w = K[dx + 2] * K[dy + 2] * Math.max(0, nd) ** 32 * Math.exp(-d2 / sigma2);
        if (w <= 0) continue;
        wsum += w; for (let c = 0; c < 3; c++) acc[c] += w * src[j * 3 + c];
      }
      for (let c = 0; c < 3; c++) dst[i * 3 + c] = wsum > 0 ? acc[c] / wsum : src[i * 3 + c];
    }
    [src, dst] = [dst, src];
  }
  if (src !== rgb) rgb.set(src);
}

// ---- seams ----

/**
 * Pairs of edges that are one edge in 3D but two in uv: the cut a chart boundary leaves, where the two sides' bilinear reads must agree. Positions are compared on a
 * grid of `weld`, so vertices the unwrap split (same place, different uv) are found again. Only smooth joins count (the two triangles' normals within 35 degrees):
 * a hard edge, like a box corner, is a real change of light, and stitching it would pull the bright side into the dark one (a wall of a closed room next to its outer face).
 * @param {ArrayLike<number>} positions xyz per vertex @param {ArrayLike<number>} index triangles @param {ArrayLike<number>} uv uv1 per vertex (2 floats)
 * @returns {number[][]} [ua0, va0, ua1, va1, ub0, vb0, ub1, vb1] in the uv1 space of the geometry
 */
export function findSeams(positions, index, uv, { weld = 1e-4, minDot = Math.cos(Math.PI * 35 / 180) } = {}) {
  const faceNormals = new Map();
  const q = v => `${Math.round(positions[v * 3] / weld)},${Math.round(positions[v * 3 + 1] / weld)},${Math.round(positions[v * 3 + 2] / weld)}`;
  const edges = new Map(), P = v => [positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]];
  for (let t = 0; t < index.length; t += 3) {
    const [p0, p1, p2] = [0, 1, 2].map(k => P(index[t + k])), e1 = p1.map((v, i) => v - p0[i]), e2 = p2.map((v, i) => v - p0[i]);
    const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]], len = Math.hypot(...n) || 1;
    faceNormals.set(t, n.map(v => v / len));
  }
  for (let t = 0; t < index.length; t += 3) for (let k = 0; k < 3; k++) {
    const a = index[t + k], b = index[t + (k + 1) % 3], qa = q(a), qb = q(b);
    if (qa === qb) continue;
    const key = qa < qb ? `${qa}|${qb}` : `${qb}|${qa}`, flip = qa > qb;   // store both ends in the order of the sorted key
    const e = flip ? [uv[b * 2], uv[b * 2 + 1], uv[a * 2], uv[a * 2 + 1]] : [uv[a * 2], uv[a * 2 + 1], uv[b * 2], uv[b * 2 + 1]];
    e.normal = faceNormals.get(t);
    (edges.get(key) ?? edges.set(key, []).get(key)).push(e);
  }
  const seams = [], same = (e, f) => Math.hypot(e[0] - f[0], e[1] - f[1]) < 1e-6 && Math.hypot(e[2] - f[2], e[3] - f[3]) < 1e-6;
  for (const list of edges.values()) {
    for (let i = 1; i < list.length; i++) {
      const d = list[0].normal[0] * list[i].normal[0] + list[0].normal[1] * list[i].normal[1] + list[0].normal[2] * list[i].normal[2];
      if (d >= minDot && !same(list[0], list[i])) { seams.push([...list[0], ...list[i]]); break; }
    }
  }
  return seams;
}

/** Bilinear read of an rgb page at texel-space position (u, v) (texel centres at +0.5) into out; returns the four texel indices and weights for the caller's update */
function taps(size, u, v) {
  const x = u - 0.5, y = v - 0.5, x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0, out = [];
  for (const [dx, dy, w] of [[0, 0, (1 - fx) * (1 - fy)], [1, 0, fx * (1 - fy)], [0, 1, (1 - fx) * fy], [1, 1, fx * fy]]) {
    const px = Math.min(size - 1, Math.max(0, x0 + dx)), py = Math.min(size - 1, Math.max(0, y0 + dy));
    if (w > 1e-6) out.push([py * size + px, w]);
  }
  return out;
}
const read = (rgb, t, c) => t.reduce((a, [i, w]) => a + rgb[i * 3 + c] * w, 0);

/** The same read at mip 1 (the page box-averaged to half size, then bilinear): still a weighted sum of full-size texels, so it can be a constraint too */
function tapsMip1(size, u, v) {
  const out = [];
  for (const [j, w] of taps(size / 2, u / 2, v / 2)) { const x = j % (size / 2), y = (j - x) / (size / 2); for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) out.push([(2 * y + dy) * size + 2 * x + dx, w / 4]); }
  return out;
}

/**
 * Make the two sides of every seam read the same value: at `samples` points along each edge pair the bilinear reads of both sides (at full size and at mip 1, which
 * the low quality levels sample) are equalised by moving only the texels each read touches. Each pair is one linear equation (read a - read b = 0) and a sweep projects the
 * page onto each in turn (Kaczmarz, the iterative least-squares solve; `sweeps` rounds), as Unity's seam stitching does for the same reason.
 * @param {Float32Array} rgb page, changed in place @param {number} size @param {number[][]} seams edge pairs in texel space of this page (findSeams, scaled to the instance's rectangle)
 */
export function stitchSeams(rgb, size, seams, { samples = 8, sweeps = 300 } = {}) {
  const rows = [];   // each row: texel -> coefficient of (read a - read b)
  const add = (a, b) => { const m = new Map(); for (const [i, w] of a) m.set(i, (m.get(i) ?? 0) + w); for (const [i, w] of b) m.set(i, (m.get(i) ?? 0) - w); const g = [...m].filter(([, w]) => Math.abs(w) > 1e-9); const n = g.reduce((x, [, w]) => x + w * w, 0); if (n > 1e-9) rows.push({ g, n }); };
  for (const s of seams) for (let k = 0; k < samples; k++) {
    const t = (k + 0.5) / samples, ua = s[0] + (s[2] - s[0]) * t, va = s[1] + (s[3] - s[1]) * t, ub = s[4] + (s[6] - s[4]) * t, vb = s[5] + (s[7] - s[5]) * t;
    add(taps(size, ua, va), taps(size, ub, vb));
    if (size >= 8) add(tapsMip1(size, ua, va), tapsMip1(size, ub, vb));
  }
  for (let sweep = 0; sweep < sweeps; sweep++) for (const { g, n } of rows) for (let c = 0; c < 3; c++) {
    let r = 0; for (const [i, w] of g) r += w * rgb[i * 3 + c];
    const f = r / n; for (const [i, w] of g) rgb[i * 3 + c] -= f * w;
  }
}

/** The largest step in the page's bilinear reads across the seams, as a fraction of the mean of the two sides: the number the seam check reports */
export function seamStep(rgb, size, seams, samples = 8) {
  let worst = 0;
  for (const s of seams) for (let k = 0; k < samples; k++) {
    const t = (k + 0.5) / samples, a = taps(size, s[0] + (s[2] - s[0]) * t, s[1] + (s[3] - s[1]) * t), b = taps(size, s[4] + (s[6] - s[4]) * t, s[5] + (s[7] - s[5]) * t);
    const la = read(rgb, a, 0) + read(rgb, a, 1) + read(rgb, a, 2), lb = read(rgb, b, 0) + read(rgb, b, 1) + read(rgb, b, 2), m = (la + lb) / 2;
    if (m > 1e-9) worst = Math.max(worst, Math.abs(la - lb) / m);
  }
  return worst;
}
