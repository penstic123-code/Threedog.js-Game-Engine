// The cover ring on a real GPU (render/giCover.js CoverRing, render/giPool.js writeCover), one code for the three backends: the gi-volume page runs it on WebGPU and WebGL2,
// packages/native/examples/cover-ring-check.mjs on 3dog.native. A GIPool walks its cover window over the scene step by step (straight, diagonal, across the ring's seam,
// a step while the last strip is still reading, a jump over half the window, back), drawing only the strips that come in. At the end the ring block read back from the offset
// pool (readLayer) must equal, texel by texel, both the CPU ring and the block of a second pool drawn whole at the same window. What that proves and the fake height field of
// the Node test cannot: the rectangle's orthographic camera hits the same heights as the whole map, the strip's rows land the same way on every backend, and copyRegion
// splits right at the seam.
import { GIPool } from '../../render/giPool.js';
import { coverHeights } from '../../render/giCoverDraw.js';
import { readLayer } from '../../render/backend.js';

/**
 * @param {any} renderer @param {any} scene static casters to draw (the caller's scene; nothing is added) @param {{ size?: number, spacing?: number }} [o]
 * @returns {Promise<{ steps: number, gpuVsCpu: number, ringVsWhole: number, skyVsWhole: number, bandOver: number, openVsWhole: number, openBandOver: number, opened: number, wholeGpu: number, roofed: number, seam: number[], stripMs: number, wholeMs: number, stripKB: number, wholeKB: number }>}
 */
export async function coverRingCheck(renderer, scene, { size = 128, spacing = 1 } = {}) {
  const make = () => {
    const heights = coverHeights(renderer, size);
    const pool = new GIPool(renderer, { capacity: 4, spacing, window: [size / 16, 4, size / 16], cover: { size, draw: r => heights.draw(scene, r, pool.cover, 0) } });
    return { pool, heights };
  };
  // wait until everything queued has landed (readbacks resolve between frames)
  const settle = async ring => { for (let i = 0; i < 200 && (ring.queue.length || !ring.at); i++) { await new Promise(r => setTimeout(r, 16)); ring.advance(); } };
  const a = make(), ring = a.pool.cover, cell = 16;
  let x = -size / 2, z = -size / 2, stripMs = 0, stripKB = 0, n = 0;
  ring.moveTo(x, z); await settle(ring);
  const path = [[1, 0], [1, 0], [1, 1], [0, 1], [-1, 0], [0, -1], [1, 0], [5, 0], [0, 2], [-6, -3], [-1, 0], [0, 1], [-1, 1]];   // ends back over the start in x, 2 cells on in z
  for (let k = 0; k < path.length; k++) {
    x += path[k][0] * cell; z += path[k][1] * cell;
    ring.moveTo(x, z);
    if (k === 2) continue;   // the next step goes out before this strip is drawn
    await settle(ring);
    if (path[k].every(v => Math.abs(v) <= 1) && (path[k][0] === 0) !== (path[k][1] === 0)) { stripMs = Math.max(stripMs, ring.stats.lastMs); stripKB = Math.max(stripKB, ring.stats.lastUpload / 1024); n++; }
  }
  const b = make();
  b.pool.cover.moveTo(x, z); await settle(b.pool.cover);
  const S = size, read = async pool => { const px = await readLayer(renderer, pool.offset, S, S, 0, 0, pool.coverBase); return { px, stride: px.length / S }; };
  const [ga, gb] = await Promise.all([read(a.pool), read(b.pool)]);
  let gpuVsCpu = 0, ringVsWhole = 0, skyVsWhole = 0, bandOver = 0, openVsWhole = 0, openBandOver = 0, wholeGpu = 0, roofed = 0, opened = 0;
  const reach = Math.ceil(10 / ring.texel), d = (u, v) => (Number.isNaN(u) && Number.isNaN(v)) ? 0 : Math.abs(u - v);
  for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) {
    const k = ring.index(x + i, z + j), sx = k % S, sz = Math.floor(k / S), q = sz * ga.stride + sx * 4;
    // the GPU block holds -1e9 / +1e9 where the CPU has NaN (nothing)
    const cpu = [Number.isNaN(ring.top[k]) ? -1e9 : ring.top[k], Number.isNaN(ring.bottom[k]) ? 1e9 : ring.bottom[k], ring.sky[k], ring.open[k]];
    for (let c = 0; c < 4; c++) { gpuVsCpu = Math.max(gpuVsCpu, Math.abs(ga.px[q + c] - cpu[c])); wholeGpu = Math.max(wholeGpu, Math.abs(gb.px[q + c] - ga.px[q + c]) * (c < 2 ? 1 : 0)); }
    ringVsWhole = Math.max(ringVsWhole, d(ring.top[k], b.pool.cover.top[k]), d(ring.bottom[k], b.pool.cover.bottom[k]));
    // the sky share: equal away from the border; in the band within SKY_REACH of it never above the whole draw (giCover.js CoverRing: true <= ring <= whole there)
    if (Math.min(i, j, S - 1 - i, S - 1 - j) >= reach) skyVsWhole = Math.max(skyVsWhole, d(ring.sky[k], b.pool.cover.sky[k]));
    else bandOver = Math.max(bandOver, ring.sky[k] - b.pool.cover.sky[k]);
    // the open-air openness (CoverRing _open): the same, with one more texel for the slope
    if (Math.min(i, j, S - 1 - i, S - 1 - j) >= reach + 1) openVsWhole = Math.max(openVsWhole, d(ring.open[k], b.pool.cover.open[k]));
    else openBandOver = Math.max(openBandOver, ring.open[k] - b.pool.cover.open[k]);
    if (ring.open[k] < 1) opened++;
    if (ring.top[k] - ring.bottom[k] >= 2) roofed++;
  }
  // the whole-map cost of the second pool (what a crossing cost before the ring), and its upload
  const out = { steps: path.length, gpuVsCpu, ringVsWhole, skyVsWhole, bandOver: +bandOver.toFixed(7), openVsWhole, openBandOver: +openBandOver.toFixed(7), opened, wholeGpu, roofed, seam: [ring.ox, ring.oz], stripMs: +stripMs.toFixed(2), wholeMs: +b.pool.cover.stats.lastMs.toFixed(2),
    stripKB: Math.round(stripKB), wholeKB: Math.round(b.pool.cover.stats.lastUpload / 1024), straight: n };
  a.pool.dispose(); a.heights.dispose(); b.pool.dispose(); b.heights.dispose();
  return out;
}
