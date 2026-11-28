// Post effect validation, slot classification, Pass auto-slotting, and handle lifecycle helpers (split from PostFX.js).
import { codedError } from '../core/base/errorHints.js';
import { warnOnce } from '../core/base/validate.js';
import { readParams } from '../core/base/params.js';
import { isSmaaPass } from './threeCompat.js';
import { OUTPUT_TWICE } from './postRuns.js';

export const SLOTS = ['scene', 'hdr', 'tone', 'ldr', 'final'];
// slots one effect at a time: each replaces an engine stage (the scene render, the tone-mapping output), two replacements of one stage cannot both run
export const EXCLUSIVE = { scene: 'replace the scene render', tone: 'replace the tone-mapping output' };
export const ADD_KEYS = ['name', 'slot', 'order'];
// The keys and types of an effect object the game defines ({ name, create | node | fuse, ... }); checked in effectOf before the engine adds its own keys (_auto, output)
const EFFECT_SCHEMA = {
  name: 'string', create: 'function?', node: 'function?', fuse: 'object?', slot: 'string?', order: 'number?', params: 'object?', enabled: 'bool?', update: 'function?',
  needsDepth: 'bool?', needsBuffers: 'array|function?', backend: 'string?', skipOnLowTier: 'bool?', cheaper: 'object?', facts: 'function?', about: 'object?',
};

/**
 * Both ways a param value comes in (the effect's params at add, handle.set later) go through here: NaN or Infinity in a uniform turns the whole frame
 * black or white with no word, so it is refused by name. A finite value stays the game's, negative and huge included: no clamp (a negative vignette brightens).
 * @param {string} name @param {Record<string, any> | undefined} p @param {string} where
 */
export function finiteParams(name, p, where) {
  const bad = Object.entries(p ?? {}).filter(([, v]) => typeof v === 'number' && !Number.isFinite(v));
  if (bad.length) throw codedError('post-effect', `post effect '${name}': ${where} takes finite numbers; got ${bad.map(([k, v]) => `${k}: ${v}`).join(', ')}`);
}

/**
 * Drop what an effect built. A plain Pass the game handed in is the game's object: like three's composer.removePass it is not disposed. Only that case: on WebGPU
 * _impl is the engine's record of the nodes it built (bloom's mip targets), and skipping it leaked them on every off / on.
 * @param {any} h @param {boolean} [final] true on final teardown (remove / dispose / backend swap) so effects with cross-rebuild state release it synchronously
 */
export function freeImpl(h, final = false) {
  if (h._impl !== h._def._pass) h._impl?.dispose?.(final);
  h._impl = null;
}

/** What add() gives for a pass the engine's own stage stands in for @param {() => void} remove */
export const skipped = remove => /** @type {any} */ ({ name: null, enabled: false, set() {}, remove });

/** hdr or ldr for each plain pass by its place among the game's OutputPass markers, as in the game's hand-built composer */
export function reslot(post) {
  let after = false;
  const moved = [];
  for (const e of post._plain) {
    if (e.output) { after = true; continue; }
    const h = post._list.find(x => x._def === e.def), s = after ? 'ldr' : 'hdr';
    if (h && h.slot !== s) moved.push([h, h.slot, s]);
  }
  if (moved.length) post._change(() => { for (const [h, , s] of moved) h.slot = s; }, () => { for (const [h, was] of moved) h.slot = was; });
}

/**
 * A three.js Pass that draws the scene itself (RenderPixelatedPass, SSAARenderPass, TAARenderPass, a RenderPass): it replaces the scene render.
 * Known by what only those have (isRenderPass; sampleLevel of SSAA / TAA; pixelSize of RenderPixelatedPass), not by "holds scene and camera":
 * GTAOPass, SAOPass, SSAOPass, SSRPass and BokehPass hold both too but read the scene render before them, and taking them for a
 * replacement left the screen at the background colour with no message. A game's own scene-drawing Pass says so: add(pass, { slot: 'scene' }).
 */
const drawsScene = (eng, p) => p.scene === eng.scene && !!p.camera && !!(p.isRenderPass || 'sampleLevel' in p || 'pixelSize' in p);

/**
 * add()'s value as a post effect; null for a RenderPass of engine.scene and { output: true } for an OutputPass (the engine's own stages). The three accepted shapes and where a plain Pass goes:
 * a pass that renders engine.scene itself goes in the 'scene' slot (it replaces the engine's scene render: stacked after it, the scene was
 * drawn twice a frame), FXAA / SMAA in 'final', any other pass in 'hdr' after the other effects (order 1000+), where it would sit in
 * a hand-built composer.
 * @param {any} post @param {any} x @param {{ name?: string, slot?: string, order?: number }} o
 */
export function effectOf(post, x, { name, slot, order }) {
  const eng = post.engine, pick = d => ({ ...d, ...(name != null ? { name } : {}), ...(slot != null ? { slot } : {}), ...(order != null ? { order } : {}) });
  // game passes go after the other effects in their slot, in add order; the same counter numbers their names
  const next = () => ++post._autoN;
  if (typeof x === 'function') { const n = next(); return pick({ name: `nodePass#${n}`, node: x, order: 1000 + n }); }
  if (x && typeof x === 'object' && typeof x.render === 'function') {
    if (x.isRenderPass && x.scene === eng.scene) {
      warnOnce('engine.post.add(RenderPass): the engine already renders engine.scene first in its chain; this pass was skipped (add the passes that come after it)');
      return null;
    }
    if (x.isOutputPass) {
      // the engine's own output stage stands in for it, and where the game put it still counts: plain passes added after it run on display
      // color ('ldr'), as in its hand-built composer (bloom -> OutputPass -> LUT keeps the LUT after tone mapping); its remove() ends that
      warnOnce('engine.post.add(OutputPass): the engine chain already tone maps and converts to the output color space once; this pass was skipped, and plain passes added after it run after tone mapping (slot ldr)');
      return { output: true };
    }
    // a readable name that survives minified class names: the pass's own name, else a ShaderPass's shader name (CopyShader, FXAAShader)
    const mn = x.material?.name, cls = (typeof x.name === 'string' && x.name) || (mn && mn !== 'unspecified' ? mn : 'pass'), n = next();
    // a known display-conversion shader (three's GammaCorrectionShader / OutputShader as a ShaderPass) is encoded a second time by the engine's output stage
    if (/^(GammaCorrection|Output)Shader$/.test(mn ?? '') && slot !== 'tone') warnOnce(OUTPUT_TWICE(cls));
    const s = drawsScene(eng, x) ? 'scene' : /FXAA|SMAA|TAA/i.test(cls) || isSmaaPass(x) ? 'final' : post._plain.some(e => e.output) ? 'ldr' : 'hdr';
    // _pass: the game's own object, not disposed when the effect is removed (three's removePass habit; remove() in _add).
    // _auto: hdr / ldr follows where the game's OutputPass sits (reslot above), unless the game named the slot
    return pick({ name: `${cls}#${n}`, slot: s, order: 1000 + n, create: () => x, _pass: x, _auto: slot == null && (s === 'hdr' || s === 'ldr') });
  }
  if (x && typeof x === 'object' && typeof x.name === 'string' && (typeof x.create === 'function' || typeof x.node === 'function' || (x.fuse && typeof x.fuse === 'object'))) {
    try { readParams('engine.post.add(effect)', EFFECT_SCHEMA, x); } catch (e) { throw codedError('post-effect', e.message); }   // same code as every other wrong effect shape
    return name != null || slot != null || order != null ? pick(x) : x;
  }
  throw codedError('post-effect', 'engine.post.add(x): x is a three.js Pass (has render(); WebGL), a node function (input, ctx) => node (WebGPU), ' +
    "or an effect { name: 'myEffect', create: ctx => pass, node: (input, ctx) => node } / { name, fuse: { glsl } } (both renderers, see PostEffect)");
}
