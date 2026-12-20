// The engine's auto exposure: the one effect (the measuring and easing are exposureCore.js, shared with 3dog.native), added to every engine's post chain by default
// (the PostFX constructor). Why in the engine and not in @threedog/post-effects: the default tone curve (Khronos PBR Neutral) is meant to be paired with it, and the
// engine core cannot import a package that depends on it.
import { RenderTarget, QuadMesh, NodeMaterial, HalfFloatType, FloatType, NearestFilter } from 'three/webgpu';
import { codedError } from '../../core/base/errorHints.js';
import { exposureState, exposureNode, registerExposureState, AUTO_EXPOSURE } from '../exposureCore.js';
/** @import { PostEffect } from '../PostFX.js' */

/**
 * Exposure that adapts like an eye, metered as game engines do: a histogram of the hdr picture's log luminance on the GPU (never read back to the CPU, which would stall),
 * weighted toward the screen's centre, with the darkest and brightest tenth dropped, so a window, a lamp or a black corner cannot set it; a compensation curve then lifts a dark
 * scene only part of the way (night stays night) and pulls a bright one down only part of the way; the exposure eases toward that, faster one way than the other, inside min..max.
 * A multiply in the hdr slot at 800, after everything that adds light and before temporalAA and tone mapping: where renderer.toneMappingExposure acts, and the game's
 * toneMappingExposure stays on top as a fixed trim (the effect never writes it). Glow effects ordered after it (bloom's default) see the light as the screen shows it.
 * Exposure areas (engine.gfx.areas.add) change compensation, min and max where the camera is, blended at their edges.
 * @param {{ key?: number, speedUp?: number, speedDown?: number, min?: number, max?: number, pivot?: number, keepDark?: number, keepBright?: number, order?: number, enabled?: boolean, name?: string }} [o]
 *   key: the average the picture lands on for a scene at pivot (0.18 is middle gray); speedUp: how fast exposure rises when the picture gets darker (per second, larger is faster);
 *   speedDown: how fast it falls when it gets brighter (eyes adapt to light faster than to the dark); min, max: the multiplier range exposure stays in (narrow it to keep an authored look);
 *   pivot: the average luminance of a scene that needs no lift; keepDark, keepBright: how much of a scene's distance from pivot the picture keeps, per stop (0 = every scene lands on key,
 *   0.4 / 0.2 by default). All change in place. The first frame starts at its goal; a chain rebuild keeps the adapted value. Time is engine.time's ambient clock.
 *   Measured from a 64x64 point sample of the picture, so something smaller than a few percent of the weight cannot move it. Pixels where nothing was drawn (the background colour or a sky:
 *   the scene's depth is still the clear value) count 1/1024 as much, so a bright backdrop behind a small subject stays bright and the subject sets the exposure; a view with nothing drawn at all meters as it always did.
 *   It meters reflected light, not surface colour: a white wall fills the screen and is exposed towards grey (keepBright holds it up), as with any reflected-light meter.
 * On by default: createEngine({ autoExposure: false }) starts without it, engine.gfx.post.get('autoExposure').enabled = false (or .remove()) turns it off, and
 * .set({ min: 1, max: 1 }) pins exposure at 1 where a picture must not depend on the clock (comparisons, tests).
 * @returns {PostEffect}
 */
export function autoExposure({ key = AUTO_EXPOSURE.key, speedUp = AUTO_EXPOSURE.speedUp, speedDown = AUTO_EXPOSURE.speedDown, min = AUTO_EXPOSURE.min, max = AUTO_EXPOSURE.max,
  pivot = AUTO_EXPOSURE.pivot, keepDark = AUTO_EXPOSURE.keepDark, keepBright = AUTO_EXPOSURE.keepBright, order = 800, enabled, name = 'autoExposure' } = {}) {
  if (!(min > 0 && max >= min)) throw codedError('post-effect', `autoExposure: min must be above 0 and max at least min (got min ${min}, max ${max})`);
  // the adapted value outlives a chain rebuild (another effect added or toggled): its two 1x1 targets stay, so exposure does not snap back to the goal
  /** @type {any} */ let S = null;
  return { about: autoExposure.about, name, slot: 'hdr', order, enabled, params: { key, speedUp, speedDown, min, max, pivot, keepDark, keepBright },
    node(input, { engine, tsl, p, display, borrowRenderer, scenePass }) {
      S ??= exposureState({ RenderTarget, FloatType });
      S.built = true;
      registerExposureState(engine, S);
      // the measuring and easing live in exposureCore.js, shared with 3dog.native. Time is the engine's ambient clock (the presentation one, core/time/time.js):
      // a stepped or slowed run adapts by the seconds it advanced. The borrow is the engine's one (clean: no scene-pass MRT on these quads)
      const ae = exposureNode(input, { depth: scenePass.getTextureNode('depth'), tsl, three: { RenderTarget, QuadMesh, NodeMaterial, HalfFloatType, FloatType, NearestFilter }, p, S, areas: engine.gfx?.areas ?? null,
        now: () => engine.time.now('ambient'), borrow: (renderer, draw) => borrowRenderer(renderer, draw, { clean: true }) });
      const freeState = mine => { if (S === mine && !mine.built) { mine.dispose(); S = null; } };
      display.own({ dispose(final = false) {
        ae.dispose();
        // a rebuild calls node() again in the same task; final teardown (dispose / remove / off) frees S.ex synchronously so engine.dispose() leaves no targets behind
        const mine = S; if (!mine) return;
        mine.built = false;
        if (final || engine.phase === 'disposed') freeState(mine);
        else queueMicrotask(() => freeState(mine));
      } });
      return tsl.vec4(input.rgb.mul(ae.exposure), input.a);
    } };
}

autoExposure.about = { cost: 'low', on: "engine.gfx.post.get('autoExposure') (on by default; autoExposure() from 'threedog')", recipe: 'recipes/23-lighting.md "Exposure and the tone curve"', limits: 'a 64x64 sample, centre weighted, darkest and brightest tenth dropped; a glow ordered before it sees the unexposed light', acts: 'exposure' };
