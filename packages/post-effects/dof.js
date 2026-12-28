// Depth of field: blur by distance from a focus plane, read from the scene depth texture (hdr slot).
import { depthNodes } from './depth.js';
import { declared, effect } from './about.js';
/** @import { PostEffect } from 'threedog' */

/**
 * Depth of field (hdr slot, heavy on weak devices): everything farther from `focus` than `range` blurs, up to `maxBlur` pixels over `falloff` meters.
 * Move the focus per frame with engine.gfx.post.get('dof').set({ focus: distanceToTarget }).
 * @example engine.gfx.post.add(dof({ focus: 8, range: 3, maxBlur: 5 }))
 * @param {{ focus?: number, range?: number, falloff?: number, maxBlur?: number, enabled?: boolean, order?: number }} [o]
 *   focus, range, falloff in meters; maxBlur in device pixels
 * @returns {PostEffect}
 */
export const dof = /* @__PURE__ */ effect(function dof({ focus = 10, range = 2, falloff = 20, maxBlur = 6, enabled, order = 5 } = {}) {
  return { ...declared(dof), name: 'dof', slot: 'hdr', order, enabled, params: { focus, range, falloff, maxBlur },
    node: dofNode };
}, { cost: 'high', on: 'engine.gfx.post.add(dof({ focus }))', recipe: 'recipes/24-post.md "dof: blur the background"', limits: 'one focus band for the whole screen; transparent things blur with what is behind them' });

/**
 * A golden-angle disk blur as a node (not three's DepthOfFieldNode, whose focus / blur parameters mean other things), with a rule that keeps sharp neighbors out. The color so far becomes a texture (ctx.display.texture) because the disk
 * samples it at other pixels; depth is always the scene pass's own, so no depth copy is needed here.
 * All four params are numbers, so set() of any of them writes a uniform and never rebuilds.
 * @param {any} input @param {any} ctx
 */
function dofNode(input, { tsl: T, display, scenePass, camera, p }) {
  const depth = scenePass.getTextureNode('depth'), color = display.texture(input), uv = T.screenUV, texel = T.vec2(1).div(T.screenSize);
  const { lin: linOf } = depthNodes(T, camera), lin = q => linOf(depth, q);
  const coc = d => T.clamp(d.sub(p.focus).abs().sub(p.range).div(p.falloff.max(1e-6)), 0, 1).mul(p.maxBlur);
  return T.Fn(() => {
    const r = coc(lin(uv)).toVar();
    const out = color.sample(uv).toVar();
    T.If(r.greaterThanEqual(0.5), () => {
      const sum = out.toVar(), w = T.float(1).toVar();
      for (let i = 1; i < 16; i++) {
        const t = i / 16, a = i * 2.39996, sq = Math.sqrt(t);
        const o = T.vec2(Math.cos(a), Math.sin(a)).mul(sq).mul(r), q = uv.add(o.mul(texel));
        const s = T.step(r.mul(sq * 0.5), coc(lin(q)).add(0.5));   // length(o) * 0.5, with |o| = sqrt(t) * r
        sum.addAssign(color.sample(q).level(0).mul(s));
        w.addAssign(s);
      }
      out.assign(sum.div(w));
    });
    return out;
  })();
}

