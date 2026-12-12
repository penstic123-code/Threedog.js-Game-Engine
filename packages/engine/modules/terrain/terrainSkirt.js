// Skirts under a chunk's border edges: a vertical strip hanging down from every top-surface triangle edge that lies on the chunk border, facing out,
// with the edge's own normal, color and uv (so it reads as the ground going on). Why: a far chunk is coarser than its nearer neighbor (ChunkManager
// lod) and the two borders differ between the coarse grid points; the higher border's skirt covers the gap, from either side.
// Built where the chunk is built (worker, or the main thread for an edit), appended after every other vertex: [top, island side / bottom, skirts].
// t.solid (where collision stops) and t.skirt (the first skirt vertex) say so, so collision never sees a skirt and a draw part knows what it is.
// Pure computation, no three.js (runs in the Worker).

/**
 * How deep each skirt vertex hangs: down to the lowest full-grid height on the border within `reach` metres of it. Why that bound and not a fixed
 * depth: the neighbor's border, at any coarser or finer lod, is a polyline through full-grid points of that border, and the segment of it beside this
 * vertex has its ends within `reach` (this chunk's cell plus the neighbor's cell); a polyline never dips under its lowest vertex, so a skirt down to
 * the lowest of those points covers it on any slope. A fixed depth (two coarse cells) left cracks on slopes steeper than 2:1.
 * Island chunks (terrain({ shape })): where the border runs along the coast the coarse and fine outlines cut it at different places, so there the
 * skirt hangs on down to the island's underside (side depth, plus the bottom's depth at the rim), and the gap between the two cuts is closed too.
 * @param {any} t chunk arrays from buildChunk @param {{ CHUNK: number, CELL: number, RES: number, gridH: Function, cx: number, cz: number,
 *   reach: number, shape: any }} o reach: metres along the border a neighbor segment can span past a vertex (this chunk's cell plus the neighbor's);
 *   CELL, RES, gridH: the full-resolution grid and heights (with edits); shape: the outline (null without one)
 */
export function addSkirts(t, { CHUNK, CELL, RES, gridH, cx, cz, reach, shape }) {
  const P = t.pos, n = P.length / 3, top = t.top ?? n, eps = CHUNK * 1e-6;
  const solid = t.solid ?? n;
  // border k: 0 x = 0, 1 x = CHUNK, 2 z = 0, 3 z = CHUNK
  const on = (v, k) => Math.abs(P[v * 3 + (k < 2 ? 0 : 2)] - (k & 1 ? CHUNK : 0)) < eps;
  const edges = [];
  for (let v = 0; v < top; v += 3) for (let e = 0; e < 3; e++) {
    const a = v + e, b = v + (e + 1) % 3;
    for (let k = 0; k < 4; k++) if (on(a, k) && on(b, k)) { edges.push(a, b, k); break; }
  }
  // full-grid heights along each border line, `win` points past both chunk corners (a neighbor's segment can reach past the corner)
  const win = Math.ceil(reach / CELL), i0 = cx * RES, j0 = cz * RES, line = [];
  for (let k = 0; k < 4; k++) {
    const L = new Float64Array(RES + 1 + 2 * win);
    for (let s = -win; s <= RES + win; s++) L[s + win] = k < 2 ? gridH(i0 + (k & 1) * RES, j0 + s) : gridH(i0 + s, j0 + (k & 1) * RES);
    line.push(L);
  }
  const lowest = (k, along) => {
    const L = line[k], a = Math.max(0, Math.floor((along - reach) / CELL - 1e-9) + win), b = Math.min(L.length - 1, Math.ceil((along + reach) / CELL + 1e-9) + win);
    let m = Infinity; for (let s = a; s <= b; s++) m = Math.min(m, L[s]);
    return m;
  };
  const ox = cx * CHUNK, oz = cz * CHUNK, margin = CELL * 0.05;
  // coast: the outline passes within one neighbor cell of this border point (some point that far off is void)
  const coast = shape ? (x, z) => { const w = ox + x, q = oz + z; return !shape.has(w + reach, q + reach) || !shape.has(w - reach, q + reach) || !shape.has(w + reach, q - reach) || !shape.has(w - reach, q - reach); } : null;
  const bottomAt = (v, k) => {
    const x = P[v * 3], y = P[v * 3 + 1], z = P[v * 3 + 2];
    let b = Math.min(y, lowest(k, k < 2 ? z : x)) - margin;
    if (coast && coast(x, z)) b = Math.min(b, y - shape.sideDepth(ox + x, oz + z) - (shape.bottomDepth ? shape.bottomDepth(ox + x, oz + z, 0) : 0));
    return b;
  };
  const m = edges.length / 3 * 6;   // each edge: two triangles, 6 vertices
  const pos = new Float32Array((n + m) * 3), nor = new Float32Array((n + m) * 3), col = new Float32Array((n + m) * 3), uv = new Float32Array((n + m) * 2);
  pos.set(P); nor.set(t.nor); col.set(t.col); uv.set(t.uv);
  let w = n, low = Infinity;
  const put = (v, y) => {
    pos[w * 3] = P[v * 3]; pos[w * 3 + 1] = y; pos[w * 3 + 2] = P[v * 3 + 2];
    for (let i = 0; i < 3; i++) { nor[w * 3 + i] = t.nor[v * 3 + i]; col[w * 3 + i] = t.col[v * 3 + i]; }
    uv[w * 2] = t.uv[v * 2]; uv[w * 2 + 1] = t.uv[v * 2 + 1];
    w++;
  };
  // a top triangle is counter-clockwise seen from above (normal up), so walking a -> b the chunk is on the left: a, a', b' / a, b', b faces out
  for (let i = 0; i < edges.length; i += 3) {
    const a = edges[i], b = edges[i + 1], k = edges[i + 2], ya = P[a * 3 + 1], yb = P[b * 3 + 1], la = bottomAt(a, k), lb = bottomAt(b, k);
    put(a, ya); put(a, la); put(b, lb); put(a, ya); put(b, lb); put(b, yb);
    low = Math.min(low, la, lb);
  }
  // the culling sphere grows to take the skirts in (one left out could be culled while in view); minH stays the ground's, it sets the island's voidY
  const S = t.sphere, sphere = low < Infinity ? [S[0], S[1], S[2], Math.max(S[3], Math.hypot(CHUNK / 2, CHUNK / 2, S[1] - low))] : S;
  return { ...t, pos, nor, col, uv, sphere, solid, skirt: n };
}
