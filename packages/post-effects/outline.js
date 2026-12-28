// Outline post effect: dark lines where depth jumps (object silhouettes), where surface normals turn sharply (creases), or both;
// optional hand-drawn wobble and per-object exemption through a three.js layer.
import * as THREE from 'three/webgpu';
import { RESERVED_LAYERS } from 'threedog/layers';
import { codedError } from 'threedog/error-hints';
import { depthNodes } from './depth.js';
import { declared, effect } from './about.js';
/** @import { PostEffect } from 'threedog' */

/** Layer number to put on objects that should get no outline: mesh.layers.enable(OUTLINE_OFF_LAYER), with outline({ offLayer: OUTLINE_OFF_LAYER }) */
export const OUTLINE_OFF_LAYER = RESERVED_LAYERS.outlineOff;
const MODES = { depth: 0, normal: 1, both: 2 };
const badMode = mode => codedError('post-effect', `outline: unknown mode '${mode}', use 'depth' | 'normal' | 'both'`);

/**
 * Dark lines (cartoon look), hdr slot, before bloom so the glow does not blur the lines.
 * mode 'depth' (default): silhouettes where depth jumps; 'normal': creases where surface normals turn; 'both': either. Rigid objects can opt out of the lines with offLayer.
 * @example
 * engine.gfx.post.add(outline({ color: 0x222222, thickness: 1.5, fadeNear: 50, fadeFar: 130 }))
 * engine.gfx.post.add(outline({ mode: 'both', wobble: 1.5, offLayer: OUTLINE_OFF_LAYER }))   // hand-drawn; then: sky.layers.enable(OUTLINE_OFF_LAYER)
 * @param {{ color?: any, thickness?: number, strength?: number, mode?: 'depth' | 'normal' | 'both', fadeWithDistance?: boolean, fadeNear?: number,
 *   fadeFar?: number, wobble?: number, offLayer?: number | null, enabled?: boolean, order?: number }} [o]
 *   fadeWithDistance: lines fade out in the far 40..90% of camera.far, or over fadeNear..fadeFar meters when fadeFar > 0 (match fog range so fogged silhouettes stay clean);
 *   wobble: line jitter in pixels (0 = straight); offLayer: rigid objects with this three.js layer enabled get no outline (uses overrideMaterial, so vertex-displaced grass sways outside the mask; null = off)
 * @returns {PostEffect}
 */
export const outline = /* @__PURE__ */ effect(function outline({ color = 0x222222, thickness = 1, strength = 0.8, mode = 'depth', fadeWithDistance = true, fadeNear = 0, fadeFar = 0, wobble = 0, offLayer = null, enabled, order = 10 } = {}) {
  return { ...declared(outline), name: 'outline', slot: 'hdr', order, enabled,
    needsBuffers: p => (p.mode === 'normal' || p.mode === 'both' ? ['normal'] : undefined),
    params: { color, thickness, strength, mode, fadeWithDistance, fadeNear, fadeFar, wobble, offLayer },
    node: outlineNode };
}, { cost: 'medium', on: 'engine.gfx.post.add(outline())', recipe: 'recipes/24-post.md "Post effect chain"', limits: "one color for every edge; mode 'depth' misses edges between surfaces at one depth; offLayer uses overrideMaterial and misses vertex-displaced silhouettes" });

/**
 * WebGPU: the same steps as OutlinePass's fragment shader, as one node (not three's OutlineNode, which outlines selected objects, a different
 * effect). Depth and normals come from the scene pass MRT (falling back to an extra normal pass only if MRT normals are unavailable), so normal
 * and both modes avoid a second full-scene geometry redraw; the optional offLayer mask view uses ctx.display.pass.
 * Number / boolean params are live uniforms (ctx.p); mode and offLayer on / off rebuild the node, as any non-number param does.
 * @param {any} input @param {any} ctx
 */
function outlineNode(input, { tsl: T, time, display, scenePass, buffer, scene, camera, params, p, borrowRenderer }) {
  const mode = MODES[params.mode];
  if (mode === undefined) throw badMode(params.mode);
  const { far, lin, ortho } = depthNodes(T, camera);
  // the color param may be a number (then ctx.p holds a float uniform, not a color) or a Color: read the param itself every render
  const tint = new THREE.Color(), col = T.uniform(tint).onRenderUpdate(() => { tint.set(params.color); });
  const depthTex = scenePass.getTextureNode('depth');
  const texel = T.vec2(1).div(T.screenSize), base = T.screenUV;
  const offsets = radius => { const o = texel.mul(radius); return [T.vec2(o.x, 0), T.vec2(o.x.negate(), 0), T.vec2(0, o.y), T.vec2(0, o.y.negate())]; };
  // wobble: value noise on the pixel grid, redrawn 8 times a second (flip-book trembling); both backends share uTime modulo 64 s
  const tick = T.floor(T.mod(time ?? T.time, 64).mul(8)), px = base.div(texel).mul(0.04);
  const jitter = T.vec2(T.mx_noise_float(px.add(tick), 1, 0.5), T.mx_noise_float(px.add(17.3).add(tick), 1, 0.5)).sub(0.5).mul(2).mul(p.wobble).mul(texel);
  const uv = T.select(p.wobble.greaterThan(0), base.add(jitter), base);
  const d = lin(depthTex, uv);
  // An extra render of the scene with one material, no background or fog, for the offLayer mask. The clear is the sRGB (0.5, 0.5, 1): its red
  // (0.21 linear) stays below the mask's > 0.5 test, so an empty pixel is not masked
  const view = mat => {
    const v = display.pass(scene, camera);
    v.overrideMaterial = mat;
    const L = new THREE.Layers(), run = v.updateBefore.bind(v), free = v.dispose.bind(v), clear = new THREE.Color();
    v.setLayers(L);
    v.updateBefore = frame => {
      L.set(params.offLayer);
      // the engine's one borrow gives the clear and the scene's background / fog back, also when the pass throws
      borrowRenderer(frame.renderer, () => {
        frame.renderer.setClearColor(clear.setRGB(0.5, 0.5, 1, THREE.SRGBColorSpace), 1);
        scene.background = scene.backgroundNode = null; scene.fog = scene.fogNode = null;   // three prefers backgroundNode / fogNode over background / fog, so both go
        run(frame);
      }, { scene });
    };
    v.dispose = () => { free(); mat.dispose(); };
    return v;
  };
  // Point-sampled depth cannot represent fractional offsets. Interpolate coverage,
  // never depth across an occlusion. Whole-pixel widths need just one ring.
  const ring = radius => {
    const nb = offsets(radius);
    let edge = T.float(0);
    if (mode !== 1) {
      // On a plane reciprocal view distance is affine in perspective, distance
      // itself in orthographic projection. Opposing offsets cancel its slope.
      // Keep the near side only: one line, with the foreground's fade distance.
      const delta = nb.map(n => {
        const z = lin(depthTex, uv.add(n));
        return z.sub(d).div(T.select(ortho.greaterThan(0.5), T.max(d, 0.5), T.max(z, 1e-6)));
      });
      const jump = T.max(delta[0].add(delta[1]), delta[2].add(delta[3]));
      edge = T.smoothstep(0.02, 0.075, jump);
    }
    if (mode !== 0) {
      // The main pass MRT view-space normal (needsBuffers asks for it in these modes, so the chain always has it); cleared pixels are (0,0,0) and map to camera-facing (0,0,1)
      const mrtNormal = buffer('normal');
      const unpack = q => { const r = mrtNormal.sample(q).xyz; return T.select(T.dot(r, r).greaterThan(0.01), T.normalize(r), T.vec3(0, 0, 1)); };
      const n = unpack(uv);
      const k = nb.reduce((s, q) => s.add(T.float(1).sub(T.dot(n, unpack(uv.add(q))))), T.float(0));
      edge = T.max(edge, T.smoothstep(0.35, 0.8, k));
    }
    return edge;
  };
  const width = p.thickness.max(0), inner = width.floor().max(1);
  let edge = T.Fn(() => {
    const coverage = ring(inner).mul(width.min(1)).toVar();
    T.If(width.greaterThan(inner), () => {
      coverage.assign(T.mix(coverage, ring(inner.add(1)), width.sub(inner)));
    });
    return coverage;
  })();
  const f1 = T.select(p.fadeFar.greaterThan(0), p.fadeFar, far.mul(0.9));
  const f0 = T.select(p.fadeNear.greaterThan(0), p.fadeNear, T.select(p.fadeFar.greaterThan(0), f1.mul(0.4), far.mul(0.4)));
  edge = edge.mul(T.select(p.fadeWithDistance.greaterThan(0.5), T.float(1).sub(T.smoothstep(f0, T.max(f1, f0.add(0.001)), d)), T.float(1)));
  if (params.offLayer != null) {
    const m = view(new THREE.MeshBasicMaterial({ color: 0xffffff })), mTex = m.getTextureNode(), mDepth = m.getTextureNode('depth');
    // object in the exempt layer at this pixel: its own render is not behind what the scene depth saw (unwobbled uv)
    const masked = q => T.select(mTex.sample(q).r.greaterThan(0.5).and(lin(mDepth, q).lessThanEqual(lin(depthTex, q).add(0.05))), T.float(1), T.float(0));
    edge = edge.mul(T.float(1).sub(offsets(width.ceil()).reduce((s, q) => T.max(s, masked(base.add(q))), masked(base))));
  }
  return T.vec4(T.mix(input.rgb, col, edge.mul(p.strength)), input.a);
}

