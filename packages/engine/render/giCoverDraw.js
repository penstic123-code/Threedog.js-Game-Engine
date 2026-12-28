// GPU passes and cross-frame readback for the GI cover ring.
import { heightField, pendingRead, solidCount } from './heightField.js';
import { TEXELS_PER_SPACING } from './giCover.js';

/** @typedef {import('./giCover.js').Rect} Rect */
/** @typedef {import('./giCover.js').SolidRows} SolidRows */

/**
 * the real io.draw for CoverRing: the two height maps from above / from below (heightField.js), drawing only rectangle r each time (the orthographic camera's frustum is exactly this, the top-left w x h texels of the render target), and queueing the readback at once.
 * Texel centers are the same world points as when the whole map is redrawn (the rectangle aligns to the texel grid), so after landing a strip equals the whole map texel by texel (verified by the real readback test).
 * When the ring has rows it also draws the buried counts of the grid points in r (heightField.js solidCount, one texel per grid point: only grid points need it), rows of probe heights from world row number o.y.
 * A generator: each next() draws one pass (count passes, then the top map, then the bottom map), so the ring spreads a large rectangle over frames; its return value is the promise of the rows.
 * @param {any} renderer @param {number} size at most this many texels per side (= the window)
 */
export function coverHeights(renderer, size) {
  // the bottom map draws every static mesh, casting or not: a floor or ground that casts no shadow is still the face below a room (the showcase inn's oak floor and its
  // ground do not cast; with casters only, the lowest face under the lobby was the upper floor's slab, the whole ground floor counted as open air and read the unoccluded sky).
  const top = heightField(renderer, { size }), bottom = heightField(renderer, { size, fromBelow: true, castersOnly: false }), solid = solidCount(renderer, { size: size / TEXELS_PER_SPACING });
  return {
    top, bottom, solid,
    /**
     * @param {any} scene @param {Rect} r @param {{ lat0: number, texel: number, rows?: number }} ring @param {number} y camera center height @param {number} [layers]
     * @param {{ y?: number, solidOnly?: boolean }} [o] y = world row number of the first probe row (counts are not drawn when not given), solidOnly = draw only the counts
     * @returns {Generator<void, Promise<{ top?: Float32Array, bottom?: Float32Array, solid?: SolidRows }>, void>}
     */
    *draw(scene, r, ring, y, layers, o = {}) {
      const t = ring.texel, w = r.x1 - r.x0, h = r.z1 - r.z0, L = TEXELS_PER_SPACING;
      // the grid points X (center of world texel L·X) inside r; the grid spacing s = L texels, so the texel edge of the count map is s and its centers fall exactly on grid points
      const X0 = Math.ceil(r.x0 / L), X1 = Math.ceil(r.x1 / L), Z0 = Math.ceil(r.z0 / L), Z1 = Math.ceil(r.z1 / L), R = ring.rows ?? 0;
      const counted = o.y !== undefined && R > 0 && X1 > X0 && Z1 > Z0;
      const counts = counted
        ? (yield* solid.draw(scene, { x: ring.lat0 + ((X0 + X1 - 1) / 2 * L + 0.5) * t, z: ring.lat0 + ((Z0 + Z1 - 1) / 2 * L + 0.5) * t, half: (X1 - X0) * L * t / 2, texels: [X1 - X0, Z1 - Z0],
          ys: Array.from({ length: R }, (_, k) => ring.lat0 + ((/** @type {number} */ (o.y) + k) * L + 0.5) * t), layers }))
          .then(c => ({ x0: X0, z0: Z0, w: X1 - X0, h: Z1 - Z0, counts: c }))
        : Promise.resolve(undefined);
      if (o.solidOnly) return counts.then(s => ({ solid: s }));
      const at = { x: ring.lat0 + (r.x0 + r.x1) / 2 * t, y, z: ring.lat0 + (r.z0 + r.z1) / 2 * t, half: w * t / 2, texels: [w, h], layers };
      if (counted) { pendingRead(counts); yield; }
      // each read is queued right after its draw (read() takes the pixels when called)
      top.draw(scene, at); const ta = pendingRead(top.read());
      yield;
      bottom.draw(scene, at); const tb = bottom.read();
      return Promise.all([ta, tb, counts]).then(([ta, tb, sc]) => { const rows = [ta, tb];
        // texel center → column / row in the readback: the orthographic camera aligns with the axes, columns depend only on x and rows only on z, computed once per column and row (the same formula as read().at), then copied row by row
        const [a, b] = rows.map(m => {
          const out = new Float32Array(w * h), col = new Int32Array(w), row = new Int32Array(h);
          for (let i = 0; i < w; i++) col[i] = m.colOf(ring.lat0 + (r.x0 + i + 0.5) * t);
          for (let j = 0; j < h; j++) row[j] = m.rowOf(ring.lat0 + (r.z0 + j + 0.5) * t);
          for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) out[j * w + i] = row[j] < 0 || col[i] < 0 ? NaN : m.data[row[j] * m.w + col[i]];
          return out;
        });
        return { top: a, bottom: b, ...(sc ? { solid: sc } : {}) };
      });
    },
    dispose() { top.dispose(); bottom.dispose(); solid.dispose(); },
  };
}
