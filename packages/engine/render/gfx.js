// engine.gfx: the picture wheels, in one place (docs/plans/done/2026-12-03-api-surface-redesign.md 2.9, 3.2). The rule: engine.gfx.X changes pixels, engine.X is rules and data.
// The core wheels (post, shadows, occlusion, batching, uniforms, terms, lights) are put on it by the Engine constructor and services.js where they are built; this file
// makes the object and the three kinds of entry that are calls on the engine: probes (bake / load / addReflection), lightmap (load) and renderOnce. The method bodies stay in
// their own files (render/probes.js, reflectionProbes.js, lightmap.js) and run on the engine, so nothing about them changes but where they are reached.
import { freshFrame, resetStats, renderOnce as drawOnce } from './backend.js';
import { probeMethods } from './probes.js';
import { reflectionProbeMethods } from './reflectionProbes.js';
import { createLightmap } from './lightmapEntry.js';
import { Prepare } from './prepare.js';
import { applyEffects } from './materials.js';
import { drawOnly } from '../core/scene/drawOnly.js';
import * as FX from './fx/library.tsl.js';
import { lightShaft } from './fx/lightShaft.tsl.js';
import { codedError } from '../core/base/errorHints.js';

/**
 * Draw one picture now, outside the loop, on either renderer. renderOnce() (target null, the engine camera): the frame the player sees, onto
 * the canvas through engine.gfx.post; read the canvas in the same task (canvas.toDataURL / drawImage), as photo mode does.
 * renderOnce(target): that frame into a render target instead, always the canvas's pixels (tone mapped, output color space), whether or not an
 * effect is on. renderOnce(target, camera) with another camera: the scene without post (the chain is built around the engine camera's screen) and
 * as three draws into a target, linear and not tone mapped (for data or your own pass); into target or, with target null, the canvas. On WebGPURenderer each call is a fresh node frame, so a RenderPass,
 * which three draws once per frame, draws again: two calls in one task give two pictures (docs/plans/done/2026-11-03-webgpu-phase2.md 3).
 * @param {any} e the engine @param {any} [target] three render target, null = the canvas @param {import('three/webgpu').Camera} [camera] default engine.camera
 */
function renderOnce(e, target = null, camera = e.camera) {
  const own = e._ownFrame;   // an engine draw, not the game taking the canvas over (render/ownFrame.js)
  e._gameLights?.sync();   // the light watch catches up first: a RectAreaLight added since the last frame gets its tables before this draw (gameLights.js)
  if (own) own.inside++;
  resetStats(e.renderer);   // autoReset is off: without this the counts of every renderOnce add up (same reset as _render)
  try {
    if (camera === e.camera) { freshFrame(e.renderer); e.host.render(e, 0, target); return; }
    drawOnce(e.renderer, e.scene, camera, target);
  } finally { if (own) own.inside--; }
}

/**
 * The calls part of engine.gfx. The wheels built elsewhere (post, shadows, ...) are added to the returned object by the constructor.
 * @param {any} e the engine @returns {any}
 */
export function createGfx(e) {
  const prep = new Prepare(e);
  return {
    /** @internal the one prepare step (render/prepare.js), kept for the render tests that read its compile count; core goes through prepareStep / markCompiled */ _prep: prep,
    /** @internal engine.stream: upload obj's textures and compile its unseen materials. null: nothing to wait for; else a Promise (never rejects) that resolves when it may be shown. The step prepare() below awaits */
    prepareStep: obj => prep.run(obj, true),
    /** @internal start(): compile everything under root for the frame's scene pass, frustum or not (the range markCompiled then marks: visible subtrees the camera's layers see). Goes around the one-at-a-time chain (_busy) on purpose: start() runs before any engine.stream / prepare step can exist, so nothing else is compiling, and startup then awaits it */
    compileAll: root => prep._compile(root),
    /** @internal start(): the materials under root count as compiled (compileAll did it) */
    markCompiled: root => prep.mark(root),
    /** @internal the main scene pass was rebuilt: what was compiled for the old one is not known any more */
    forgetCompiled: () => prep.forgetAll(),
    prepare: async (obj, opts) => {
      if (Array.isArray(obj)) return prep.batch(obj, opts);
      if (!obj?.isObject3D) throw codedError('gfx-prepare-arg', `engine.gfx.prepare(obj): expects a three.js Object3D (a mesh or a group), got ${obj === null ? 'null' : typeof obj}`, TypeError);
      await prep.run(obj);   // run() never rejects on a shader error (the renderer reports it and the object draws as it would have); a throw from the texture upload rejects this Promise
    },
    probes: {
      bake: opts => probeMethods.bakeProbes.call(e, opts),
      load: (json, opts) => probeMethods.loadProbes.call(e, json, opts),
      addReflection: opts => reflectionProbeMethods.addReflectionProbe.call(e, opts),
    },
    lightmap: createLightmap(e),
    renderOnce: (target, camera) => renderOnce(e, target, camera),
    /** Chainable TSL shader effects directly on engine.gfx.fx (zero path hunting). */
    fx: Object.freeze({
      ...FX,
      lightShaft: opts => lightShaft(e, opts),
    }),
    /** Apply engine-managed wind, RT-synced cloudShadow, season tint, and detail patches to any material. */
    applyEffects: (material, opts) => applyEffects(material, { ...opts, engine: opts?.engine ?? e }),
    /** Exclude decoration permanently with drawOnly (default). Later raytrace flags cannot undo that mark.
     * For a temporary comparison save, set and restore obj.userData.raytrace directly. */
    excludeFromRays: (obj, mode = false) => {
      if (!obj || typeof obj !== 'object') return obj;
      if (mode === false) {
        drawOnly(obj);
        if (obj.userData) obj.userData.raytrace = false;
      } else {
        (obj.userData ??= {}).raytrace = mode;
      }
      return obj;
    },
  };
}
