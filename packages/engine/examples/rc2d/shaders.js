// @ts-check
// TSL shaders for rc2d.js (2D radiance cascades).
// Every pass is a full-screen QuadMesh drawn into a RenderTarget whose viewport is that target, so screenCoordinate.xy is the texel being written.
// Units: "RC pixels" = texels of the scene / distance targets (screen size * quality scale).
// Technique (written from the public descriptions, no code copied): Alexander Sannikov, "Radiance Cascades: A Novel Approach to Calculating
// Global Illumination" (2023); jason.today "Building Real-Time Global Illumination" parts 1-2 (jump flood -> distance field -> cascades);
// GM Shaders "Radiance Cascades" posts. Layout: direction-first (one tile per direction, every probe of that direction inside the tile).
import {
  Break, Fn, If, Loop, clamp, distance, dot, float, floor, ivec2, length, max, mix, mod, screenCoordinate, select, vec2, vec3, vec4,
} from 'three/tsl';

/** @type {(...args: any[]) => void} */
const namedLoop = /** @type {any} */ (Loop);

/** @type {(v: any) => any} */
const iv2 = v => ivec2(v.x, v.y);

/** Jump flood seed: a solid texel (alpha > 0.5 in the scene target) stores its own position; empty texels store "no seed" (alpha 0) @param {any} tScene */
export function seedNode(tScene) {
  return Fn(() => {
    const p = screenCoordinate.xy;
    const s = tScene.load(iv2(p));
    return select(s.a.greaterThan(0.5), vec4(p, 0, 1), vec4(0));
  })();
}

/** One jump flood step: keep the nearest seed among the 3x3 neighbours uStep texels away. log2(size) steps give each texel its nearest solid texel. @param {any} tSeed @param {any} uSize @param {any} uStep */
export function jfaNode(tSeed, uSize, uStep) {
  return Fn(() => {
    const p = screenCoordinate.xy;
    const best = vec4(0).toVar('jfaBest');
    const bestD = float(1e20).toVar('jfaBestD');
    namedLoop({ start: -1, end: 1, condition: '<=', name: 'jy' }, { start: -1, end: 1, condition: '<=', name: 'jx' }, (/** @type {any} */ { jy, jx }) => {
      const q = p.add(vec2(float(jx), float(jy)).mul(uStep));
      const ok = q.x.greaterThanEqual(0).and(q.y.greaterThanEqual(0)).and(q.x.lessThan(uSize.x)).and(q.y.lessThan(uSize.y));
      If(ok, () => {
        const s = tSeed.load(iv2(q));
        If(s.a.greaterThanEqual(0.5), () => {
          const d = s.xy.sub(p);
          const dd = dot(d, d);
          If(dd.lessThan(bestD), () => {
            bestD.assign(dd);
            best.assign(s);
          });
        });
      });
    });
    return best;
  })();
}

/** Distance (RC pixels) from each texel centre to the nearest solid texel centre; 0 inside walls and lights, large where the screen has no solid at all @param {any} tSeed */
export function distNode(tSeed) {
  return Fn(() => {
    const p = screenCoordinate.xy;
    const s = tSeed.load(iv2(p));
    return vec4(select(s.a.greaterThan(0.5), distance(s.xy, p), float(1e4)), 0, 0, 1);
  })();
}

/**
 * One cascade: every texel is (direction tile, probe). Its ray is sphere-traced through the distance field over the cascade's interval and merged with
 * the upper cascade (the 4 child directions of the same cone) using the bilinear fix. rgb = radiance, a = 1 if the ray was not blocked.
 * @param {any} tScene @param {any} tDist @param {any} tUpper @param {Record<string, any>} u @param {number} steps
 */
export function cascadeNode(tScene, tDist, tUpper, u, steps) {
  const march = Fn((/** @type {any[]} */ [from, to]) => {
    const dir0 = to.sub(from);
    const end = length(dir0);
    const dir = dir0.div(max(end, 1e-4));
    const t = float(0).toVar('rcT');
    const res = vec4(0, 0, 0, 1).toVar('rcRes');
    namedLoop({ start: 0, end: steps, name: 'mi' }, () => {
      If(t.greaterThan(end), () => { Break(); });
      const p = from.add(dir.mul(t));
      // off screen: nothing is known there; opaque black ends the ray (screen-space GI cannot see lights it does not draw)
      const off = p.x.lessThan(0).or(p.y.lessThan(0)).or(p.x.greaterThanEqual(u.size.x)).or(p.y.greaterThanEqual(u.size.y));
      If(off, () => { res.assign(vec4(0)); Break(); });
      const d = tDist.load(iv2(p)).r;
      If(d.lessThan(0.5), () => { res.assign(vec4(tScene.load(iv2(p)).rgb, 0)); Break(); });
      // distances are centre to centre, so step a little less than d (never skip a corner), at least half a texel (grazing rays along walls)
      t.addAssign(max(d.sub(0.7), 0.5));
    });
    return res;
  });

  // the upper cascade's radiance at upper probe nb for this direction's cone: the mean of its 4 child directions
  const sampleUpper = Fn((/** @type {any[]} */ [nb, idx]) => {
    const far = vec4(0).toVar('rcFar');
    namedLoop({ start: 0, end: 4, name: 'uj' }, (/** @type {any} */ { uj }) => {
      const c = idx.mul(4).add(float(uj));
      const ut = vec2(mod(c, u.upperS), floor(c.div(u.upperS)));
      far.addAssign(tUpper.load(iv2(ut.mul(u.upperTile).add(nb))));
    });
    return far.mul(0.25);
  });

  return Fn(() => {
    const tc = screenCoordinate.xy.floor();
    const tile = tc.div(u.tile).floor();
    const probe = tc.sub(tile.mul(u.tile));
    const idx = tile.y.mul(u.s).add(tile.x);
    const ang = float(/** @type {any} */ (idx.add(0.5).mul(6.28318530718).div(u.s.mul(u.s))));
    const dir = vec2(ang.cos(), ang.sin());
    const origin = probe.add(0.5).mul(u.spacing);
    const from = origin.add(dir.mul(u.start));
    const out = vec4(0).toVar('rcOut');
    If(u.hasUpper.lessThan(0.5), () => {
      out.assign(march(from, origin.add(dir.mul(u.start.add(u.len)))));
    }).Else(() => {
      // this probe in upper probe grid coordinates; its 4 bilinear neighbours (clamped at the screen edge) and their weights
      const q = origin.div(u.spacing.mul(2)).sub(0.5);
      const base = floor(q), f = q.sub(base);
      const r = vec4(0).toVar('rcR');
      namedLoop({ start: 0, end: 4, name: 'ck' }, (/** @type {any} */ { ck }) => {
        const fk = float(ck);
        const ox = mod(fk, 2), oy = floor(fk.div(2));
        const wx = mix(float(1).sub(f.x), f.x, ox), wy = mix(float(1).sub(f.y), f.y, oy);
        const nb = vec2(clamp(base.x.add(ox), 0, u.upperTile.x.sub(1)), clamp(base.y.add(oy), 0, u.upperTile.y.sub(1)));
        const near = march(from, nb.add(0.5).mul(u.spacing.mul(2)).add(dir.mul(u.start.add(u.len)))).toVar('rcNear');
        If(near.a.greaterThan(0), () => {
          const far = sampleUpper(nb, idx);
          near.rgb.addAssign(far.rgb);
          near.a.assign(far.a);
        });
        r.addAssign(near.mul(wx.mul(wy)));
      });
      out.assign(r);
    });
    return out;
  })();
}

/** Final gather: average cascade 0's 4 directions at each RC pixel (bilinear between its 4 nearest probes) = light arriving at that pixel @param {any} tC0 @param {any} uTile0 @param {any} uTex0 @param {any} uSpacing0 */
export function gatherNode(tC0, uTile0, uTex0, uSpacing0) {
  return Fn(() => {
    const q = clamp(screenCoordinate.xy.div(uSpacing0).sub(0.5), vec2(0), uTile0.sub(1));
    const sum = vec3(0).toVar('rcSum');
    namedLoop({ start: 0, end: 4, name: 'gj' }, (/** @type {any} */ { gj }) => {
      const fj = float(gj);
      const off = vec2(mod(fj, 2), floor(fj.div(2)));
      sum.addAssign(tC0.sample(off.mul(uTile0).add(q).add(0.5).div(uTex0)).rgb);
    });
    return vec4(sum.mul(0.25), 1);
  })();
}
